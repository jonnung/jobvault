"""client.JobvaultClient 시험: 헤더, 메서드, 오류 처리."""

from __future__ import annotations

import json
import urllib.error
import urllib.request

import pytest

from fake_jobvault import FakeJobvault
from jobvault.client import JobvaultClient, JobvaultError, JobvaultUnavailable


def test_every_request_carries_x_jobvault_header(client: JobvaultClient, fake: FakeJobvault) -> None:
    client.get("/api/health")
    client.post("/api/jobs/J-0001/viewed", {})
    client.patch("/api/jobs/J-0001", {"triage": "interested"})

    assert len(fake.requests) == 3
    assert all(r["headers"].get("x-jobvault") == "1" for r in fake.requests)


def test_json_body_sets_content_type(client: JobvaultClient, fake: FakeJobvault) -> None:
    client.patch("/api/jobs/J-0001", {"triage": "later"})

    request = fake.requests_to("PATCH", "/api/jobs/J-0001")[0]
    assert request["headers"].get("content-type") == "application/json"
    assert request["body"] == {"triage": "later"}


def test_post_and_patch_use_right_methods(client: JobvaultClient, fake: FakeJobvault) -> None:
    assert client.post("/api/applications", {"companyId": "x", "title": "y"})["ok"] is True
    assert client.patch("/api/applications/A-0001", {"stage": "applied"})["ok"] is True

    assert fake.requests_to("POST", "/api/applications")
    assert fake.requests_to("PATCH", "/api/applications/A-0001")


def test_get_passes_query_params(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = client.get("/api/todo", {"task": "find-jobs"})

    assert result["task"] == "find-jobs"
    request = fake.requests_to("GET", "/api/todo")[0]
    assert "task=find-jobs" in request["query"]


def test_get_bytes_returns_body_and_content_type(client: JobvaultClient, fake: FakeJobvault) -> None:
    body, content_type = client.get_bytes("/api/companies/datarize/icon")

    assert body.startswith(b"\x89PNG")
    assert content_type == "image/png"


def test_server_without_header_is_rejected(fake: FakeJobvault) -> None:
    with pytest.raises(urllib.error.HTTPError) as info:
        urllib.request.urlopen(f"{fake.url}/api/state", timeout=5)
    assert info.value.code == 403


def test_unavailable_when_server_is_off(dead_url: str) -> None:
    client = JobvaultClient(dead_url, timeout=1)

    with pytest.raises(JobvaultUnavailable) as info:
        client.get("/api/state")

    assert "꺼져 있습니다" in str(info.value)


def test_4xx_raises_jobvault_error_with_body() -> None:
    server = FakeJobvault(responses={("GET", "/api/health"): (400, {"ok": False, "message": "값이 맞지 않습니다"})}).start()
    try:
        client = JobvaultClient(server.url, timeout=5)
        with pytest.raises(JobvaultError) as info:
            client.get("/api/health")
    finally:
        server.stop()

    assert info.value.status == 400
    assert info.value.body == {"ok": False, "message": "값이 맞지 않습니다"}
    assert "값이 맞지 않습니다" in str(info.value)


def test_5xx_raises_jobvault_error() -> None:
    server = FakeJobvault(responses={("GET", "/api/state"): (500, {"ok": False, "message": "서버 오류"})}).start()
    try:
        client = JobvaultClient(server.url, timeout=5)
        with pytest.raises(JobvaultError) as info:
            client.get("/api/state")
    finally:
        server.stop()

    assert info.value.status == 500


def test_error_body_can_be_text() -> None:
    server = FakeJobvault(responses={("GET", "/api/health"): (400, "boom")}).start()
    try:
        client = JobvaultClient(server.url, timeout=5)
        with pytest.raises(JobvaultError) as info:
            client.get("/api/health")
    finally:
        server.stop()

    assert info.value.status == 400
    assert info.value.body == "boom"


def test_base_url_defaults_to_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("JOBVAULT_URL", "http://127.0.0.1:9999/")
    client = JobvaultClient()

    assert client.base_url == "http://127.0.0.1:9999"


def test_state_is_json(client: JobvaultClient) -> None:
    state = client.get("/api/state")

    assert state["jobs"]["J-0001"]["title"] == "DevOps Engineer"
    json.dumps(state)  # 직렬화할 수 있어야 한다
