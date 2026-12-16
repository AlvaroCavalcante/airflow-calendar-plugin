"""Pool slot forecast for the calendar rail.

Pools belong to tasks. Each DAG contributes the median peak of slots it
actually held at once in that pool (last successful runs). With no history,
the contribution is the sum of ``pool_slots`` in the pool, capped by
``max_active_tasks``. A mapped task counts as its declared ``pool_slots``
once until a run records the real peak.
"""

import logging
from datetime import timezone as dt_timezone

logger = logging.getLogger(__name__)

DEFAULT_POOL = 'default_pool'
OCCUPIED_STATES = ('success', 'failed', 'running', 'up_for_retry')
MAX_ROWS_PER_DAG = 2500
MAX_HISTORY_DAGS = 100

_UTC = dt_timezone.utc


def normalize_pool(pool_name, pool_slots):
    """Return ``(pool name, slots)``. Missing values fall back to the defaults."""
    name = str(pool_name).strip() if pool_name else ''
    if not name:
        name = DEFAULT_POOL
    try:
        slots = int(pool_slots)
    except (TypeError, ValueError):
        slots = 1
    if slots < 1:
        slots = 1
    return name, slots


def positive_int(value):
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    if number < 1:
        return None
    return number


def peak_slots(intervals):
    """Highest simultaneous slot weight.

    ``intervals`` are ``(start, end, slots)`` with numeric start/end.
    An end at the same instant as the next start does not count as overlap.
    """
    points = []
    for start, end, slots in intervals:
        if start is None or end is None or end <= start:
            continue
        weight = positive_int(slots)
        if weight is None:
            continue
        points.append((start, weight))
        points.append((end, -weight))
    points.sort(key=lambda item: (item[0], item[1]))

    current = 0
    peak = 0
    for _, delta in points:
        current += delta
        if current > peak:
            peak = current
    return peak


def median_int(values):
    """Median of positive numbers, half values rounded up."""
    ordered = sorted(value for value in values if value and value > 0)
    count = len(ordered)
    if not count:
        return 0
    middle = count // 2
    if count % 2:
        return int(ordered[middle])
    return (ordered[middle - 1] + ordered[middle] + 1) // 2


def describe_dag(dag_obj):
    """Return ``({pool: {slots, tasks}}, max_active_runs)``."""
    if dag_obj is None:
        return {}, None

    slot_totals = {}
    task_totals = {}
    for task in getattr(dag_obj, 'tasks', None) or []:
        try:
            name, slots = normalize_pool(
                getattr(task, 'pool', None),
                getattr(task, 'pool_slots', None),
            )
        except Exception:
            continue
        slot_totals[name] = slot_totals.get(name, 0) + slots
        task_totals[name] = task_totals.get(name, 0) + 1

    # Applied per pool: a single pool cannot ask for more slots than the DAG
    # is allowed to run at once. Tasks in other pools do not share this cap.
    cap = positive_int(getattr(dag_obj, 'max_active_tasks', None))
    if cap is None:
        cap = positive_int(getattr(dag_obj, 'concurrency', None))

    usage = {}
    for name, total in slot_totals.items():
        usage[name] = {
            'slots': min(total, cap) if cap else total,
            'tasks': task_totals[name],
        }
    return usage, positive_int(getattr(dag_obj, 'max_active_runs', None))


def footprint(history_peaks, static_slots):
    """Prefer the observed peak. Otherwise use the declared slot sum."""
    observed = median_int(history_peaks or [])
    if observed > 0:
        return observed
    return positive_int(static_slots) or 0


def _epoch(value):
    if value is None:
        return None
    if getattr(value, 'tzinfo', None) is None:
        value = value.replace(tzinfo=_UTC)
    try:
        return float(value.timestamp())
    except Exception:
        return None


def _task_instance_model():
    try:
        from airflow.models.taskinstance import TaskInstance
    except ImportError:
        return None
    required = (
        'dag_id', 'run_id', 'pool', 'pool_slots',
        'start_date', 'end_date', 'state',
    )
    for name in required:
        if not hasattr(TaskInstance, name):
            return None
    return TaskInstance


def _load_pools(session):
    try:
        from airflow.models.pool import Pool
    except ImportError:
        try:
            from airflow.models import Pool
        except ImportError:
            return []

    try:
        rows = session.query(Pool).all()
    except Exception:
        logger.exception('Could not read Airflow pools')
        return []

    pools = []
    for row in rows:
        name = getattr(row, 'pool', None)
        if not name:
            continue
        slots = positive_int(getattr(row, 'slots', None))
        pools.append({
            'name': str(name),
            'slots': slots if slots is not None else 0,
        })
    pools.sort(key=lambda item: item['name'])
    return pools


def _event_dag_ids(events):
    seen = set()
    ordered = []
    for event in events or []:
        props = event.get('extendedProps') or {}
        dag_id = props.get('dag_id') or event.get('title')
        if not dag_id or dag_id in seen:
            continue
        seen.add(dag_id)
        ordered.append(dag_id)
    return ordered


def _historical_peaks(session, run_ids_by_dag):
    model = _task_instance_model()
    if model is None or session is None:
        return {}

    allowed = {}
    all_runs = set()
    for dag_id, run_ids in (run_ids_by_dag or {}).items():
        cleaned = {run_id for run_id in (run_ids or []) if run_id}
        if not cleaned:
            continue
        allowed[dag_id] = cleaned
        all_runs.update(cleaned)
    if not allowed:
        return {}
    if len(allowed) > MAX_HISTORY_DAGS:
        logger.warning(
            'Skipping slot history for %s DAGs; using declared pool slots',
            len(allowed),
        )
        return {}

    rows = session.query(
        model.dag_id,
        model.run_id,
        model.pool,
        model.pool_slots,
        model.start_date,
        model.end_date,
    ).filter(
        model.dag_id.in_(list(allowed)),
        model.run_id.in_(list(all_runs)),
        model.start_date.isnot(None),
        model.end_date.isnot(None),
        model.state.in_(OCCUPIED_STATES),
    ).all()

    grouped = {}
    seen_rows = {}
    truncated = set()
    for dag_id, run_id, pool_name, pool_slots, start_date, end_date in rows:
        if run_id not in allowed.get(dag_id, ()):
            continue
        seen_rows[dag_id] = seen_rows.get(dag_id, 0) + 1
        if seen_rows[dag_id] > MAX_ROWS_PER_DAG:
            truncated.add(dag_id)
            continue
        start = _epoch(start_date)
        end = _epoch(end_date)
        if start is None or end is None or end <= start:
            continue
        name, slots = normalize_pool(pool_name, pool_slots)
        key = (dag_id, run_id, name)
        grouped.setdefault(key, []).append((start, end, slots))

    peaks = {}
    for (dag_id, _run_id, pool_name), intervals in grouped.items():
        if dag_id in truncated:
            continue
        peak = peak_slots(intervals)
        if peak <= 0:
            continue
        peaks.setdefault(dag_id, {}).setdefault(pool_name, []).append(peak)
    return peaks


def _forecast(session, events, dag_cache, success_runs):
    visible = _event_dag_ids(events)
    pools = _load_pools(session)
    if not visible:
        return pools, {}

    try:
        history = _historical_peaks(session, {
            dag_id: (success_runs or {}).get(dag_id) or []
            for dag_id in visible
        })
    except Exception:
        logger.exception('Could not read task instance slot history')
        history = {}

    slot_usage = {}
    cache = dag_cache or {}
    for dag_id in visible:
        try:
            static_usage, max_runs = describe_dag(cache.get(dag_id))
        except Exception:
            logger.exception('Could not read pools for %s', dag_id)
            static_usage, max_runs = {}, None

        names = set(static_usage) | set(history.get(dag_id) or {})
        dag_pools = {}
        for name in names:
            static_entry = static_usage.get(name) or {'slots': 0, 'tasks': 0}
            slots = footprint(
                (history.get(dag_id) or {}).get(name),
                static_entry.get('slots'),
            )
            tasks = positive_int(static_entry.get('tasks')) or 0
            if slots <= 0:
                continue
            dag_pools[name] = {'slots': slots, 'tasks': tasks}
        if not dag_pools:
            continue
        entry = {'pools': dag_pools}
        if max_runs:
            entry['max_active_runs'] = max_runs
        slot_usage[dag_id] = entry
    return pools, slot_usage


def build_slot_forecast(session, events, dag_cache, success_runs):
    """Return ``(pools, slot_usage)``. Failures degrade to an empty forecast."""
    try:
        return _forecast(session, events, dag_cache, success_runs)
    except Exception:
        logger.exception('Could not build pool slot forecast')
        return [], {}
