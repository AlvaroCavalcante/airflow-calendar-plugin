import logging
import os

try:
    from flask import jsonify, request, send_from_directory
    from flask_appbuilder import BaseView, expose
    from airflow.www.app import csrf
    from airflow.models import DagRun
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


logger = logging.getLogger(__name__)
ASSETS_VERSION = '0.11.3'


CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))


if _AF2_AVAILABLE:
    def _color_from_request():
        payload = request.get_json(silent=True)
        if isinstance(payload, dict) and payload.get('color'):
            return payload['color']
        if request.form.get('color'):
            return request.form['color']
        return ''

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
            return jsonify(load_dag_colors())

        @expose("/api/colors/<dag_id>", methods=["PUT", "POST"])
        @csrf.exempt
        def set_color(self, dag_id):
            color = _color_from_request()
            try:
                saved = save_dag_color(dag_id, color)
            except ValueError as exc:
                return jsonify({"error": str(exc)}), 400
            except Exception as exc:
                return jsonify({"error": "Could not save DAG color"}), 500
            return jsonify({"dag_id": dag_id, "color": saved})

        @expose("/api/events")
        @csrf.exempt
        @provide_session
        def get_events(self, session=None):
            try:
                start, end = parse_event_range(
                    request.args.get('start'), request.args.get('end'))
            except ValueError as exc:
                return jsonify({'error': str(exc)}), 400

            try:
                dags = load_active_dags(session)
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
            return self.render_template(
                "calendar.html",
                colors_api_base="/airflow_calendar/api/colors",
                events_api_base="/airflow_calendar/api/events",
                static_base="/airflow_calendar/static",
                modal_styles=load_modal_styles(),
                assets_version=ASSETS_VERSION,
            )
