"""dashboard/plugin_api.py 허용 목록 프록시 시험. FastAPI TestClient와 가짜 jobvault 서버를 쓴다."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

API_FILE = Path(__file__).resolve().parent.parent / "dashboard" / "plugin_api.py"
PREFIX = "/api/plugins/jobvault"


def _load_api():
    # 게이트웨이처럼 파일 하나만 따로 불러온다(패키지가 아니다)
    name = "hermes_dashboard_plugin_jobvault"
    sys.modules.pop(name, None)
    spec = importlib.util.spec_from_file_location(name, API_FILE)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def api(fake, monkeypatch):
    assert ":4777" not in fake.url  # 실 서버로 가는 요청이 없게
    monkeypatch.setenv("JOBVAULT_URL", fake.url)
    app = FastAPI()
    app.include_router(_load_api().router, prefix=PREFIX)
    return TestClient(app)


def _only(fake, method, path):
    found = fake.requests_to(method, path)
    assert len(found) == 1, fake.requests
    return found[0]


def test_loads_standalone_with_sibling_modules():
    module = _load_api()
    assert module._client.JobvaultClient and callable(module._tools.overview)


def test_health_ok_and_down_is_still_200(api, fake, dead_url, monkeypatch):
    body = api.get(f"{PREFIX}/health").json()
    assert body["ok"] is True and body["app"] == "jobvault"
    assert _only(fake, "GET", "/api/health")["headers"]["x-jobvault"] == "1"

    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    down = api.get(f"{PREFIX}/health")
    assert down.status_code == 200 and down.json()["ok"] is False and "jobvault" in down.json()["error"]


def test_state_passthrough(api, fake):
    assert api.get(f"{PREFIX}/state").json()["jobs"]["J-0001"]["title"] == "DevOps Engineer"


def test_overview_reuses_tool_summary(api):
    body = api.get(f"{PREFIX}/overview").json()
    assert body["ok"] is True and body["jobs"]["total"] == 6 and body["applications"]["total"] == 3
    assert "recent" in body["runs"]


def test_todo_validates_task(api, fake):
    assert api.get(f"{PREFIX}/todo", params={"task": "update-jobs"}).json()["task"] == "update-jobs"
    assert api.get(f"{PREFIX}/todo").json()["task"] == "find-jobs"
    assert api.get(f"{PREFIX}/todo", params={"task": "rm -rf"}).status_code == 400
    assert len(fake.requests_to("GET", "/api/todo")) == 2


def test_start_run_forwards_body(api, fake):
    res = api.post(f"{PREFIX}/runs", json={"task": "find-jobs", "agent": "claude-code"})
    assert res.status_code == 200 and res.json()["id"] == "RUN-20261210-090001"
    sent = _only(fake, "POST", "/api/runs")
    assert sent["body"] == {"task": "find-jobs", "agent": "claude-code"}
    assert sent["headers"]["content-type"] == "application/json"


def test_conflict_passes_through_status_and_json(api, fake):
    fake.responses[("POST", "/api/runs")] = (409, {"ok": False, "code": "busy", "message": "이미 실행 중입니다"})
    res = api.post(f"{PREFIX}/runs", json={"task": "find-jobs", "agent": "claude-code"})
    assert res.status_code == 409 and res.json()["code"] == "busy"


def test_stop_and_log(api, fake):
    assert api.post(f"{PREFIX}/runs/RUN-20261210-090000/stop").json() == {"ok": True}
    assert api.get(f"{PREFIX}/runs/RUN-20261210-090000/log").json()["lines"][0] == "준비"
    missing = api.get(f"{PREFIX}/runs/RUN-20261201-000000/log")
    assert missing.status_code == 404  # jobvault의 404가 그대로 간다
    assert fake.requests_to("POST", "/api/runs/RUN-20261210-090000/stop")


def test_jobs_and_applications_writes(api, fake):
    assert api.patch(f"{PREFIX}/jobs/J-0001", json={"triage": "interested"}).json() == {"ok": True}
    assert _only(fake, "PATCH", "/api/jobs/J-0001")["body"] == {"triage": "interested"}

    assert api.post(f"{PREFIX}/jobs/J-0001/viewed").status_code == 200
    assert _only(fake, "POST", "/api/jobs/J-0001/viewed")

    created = api.post(f"{PREFIX}/applications", json={"companyId": "datarize", "title": "DevOps Engineer", "jobId": "J-0001"})
    assert created.json()["id"] == "A-0009"
    assert _only(fake, "POST", "/api/applications")["body"]["jobId"] == "J-0001"

    assert api.patch(f"{PREFIX}/applications/A-0001", json={"stage": "interview"}).status_code == 200
    assert _only(fake, "PATCH", "/api/applications/A-0001")["body"] == {"stage": "interview"}


def test_company_icon_returns_bytes_and_content_type(api):
    res = api.get(f"{PREFIX}/companies/datarize/icon")
    assert res.status_code == 200 and res.headers["content-type"] == "image/png"
    assert res.content.startswith(b"\x89PNG")
    assert api.get(f"{PREFIX}/companies/nope/icon").status_code == 404


@pytest.mark.parametrize(
    "method,path",
    [
        ("get", "/runs/..%2F..%2Fapi%2Fstate/log"),
        ("get", "/runs/-bad/log"),
        ("post", "/runs/a b/stop"),
        ("patch", "/jobs/.hidden"),
        ("post", "/jobs/%3Bdrop/viewed"),
        ("patch", "/applications/_x"),
        ("get", "/companies/.-x/icon"),
    ],
)
def test_bad_ids_are_refused_before_reaching_jobvault(api, fake, method, path):
    res = getattr(api, method)(f"{PREFIX}{path}")
    assert res.status_code in (400, 404)  # 400: 형식 거부, 404: 경로가 맞지 않음
    assert fake.requests == []


def test_paths_outside_allowlist_are_404(api, fake):
    for path in ("/singles/settings", "/heal/overrides", "/jobs", "/applications/A-0001/documents", "/api/state"):
        assert api.get(f"{PREFIX}{path}").status_code in (404, 405)
    assert api.delete(f"{PREFIX}/applications/A-0001").status_code == 405
    assert api.put(f"{PREFIX}/jobs/J-0001", json={}).status_code == 405
    assert fake.requests == []


def test_down_server_is_503_with_error_message(api, dead_url, monkeypatch):
    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    for res in (api.get(f"{PREFIX}/state"), api.get(f"{PREFIX}/overview"), api.post(f"{PREFIX}/runs", json={}), api.get(f"{PREFIX}/companies/datarize/icon")):
        assert res.status_code == 503
        assert res.json()["ok"] is False and "jobvault" in res.json()["error"]


def test_blocking_calls_run_in_threadpool(api, monkeypatch):
    import threading

    module = sys.modules["hermes_dashboard_plugin_jobvault"]
    main = threading.get_ident()
    seen = []
    real = module._client.JobvaultClient.get

    def spy(self, *a, **kw):
        seen.append(threading.get_ident())
        return real(self, *a, **kw)

    monkeypatch.setattr(module._client.JobvaultClient, "get", spy)
    assert api.get(f"{PREFIX}/state").status_code == 200
    assert seen and all(t != main for t in seen)


def test_health_carries_plugin_version_up_or_down(api, dead_url, monkeypatch):
    up = api.get(f"{PREFIX}/health").json()
    plugin = up["plugin"]
    assert plugin["version"] and plugin["stale"] is False and plugin["loadedAt"]
    assert plugin["disk"]["version"] == plugin["version"]

    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    down = api.get(f"{PREFIX}/health").json()
    assert down["ok"] is False and down["plugin"]["version"] == plugin["version"]


def test_health_plugin_stale_when_disk_differs(api, monkeypatch):
    import sys

    module = sys.modules["hermes_dashboard_plugin_jobvault"]
    monkeypatch.setattr(module._version, "disk", lambda package_dir=None: {"version": "99.0.0", "commit": None})
    plugin = api.get(f"{PREFIX}/health").json()["plugin"]
    assert plugin["stale"] is True and plugin["disk"] == {"version": "99.0.0", "commit": None}
