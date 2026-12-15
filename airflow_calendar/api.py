import logging
import os

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.staticfiles import StaticFiles
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel

from airflow.models import DagModel, DagRun
from airflow.models.dagbag import DagBag
from airflow.utils.session import create_session
from airflow.api_fastapi.app import get_auth_manager
from airflow.api_fastapi.core_api.security import GetUserDep, requires_access_dag

from airflow_calendar.dag_colors import load_dag_colors, save_dag_color
from airflow_calendar.static_assets import load_modal_styles
from airflow_calendar.utils import (
    build_calendar_payload,
    load_active_dags,
    parse_event_range,
)


class DagColorUpdate(BaseModel):
    color: str


logger = logging.getLogger(__name__)
ASSETS_VERSION = '0.11.1'

CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))

app = FastAPI(title="Airflow Calendar")
templates = Jinja2Templates(directory=os.path.join(CURRENT_DIR, 'templates'))

static_path = os.path.join(os.path.dirname(__file__), "static")
app.mount("/static", StaticFiles(directory=static_path), name="static")


def _readable_dag_ids(user) -> set[str]:
    return get_auth_manager().get_authorized_dag_ids(user=user, method="GET")


@app.get("/api/colors")
def get_colors(user: GetUserDep):
    readable = _readable_dag_ids(user)
    return {
        dag_id: color
        for dag_id, color in load_dag_colors().items()
        if dag_id in readable
    }


@app.put(
    "/api/colors/{dag_id}",
    dependencies=[Depends(requires_access_dag(method="PUT"))],
)
def set_color(dag_id: str, body: DagColorUpdate):
    with create_session() as session:
        if session.get(DagModel, dag_id) is None:
            raise HTTPException(status_code=404, detail="DAG not found")
    try:
        save_dag_color(dag_id, body.color)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"dag_id": dag_id, "color": body.color}


@app.get("/api/events")
def get_events(start: str, end: str, user: GetUserDep):
    try:
        start_dt, end_dt = parse_event_range(start, end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        with create_session() as session:
            dags = load_active_dags(session, _readable_dag_ids(user))
            dagbag = DagBag()
            return build_calendar_payload(
                session, dags, dagbag,
                DagRun.logical_date, 'logical_date', start_dt, end_dt)
    except Exception as exc:
        logger.exception('Could not load calendar events')
        raise HTTPException(
            status_code=500, detail='Could not load calendar events') from exc


@app.get("/", response_class=HTMLResponse)
def index(request: Request, _user: GetUserDep):
    try:
        template = templates.get_template("calendar_v3.html")
        html_content = template.render({
            "request": request,
            "colors_api_base": "/calendar/api/colors",
            "events_api_base": "/calendar/api/events",
            "static_base": "/calendar/static",
            "modal_styles": load_modal_styles(),
            "assets_version": ASSETS_VERSION,
        })
        return HTMLResponse(content=html_content)
    except Exception as e:
        return HTMLResponse(
            content=f"<h1>Erro na renderização:</h1><p>{str(e)}</p>",
            status_code=500,
        )
