from airflow_calendar.dag_colors import get_dag_color, load_dag_colors
from airflow_calendar.pool_slots import build_slot_forecast
import re
import hashlib
from datetime import datetime, timedelta, timezone as dt_timezone

from croniter import croniter
from sqlalchemy import desc

from airflow.models import DagRun
from airflow.models.serialized_dag import SerializedDagModel
from airflow.utils import timezone

UTC = dt_timezone.utc


IGNORED_DAGS = ["airflow_monitoring"]
RUNS_COUNT = 5000
MAX_EVENT_RANGE_DAYS = 45


def parse_timedelta_schedule(schedule):
    """
    Return a timedelta if schedule is a timedelta object or a timedelta string
    like '1 day, 6:00:00' or '30:00:00'. Returns None otherwise.
    """
    if isinstance(schedule, timedelta):
        return schedule

    if not isinstance(schedule, str):
        return None

    cleaned_schedule = schedule.strip()

    match_with_days = re.match(
        r'^(\d+)\s+days?,\s*(\d+):(\d+):(\d+)$', cleaned_schedule)
    if match_with_days:
        days = int(match_with_days.group(1))
        hours = int(match_with_days.group(2))
        minutes = int(match_with_days.group(3))
        seconds = int(match_with_days.group(4))
        return timedelta(days=days, hours=hours, minutes=minutes, seconds=seconds)

    match_time_only = re.match(r'^(\d+):(\d+):(\d+)$', cleaned_schedule)
    if match_time_only:
        hours = int(match_time_only.group(1))
        minutes = int(match_time_only.group(2))
        seconds = int(match_time_only.group(3))
        parsed_timedelta = timedelta(
            hours=hours, minutes=minutes, seconds=seconds)
        if parsed_timedelta.total_seconds() > 0:
            return parsed_timedelta

    return None


def get_color_from_tag(tag_name):
    hash_object = hashlib.md5(tag_name.encode())
    return "#" + hash_object.hexdigest()[:6]


def get_border_color(status):
    if status == 'success':
        return "#28a745"
    if status == 'failed':
        return "#dc3545"
    if status == 'running':
        return "#017cee"
    return "#808080"


def get_avg_execution_time(recent_success_runs):
    default_avg_seconds = 300
    if recent_success_runs:
        durations = [(run.end_date - run.start_date).total_seconds()
                     for run in recent_success_runs if run.start_date]
        if durations:
            return max((sum(durations) / len(durations)), default_avg_seconds)
    return default_avg_seconds


def get_schedule_info(dag):
    schedule = getattr(dag, 'schedule_interval', None)
    if schedule is None:
        schedule = getattr(dag, 'timetable_summary', None)
    if schedule is None and hasattr(dag, 'schedule'):
        schedule = dag.schedule
    return schedule


def _loaded_dag(session, dagbag, dag_id, cache):
    """Serialized DAG, or the DagBag copy when serialization is missing.

    ``cache`` is request-local so task count, timezone and pool walk share
    one load.
    """
    if cache is not None and dag_id in cache:
        return cache[dag_id]

    loaded = None
    try:
        serialized = SerializedDagModel.get(dag_id, session=session)
        if serialized is not None:
            loaded = getattr(serialized, 'dag', None)
    except Exception:
        loaded = None
    if loaded is None and dagbag is not None:
        try:
            loaded = dagbag.get_dag(dag_id)
        except Exception:
            loaded = None
    if cache is not None:
        cache[dag_id] = loaded
    return loaded


def get_dag_task_count(session, dagbag, dag, cache=None):
    loaded = _loaded_dag(session, dagbag, dag.dag_id, cache)
    tasks = getattr(loaded, 'tasks', None) if loaded is not None else None
    return len(tasks) if tasks else 0


def _format_duration(avg_seconds):
    return f"{int(avg_seconds / 60)}m {int(avg_seconds % 60)}s"


def _coerce_tz(tz):
    """Return a tzinfo from a DAG timezone (pendulum, zoneinfo, or IANA string)."""
    if tz is None:
        return UTC
    if isinstance(tz, str):
        name = tz.strip()
        if not name or name.lower() in ('utc', 'gmt', 'etc/utc'):
            return UTC
        try:
            import pendulum
            return pendulum.timezone(name)
        except Exception:
            from zoneinfo import ZoneInfo
            return ZoneInfo(name)
    return tz


def _make_aware(dt, tz):
    if dt is None:
        raise TypeError('datetime is required')
    if getattr(dt, 'tzinfo', None) is not None:
        return dt
    tz = _coerce_tz(tz)
    convert = getattr(tz, 'convert', None)
    if convert is not None:
        return convert(dt.replace(fold=1))
    localize = getattr(tz, 'localize', None)
    if localize is not None:
        return localize(dt)
    return dt.replace(tzinfo=tz, fold=1)


def _make_naive(dt, tz):
    if dt is None:
        raise TypeError('datetime is required')
    if getattr(dt, 'tzinfo', None) is None:
        dt = dt.replace(tzinfo=UTC)
    local = dt.astimezone(_coerce_tz(tz))
    return datetime(
        local.year, local.month, local.day,
        local.hour, local.minute, local.second,
    )


def _utc_naive(dt):
    """Normalize any datetime to a naive UTC wall-clock (no microseconds)."""
    if dt is None:
        raise TypeError('datetime is required')
    if getattr(dt, 'tzinfo', None) is None:
        utc_dt = dt.replace(tzinfo=UTC)
    else:
        utc_dt = dt.astimezone(UTC)
    return datetime(
        utc_dt.year, utc_dt.month, utc_dt.day,
        utc_dt.hour, utc_dt.minute, utc_dt.second,
    )


def _utc_iso_z(dt):
    naive = _utc_naive(dt)
    return naive.isoformat() + 'Z'


def _first_timezone(candidates):
    for tz in candidates:
        if tz is None:
            continue
        try:
            return _coerce_tz(tz)
        except Exception:
            continue
    return None


def _resolve_dag_timezone(session, dagbag, dag, cache=None):
    candidates = [getattr(dag, 'timezone', None)]
    loaded = _loaded_dag(session, dagbag, dag.dag_id, cache)
    if loaded is not None:
        candidates.append(getattr(loaded, 'timezone', None))
    resolved = _first_timezone(candidates)
    if resolved is not None:
        return resolved
    if dagbag is None:
        return UTC
    try:
        extra = dagbag.get_dag(dag.dag_id)
    except Exception:
        extra = None
    if extra is not None:
        resolved = _first_timezone([getattr(extra, 'timezone', None)])
        if resolved is not None:
            return resolved
    return UTC


def _build_history_data(recent_runs, date_attr, limit=5):
    history = []
    for run in reversed(recent_runs[:limit]):
        run_date = getattr(run, date_attr, None)
        if run_date is None:
            continue
        history.append({
            "state": run.state,
            "date": _utc_iso_z(run_date),
        })
    return history


def _make_calendar_event(dag, event_time, avg_seconds, bg_color, border_color,
                         status, schedule, task_count, history_data):
    start = _utc_naive(event_time)
    return {
        "title": dag.dag_id,
        "start": start.isoformat() + 'Z',
        "end": (start + timedelta(seconds=avg_seconds)).isoformat() + 'Z',
        "backgroundColor": bg_color,
        "borderColor": border_color,
        "borderWidth": "3px",
        "extendedProps": {
            "status": status,
            "cron": schedule if isinstance(schedule, str) else str(schedule),
            "duration": _format_duration(avg_seconds),
            "dag_id": dag.dag_id,
            "task_count": int(task_count),
            "history": history_data,
        },
    }


def _add_cron_events(events, dag, schedule, cron_start, cron_end, run_history,
                     avg_seconds, bg_color, task_count, history_data, dag_tz):
    start_utc = _make_aware(cron_start, UTC)
    cron_start_local = _make_naive(start_utc, dag_tz)
    # One second back so an occurrence exactly on the inclusive start is kept.
    cron = croniter(schedule, cron_start_local - timedelta(seconds=1))
    for _ in range(RUNS_COUNT):
        event_local = cron.get_next(datetime)
        event_aware = _make_aware(event_local, dag_tz)
        event_time = _utc_naive(event_aware)
        if event_time >= cron_end:
            break
        if event_time < cron_start:
            continue

        current_iso = event_time.isoformat()
        status = run_history.get(current_iso, "no_run")
        events.append(_make_calendar_event(
            dag, event_time, avg_seconds, bg_color,
            get_border_color(status), status, schedule,
            task_count, history_data,
        ))


def _timedelta_anchor_time(dag, recent_runs, date_attr):
    """Pick a reference instant to project timedelta slots (like cron uses cron_start)."""
    now_naive = _utc_naive(timezone.utcnow())

    for run in recent_runs:
        run_date = getattr(run, date_attr, None)
        if run_date is None:
            continue
        run_time = _utc_naive(run_date)
        if run_time <= now_naive:
            return run_time

    for run in reversed(recent_runs):
        run_date = getattr(run, date_attr, None)
        if run_date is None:
            continue
        # Airflow 2 may only have the next scheduled run before the first execution.
        return _utc_naive(run_date)

    next_dagrun = getattr(dag, 'next_dagrun', None)
    if next_dagrun is not None:
        return _utc_naive(next_dagrun)

    return None


def _add_timedelta_events(events, dag, schedule, schedule_delta, recent_runs,
                          date_attr, cron_start, cron_end, run_history,
                          avg_seconds, bg_color, task_count, history_data):

    anchor_time = _timedelta_anchor_time(dag, recent_runs, date_attr)
    if anchor_time is None:
        return
    current_event_time = anchor_time
    while current_event_time >= cron_start:
        current_event_time -= schedule_delta
    current_event_time += schedule_delta

    rendered_count = 0
    while current_event_time < cron_end and rendered_count < RUNS_COUNT:
        current_iso = _utc_naive(current_event_time).isoformat()
        status = run_history.get(current_iso, "no_run")
        events.append(_make_calendar_event(
            dag, current_event_time, avg_seconds, bg_color,
            get_border_color(status), status, schedule,
            task_count, history_data,
        ))
        current_event_time += schedule_delta
        rendered_count += 1


def _parse_utc(value):
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    if text.endswith(('Z', 'z')):
        text = text[:-1] + '+00:00'
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def parse_event_range(start, end, max_days=MAX_EVENT_RANGE_DAYS):
    """Return an aware UTC window: start inclusive, end exclusive."""
    start_dt = _parse_utc(start)
    end_dt = _parse_utc(end)
    if start_dt is None or end_dt is None or start_dt >= end_dt:
        raise ValueError('Invalid date range')
    if end_dt - start_dt > timedelta(days=max_days):
        raise ValueError('Date range is too large')
    return start_dt, end_dt


def build_calendar_events(session, dags, dagbag, date_col, date_attr, start, end,
                          dag_cache=None, success_runs=None):
    events = []
    if dag_cache is None:
        dag_cache = {}
    start_search = start.astimezone(UTC)
    end_search = end.astimezone(UTC)

    cron_start = _utc_naive(start_search)
    cron_end = _utc_naive(end_search)
    dag_colors = load_dag_colors()

    for dag in dags:
        if dag.dag_id in IGNORED_DAGS:
            continue

        task_count = get_dag_task_count(session, dagbag, dag, dag_cache)
        schedule = get_schedule_info(dag)

        dag_runs = session.query(DagRun).filter(
            DagRun.dag_id == dag.dag_id,
            date_col >= start_search,
            date_col < end_search,
        ).all()

        run_history = {}
        for run in dag_runs:
            run_date = getattr(run, date_attr, None)
            if run_date is None:
                continue
            run_history[_utc_naive(run_date).isoformat()] = run.state

        recent_runs = session.query(DagRun).filter(
            DagRun.dag_id == dag.dag_id,
            date_col.isnot(None),
        ).order_by(desc(date_col)).limit(15).all()

        recent_success_runs = [
            run for run in recent_runs
            if run.state == 'success' and run.end_date
        ][:5]
        avg_seconds = get_avg_execution_time(recent_success_runs)
        history_data = _build_history_data(recent_runs, date_attr)
        bg_color = get_dag_color(dag.dag_id, dag_colors)
        if success_runs is not None:
            success_runs[dag.dag_id] = [
                run.run_id
                for run in recent_success_runs
                if getattr(run, 'run_id', None)
            ]

        if schedule and isinstance(schedule, str) and croniter.is_valid(schedule):
            try:
                dag_tz = _resolve_dag_timezone(session, dagbag, dag, dag_cache)
                _add_cron_events(
                    events, dag, schedule, cron_start, cron_end,
                    run_history, avg_seconds, bg_color,
                    task_count, history_data, dag_tz,
                )
            except Exception:
                continue
        else:
            schedule_delta = parse_timedelta_schedule(schedule)
            if schedule_delta:
                try:
                    _add_timedelta_events(
                        events, dag, schedule, schedule_delta, recent_runs,
                        date_attr, cron_start, cron_end, run_history,
                        avg_seconds, bg_color, task_count, history_data,
                    )
                except Exception:
                    continue

    return events


def load_active_dags(session, dag_ids=None):
    """Unpaused, active DAGs with tags eager-loaded.

    dag_ids limits the query to DAGs the caller is allowed to see.
    None means no extra restriction.
    """
    from airflow.models import DagModel
    query = session.query(DagModel).filter(DagModel.is_paused == False)
    if hasattr(DagModel, 'is_active'):
        query = query.filter(DagModel.is_active == True)
    if dag_ids is not None:
        query = query.filter(DagModel.dag_id.in_(dag_ids))
    return eager_load_dag_tags(query).all()


def build_calendar_payload(session, dags, dagbag, date_col, date_attr, start, end):
    dag_cache = {}
    success_runs = {}
    events = build_calendar_events(
        session, dags, dagbag, date_col, date_attr, start, end,
        dag_cache=dag_cache, success_runs=success_runs)
    pools, slot_usage = build_slot_forecast(
        session, events, dag_cache, success_runs)
    return {
        'events': events,
        'dag_catalog': build_dag_catalog(dags, events),
        'pools': pools,
        'slot_usage': slot_usage,
    }


def eager_load_dag_tags(query):
    """Eager-load DagModel.tags so the catalog does not query once per DAG."""
    try:
        from sqlalchemy.orm import selectinload
        from airflow.models import DagModel
    except Exception:
        return query
    if not hasattr(DagModel, 'tags'):
        return query
    try:
        return query.options(selectinload(DagModel.tags))
    except Exception:
        return query


def _dag_tag_names(dag):
    raw_tags = getattr(dag, 'tags', None) or []
    if isinstance(raw_tags, str):
        raw_tags = [part.strip() for part in raw_tags.split(',') if part.strip()]
    names = []
    seen = set()
    for tag in raw_tags:
        if isinstance(tag, str):
            name = tag
        else:
            name = getattr(tag, 'name', None)
        if not name:
            continue
        name = str(name).strip()
        if name and name not in seen:
            seen.add(name)
            names.append(name)
    names.sort()
    return names


def _dag_owner_names(dag):
    raw_owners = getattr(dag, 'owners', None) or ''
    if isinstance(raw_owners, (list, tuple, set)):
        parts = raw_owners
    else:
        parts = str(raw_owners).split(',')
    names = []
    seen = set()
    for part in parts:
        name = str(part).strip()
        if name and name not in seen:
            seen.add(name)
            names.append(name)
    names.sort()
    return names


def build_dag_catalog(dags, events):
    """One entry per DAG that produced at least one calendar event.

    Tags and owners stay here, once per DAG, instead of being copied onto
    every occurrence.
    """
    visible_ids = set()
    for event in events or []:
        props = event.get('extendedProps') or {}
        dag_id = props.get('dag_id') or event.get('title')
        if dag_id:
            visible_ids.add(dag_id)

    catalog = []
    for dag in dags or []:
        dag_id = getattr(dag, 'dag_id', None)
        if not dag_id or dag_id not in visible_ids:
            continue
        catalog.append({
            'dag_id': dag_id,
            'tags': _dag_tag_names(dag),
            'owners': _dag_owner_names(dag),
        })
    catalog.sort(key=lambda item: item['dag_id'])
    return catalog
