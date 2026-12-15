import inspect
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
ASSETS_VERSION = '0.11.3'

CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))

app = FastAPI(title="Airflow Calendar")
templates = Jinja2Templates(directory=os.path.join(CURRENT_DIR, 'templates'))

static_path = os.path.join(os.path.dirname(__file__), "static")
app.mount("/static", StaticFiles(directory=static_path), name="static")


def _jwt_cookie_name():
    """Name of the cookie the Airflow 3 UI sets after login."""
    try:
        from airflow.api_fastapi.auth.managers.base_auth_manager import (
            COOKIE_NAME_JWT_TOKEN,
        )
    except ImportError:
        return "_token"
    return COOKIE_NAME_JWT_TOKEN


def _session_token(request: Request):
    """Bearer header, or the UI session cookie.

    Airflow 3.1.0 keeps the JWT in localStorage and the calendar page
    sends it as Authorization. 3.1.1 and later send the ``_token`` cookie
    on this same-origin request instead.
    """
    authorization = request.headers.get("authorization") or ""
    scheme, _, value = authorization.partition(" ")
    if scheme.lower() == "bearer" and value.strip():
        return value.strip()

    name = _jwt_cookie_name()
    token = request.cookies.get(name)
    if token:
        return token

    raw = request.headers.get("cookie") or ""
    prefix = name + "="
    for piece in raw.split(";"):
        piece = piece.strip()
        if piece.startswith(prefix):
            token = piece[len(prefix):].strip().strip('"')
            if token:
                return token
    return None


async def get_current_user(request: Request):
    token = _session_token(request)
    if not token:
        raise HTTPException(status_code=401, detail="Not authenticated")

    try:
        user = get_auth_manager().get_user_from_token(token)
        if inspect.isawaitable(user):
            user = await user
        return user
    except HTTPException:
        raise
    except Exception as exc:
        _raise_for_token_error(exc)


def _raise_for_token_error(exc):
    try:
        from jwt import ExpiredSignatureError, InvalidTokenError
    except ImportError:
        ExpiredSignatureError = ()
        InvalidTokenError = ()

    if ExpiredSignatureError and isinstance(exc, ExpiredSignatureError):
        raise HTTPException(status_code=401, detail="Token Expired") from exc
    if InvalidTokenError and isinstance(exc, InvalidTokenError):
        raise HTTPException(status_code=403, detail="Invalid JWT token") from exc
    raise exc


def _readable_dag_ids(user) -> set[str]:
    manager = get_auth_manager()
    getter = getattr(manager, "get_authorized_dag_ids", None)
    if getter is None:
        return set(manager.get_permitted_dag_ids(user=user, methods=["GET"]))
    return set(getter(user=user, method="GET"))


def _require_dag_edit(user, dag_id):
    from airflow.api_fastapi.auth.managers.models.resource_details import DagDetails

    allowed = get_auth_manager().is_authorized_dag(
        method="PUT",
        details=DagDetails(id=dag_id),
        user=user,
    )
    if not allowed:
        raise HTTPException(status_code=403, detail="Forbidden")


@app.get("/api/colors")
def get_colors(user=Depends(get_current_user)):
    readable = _readable_dag_ids(user)
    return {
        dag_id: color
        for dag_id, color in load_dag_colors().items()
        if dag_id in readable
    }


@app.put("/api/colors/{dag_id}")
def set_color(dag_id: str, body: DagColorUpdate, user=Depends(get_current_user)):
    _require_dag_edit(user, dag_id)
    with create_session() as session:
        if session.get(DagModel, dag_id) is None:
            raise HTTPException(status_code=404, detail="DAG not found")
    try:
        save_dag_color(dag_id, body.color)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"dag_id": dag_id, "color": body.color}


@app.get("/api/events")
def get_events(start: str, end: str, user=Depends(get_current_user)):
    try:
        start_dt, end_dt = parse_event_range(start, end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    readable = _readable_dag_ids(user)
    if not readable:
        return {"events": [], "dag_catalog": []}

    try:
        with create_session() as session:
            dags = load_active_dags(session, readable)
            dagbag = DagBag()
            return build_calendar_payload(
                session, dags, dagbag,
                DagRun.logical_date, 'logical_date', start_dt, end_dt)
    except Exception as exc:
        logger.exception('Could not load calendar events')
        raise HTTPException(
            status_code=500, detail='Could not load calendar events') from exc


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    # The shell has no DAG data. On Airflow 3.1.0 the UI stores the JWT in
    # localStorage and deletes the session cookie, so this iframe navigation
    # cannot present a credential. The data routes still require one.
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
