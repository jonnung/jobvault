"""jobvault 프록시 — `/api/plugins/jobvault/*`.

Desktop 반쪽이 `ctx.rest`로 부른다. 얇은 허용 목록 프록시라서 아래 경로 밖은 404다.
jobvault의 상태 코드와 JSON을 그대로 돌려주고, 서버가 꺼져 있으면 503 `{ok:false, error}`.

게이트웨이는 이 파일만 따로 불러온다(패키지가 아니다). 그래서 형제 모듈(client, tools)은
패키지 루트를 가짜 패키지로 세워 상대 import가 되게 한다. `__init__.py`는 실행하지 않는다.
"""

from __future__ import annotations

import importlib
import re
import sys
import types
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response

_PKG = "hermes_dashboard_plugin_jobvault_pkg"
_ROOT = Path(__file__).resolve().parent.parent


def _load_modules():
    pkg = sys.modules.get(_PKG)
    if pkg is None or list(getattr(pkg, "__path__", [])) != [str(_ROOT)]:
        pkg = types.ModuleType(_PKG)
        pkg.__path__ = [str(_ROOT)]  # type: ignore[attr-defined]
        pkg.__package__ = _PKG
        sys.modules[_PKG] = pkg
    return (
        importlib.import_module(f"{_PKG}.client"),
        importlib.import_module(f"{_PKG}.tools"),
        importlib.import_module(f"{_PKG}.version"),
    )


_client, _tools, _version = _load_modules()

router = APIRouter()

ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
TODO_TASKS = ("find-jobs", "update-jobs")


def _bad_id(value: str) -> JSONResponse | None:
    # 404는 "이 에이전트엔 플러그인이 없다"로 읽히므로 잘못된 id는 400으로 돌려준다
    if not ID_RE.fullmatch(value):
        return JSONResponse({"ok": False, "error": "id 형식이 아닙니다"}, status_code=400)
    return None


def _unavailable(exc: Exception) -> JSONResponse:
    return JSONResponse({"ok": False, "error": str(exc)}, status_code=503)


def _passthrough(exc: Any) -> JSONResponse:
    body = exc.body
    if not isinstance(body, (dict, list)):
        body = {"ok": False, "error": str(body or exc)}
    return JSONResponse(body, status_code=exc.status)


async def _call(func, *args: Any, **kwargs: Any):
    """블로킹 HTTP를 스레드 풀에서 돌리고, jobvault의 오류를 응답으로 바꾼다."""
    try:
        result = await run_in_threadpool(func, *args, **kwargs)
    except _client.JobvaultUnavailable as exc:
        return _unavailable(exc)
    except _client.JobvaultError as exc:
        return _passthrough(exc)
    return JSONResponse(result)


async def _body(request: Request) -> Any:
    try:
        data = await request.json()
    except Exception:
        return {}
    return data if data is not None else {}


# 요청마다 새 클라이언트를 만든다(JOBVAULT_URL을 그때그때 읽는다)


@router.get("/health")
async def health():
    # plugin: 이 게이트웨이 웹 서버가 불러온 판과 디스크 판. 서버가 꺼져 있어도 넣는다
    plugin = await run_in_threadpool(_version.info)
    try:
        info = await run_in_threadpool(_client.JobvaultClient(timeout=3).get, "/api/health")
    except (_client.JobvaultUnavailable, _client.JobvaultError) as exc:
        return {"ok": False, "error": str(exc), "plugin": plugin}  # 꺼져 있어도 200이다. 화면이 안내를 그린다
    return {"ok": True, **(info if isinstance(info, dict) else {}), "plugin": plugin}


@router.get("/state")
async def state():
    return await _call(_client.JobvaultClient().get, "/api/state")


def _overview() -> Any:
    return _tools.overview(_client.JobvaultClient().get("/api/state"))


@router.get("/overview")
async def overview():
    return await _call(_overview)


@router.get("/todo")
async def todo(task: str = "find-jobs"):
    if task not in TODO_TASKS:
        return JSONResponse({"ok": False, "error": "task는 find-jobs 또는 update-jobs입니다"}, status_code=400)
    return await _call(_client.JobvaultClient().get, "/api/todo", params={"task": task})


@router.post("/runs")
async def start_run(request: Request):
    return await _call(_client.JobvaultClient().post, "/api/runs", await _body(request))


@router.post("/runs/{run_id}/stop")
async def stop_run(run_id: str):
    return _bad_id(run_id) or await _call(_client.JobvaultClient().post, f"/api/runs/{run_id}/stop", {})


@router.get("/runs/{run_id}/log")
async def run_log(run_id: str):
    return _bad_id(run_id) or await _call(_client.JobvaultClient().get, f"/api/runs/{run_id}/log")


@router.patch("/jobs/{job_id}")
async def patch_job(job_id: str, request: Request):
    return _bad_id(job_id) or await _call(_client.JobvaultClient().patch, f"/api/jobs/{job_id}", await _body(request))


@router.post("/jobs/{job_id}/viewed")
async def job_viewed(job_id: str):
    return _bad_id(job_id) or await _call(_client.JobvaultClient().post, f"/api/jobs/{job_id}/viewed", {})


@router.post("/applications")
async def add_application(request: Request):
    return await _call(_client.JobvaultClient().post, "/api/applications", await _body(request))


@router.patch("/applications/{application_id}")
async def patch_application(application_id: str, request: Request):
    return _bad_id(application_id) or await _call(
        _client.JobvaultClient().patch, f"/api/applications/{application_id}", await _body(request)
    )


@router.get("/companies/{company_id}/icon")
async def company_icon(company_id: str):
    bad = _bad_id(company_id)
    if bad:
        return bad
    try:
        data, content_type = await run_in_threadpool(
            _client.JobvaultClient().get_bytes, f"/api/companies/{company_id}/icon"
        )
    except _client.JobvaultUnavailable as exc:
        return _unavailable(exc)
    except _client.JobvaultError as exc:
        return _passthrough(exc)
    return Response(content=data, media_type=content_type or "application/octet-stream")
