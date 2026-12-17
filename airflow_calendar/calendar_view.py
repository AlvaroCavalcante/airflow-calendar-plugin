import logging
import os
from typing import TYPE_CHECKING, Any

try:
    from flask import current_app, jsonify, redirect, request, send_from_directory, url_for
    from flask_appbuilder import BaseView, expose
    from flask_login import current_user
    from airflow.www.app import csrf
    from airflow.models import DagModel, DagRun
    from airflow.models.dagbag import DagBag
    from airflow.utils.session import provide_session
    from airflow_calendar.dag_colors import load_dag_colors, save_dag_color
    from airflow_calendar.static_assets import load_modal_styles
    from airflow_calendar.utils import (
        build_calendar_payload,
        load_active_dags,
        parse_event_range,
    )
    _AF2_AVAILABLE = True
except ImportError:
    _AF2_AVAILABLE = False

# Pyright treats names assigned only in the try above as possibly unbound
# inside methods. This block is skipped at runtime and rebinds those names
# for the type checker. Keep it identical to the try imports.
if TYPE_CHECKING:
    from flask import current_app, jsonify, redirect, request, send_from_directory, url_for
    from flask_appbuilder import BaseView, expose
    from flask_login import current_user
    from airflow.www.app import csrf
    from airflow.models import DagModel, DagRun
    from airflow.models.dagbag import DagBag
    from airflow.utils.session import provide_session
    from airflow_calendar.dag_colors import load_dag_colors, save_dag_color
    from airflow_calendar.static_assets import load_modal_styles
    from airflow_calendar.utils import (
        build_calendar_payload,
        load_active_dags,
        parse_event_range,
    )


logger = logging.getLogger(__name__)
ASSETS_VERSION = '0.13.6'


CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))


if _AF2_AVAILABLE:
    def _color_from_request():
        payload = request.get_json(silent=True)
        if isinstance(payload, dict) and payload.get('color'):
            return payload['color']
        if request.form.get('color'):
            return request.form['color']
        return ''

    def _auth_manager():
        try:
            from airflow.www.extensions.init_auth_manager import get_auth_manager
        except ImportError:
            return None
        return get_auth_manager()

    def _is_logged_in():
        manager = _auth_manager()
        if manager is not None and hasattr(manager, 'is_logged_in'):
            return manager.is_logged_in()
        return bool(getattr(current_user, 'is_authenticated', False))

    def _login_redirect():
        manager = _auth_manager()
        get_url = getattr(manager, 'get_url_login', None)
        if get_url is not None:
            return redirect(get_url(next_url=request.url))
        view = current_app.appbuilder.sm.auth_view
        return redirect(url_for(view.endpoint + '.login', next=request.url))

    def _anonymous_response(api):
        if _is_logged_in():
            return None
        if api:
            return jsonify({'error': 'Not authenticated'}), 401
        return _login_redirect()

    def _readable_dag_ids():
        """DAG ids this user may read. None means this Airflow has no per-DAG list."""
        getter = getattr(current_app.appbuilder.sm, 'get_readable_dag_ids', None)
        if getter is None:
            return None
        return set(getter(current_user))

    def _can_edit_dag(dag_id):
        security_manager = current_app.appbuilder.sm
        checker = getattr(security_manager, 'can_edit_dag', None)
        if checker is not None:
            return bool(checker(dag_id, current_user))

        manager = _auth_manager()
        if manager is not None and hasattr(manager, 'is_authorized_dag'):
            from airflow.auth.managers.models.resource_details import DagDetails
            return bool(manager.is_authorized_dag(
                method='PUT', details=DagDetails(id=dag_id)))

        editable = getattr(security_manager, 'get_editable_dag_ids', None)
        if editable is not None:
            return dag_id in set(editable(current_user))
        return True

    class CalendarView(BaseView):
        default_view = "index"
        template_folder = os.path.join(CURRENT_DIR, 'templates')
        route_base = "/airflow_calendar"
        base_permissions = ['can_list', 'menu_access']

        @expose("/static/<path:filename>")
        def serve_static(self, filename):
            return send_from_directory(
                os.path.join(CURRENT_DIR, 'static'), filename)

        @expose("/api/colors")
        @csrf.exempt
        def get_colors(self):
            denied = _anonymous_response(api=True)
            if denied is not None:
                return denied
            colors = load_dag_colors()
            readable = _readable_dag_ids()
            if readable is None:
                return jsonify(colors)
            return jsonify({
                dag_id: color
                for dag_id, color in colors.items()
                if dag_id in readable
            })

        @expose("/api/colors/<dag_id>", methods=["PUT", "POST"])
        @provide_session
        def set_color(self, dag_id, session: Any = None):
            denied = _anonymous_response(api=True)
            if denied is not None:
                return denied
            if not _can_edit_dag(dag_id):
                return jsonify({'error': 'Forbidden'}), 403
            if session.query(DagModel).filter(DagModel.dag_id == dag_id).first() is None:
                return jsonify({'error': 'DAG not found'}), 404
            color = _color_from_request()
            try:
                saved = save_dag_color(dag_id, color)
            except ValueError as exc:
                return jsonify({"error": str(exc)}), 400
            except Exception:
                return jsonify({'error': 'Could not save DAG color'}), 500
            return jsonify({'dag_id': dag_id, 'color': saved})

        @expose("/api/events")
        @csrf.exempt
        @provide_session
        def get_events(self, session=None):
            denied = _anonymous_response(api=True)
            if denied is not None:
                return denied
            try:
                start, end = parse_event_range(
                    request.args.get('start'), request.args.get('end'))
            except ValueError as exc:
                return jsonify({'error': str(exc)}), 400

            readable = _readable_dag_ids()
            if readable is not None and not readable:
                return jsonify({'events': [], 'dag_catalog': []})

            try:
                dags = load_active_dags(session, readable)
                dagbag = DagBag(read_dags_from_db=True)
                payload = build_calendar_payload(
                    session, dags, dagbag,
                    DagRun.execution_date, 'execution_date', start, end)
            except Exception:
                logger.exception('Could not load calendar events')
                return jsonify({'error': 'Could not load calendar events'}), 500
            return jsonify(payload)

        @expose("/")
        def index(self):
            denied = _anonymous_response(api=False)
            if denied is not None:
                return denied
            return self.render_template(
                "calendar.html",
                colors_api_base="/airflow_calendar/api/colors",
                events_api_base="/airflow_calendar/api/events",
                static_base="/airflow_calendar/static",
                modal_styles=load_modal_styles(),
                assets_version=ASSETS_VERSION,
            )
