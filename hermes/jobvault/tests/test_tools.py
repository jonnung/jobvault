"""tools 시험: 스키마, overview 요약, 도구별 메서드·경로·몸체, 오류 처리."""

from __future__ import annotations

from datetime import date

import pytest

from fake_jobvault import FakeJobvault
from jobvault.client import JobvaultClient
from jobvault import tools


# ---------------------------------------------------------------- 스키마


WRITE_TOOLS = ("jobvault_set_job_triage", "jobvault_upsert_application", "jobvault_start_run")


def test_schemas_cover_nine_tools() -> None:
    expected = {
        "jobvault_overview",
        "jobvault_list_jobs",
        "jobvault_get_job",
        "jobvault_get_company",
        "jobvault_list_applications",
        "jobvault_set_job_triage",
        "jobvault_upsert_application",
        "jobvault_start_run",
        "jobvault_run_status",
    }
    assert set(tools.SCHEMAS) == expected
    assert set(tools.HANDLERS) == expected


def test_schema_shape() -> None:
    for name, schema in tools.SCHEMAS.items():
        assert schema["name"] == name
        assert isinstance(schema["description"], str) and schema["description"]
        params = schema["parameters"]
        assert params["type"] == "object"
        assert isinstance(params["properties"], dict)
        assert isinstance(params["required"], list)
        for required in params["required"]:
            assert required in params["properties"]


def test_write_tools_tell_the_model_when_to_write() -> None:
    for name in WRITE_TOOLS:
        description = tools.SCHEMAS[name]["description"]
        assert "은우가 요청했거나 대화에서 합의한 경우에만 쓴다" in description


# ---------------------------------------------------------------- overview


def test_overview_summarizes_state(state: dict) -> None:
    result = tools.overview(state, today=date(2026, 12, 10))

    assert result["ok"] is True
    assert result["jobs"] == {
        "total": 6,
        "open": 5,
        "triage": {"new": 3, "interested": 1, "later": 1, "skipped": 1},
    }
    assert [job["id"] for job in result["top"]] == ["J-0003", "J-0001", "J-0002", "J-0006"]
    assert [job["id"] for job in result["due"]] == ["J-0003"]
    assert result["due"][0]["days"] == 5
    assert result["applications"]["total"] == 3
    assert result["applications"]["byStage"]["applied"] == 1
    assert result["applications"]["byStage"]["interview"] == 1
    assert result["applications"]["byStage"]["closed"] == 1
    assert [item["id"] for item in result["applications"]["items"]] == ["A-0002", "A-0001", "A-0003"]
    assert [run["id"] for run in result["runs"]["running"]] == ["RUN-20261210-100000"]
    assert [run["id"] for run in result["runs"]["recent"]] == [
        "RUN-20261210-090000",
        "RUN-20261209-180000",
    ]


def test_overview_counts_stale_fits(state: dict) -> None:
    # 이력(career)이 공고의 fit.scoredAt(2026-12-09T19:10+09:00)보다 늦다.
    # 열린 공고 J-0001~J-0005 가운데 적합도가 낡은 네 건. J-0004는 적합도가 없고,
    # J-0006은 닫혔고 J-0007은 합쳐졌다
    state["singles"]["career"] = {"updatedAt": "2026-12-10T09:00:00+09:00"}
    result = tools.overview(state, today=date(2026, 12, 10))

    assert result["stale_fits"] == 4


def test_overview_top_limit(state: dict) -> None:
    result = tools.overview(state, today=date(2026, 12, 10), top=1)

    assert [job["id"] for job in result["top"]] == ["J-0003"]


def test_overview_handler_uses_server_state(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_overview"]({"top": 2}, client)

    assert result["ok"] is True
    assert len(result["top"]) == 2


# ---------------------------------------------------------------- 공고


def test_list_jobs_filters(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_list_jobs"]({"triage": "new", "open_only": False}, client)

    assert result["ok"] is True
    assert result["total"] == 3
    assert {job["id"] for job in result["jobs"]} == {"J-0001", "J-0002", "J-0006"}


def test_list_jobs_defaults_to_open_only(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_list_jobs"]({"triage": "new"}, client)

    assert {job["id"] for job in result["jobs"]} == {"J-0001", "J-0002"}


def test_list_jobs_min_score_and_sort(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_list_jobs"]({"min_score": 70}, client)

    assert [job["id"] for job in result["jobs"]] == ["J-0003", "J-0001", "J-0002"]


def test_list_jobs_company_and_query(client: JobvaultClient) -> None:
    by_company = tools.HANDLERS["jobvault_list_jobs"]({"company": "데이터"}, client)
    by_query = tools.HANDLERS["jobvault_list_jobs"]({"query": "devops"}, client)

    assert {job["id"] for job in by_company["jobs"]} == {"J-0001", "J-0004"}
    assert {job["id"] for job in by_query["jobs"]} == {"J-0001"}


def test_list_jobs_limit(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_list_jobs"]({"limit": 1}, client)

    assert result["count"] == 1
    assert result["total"] == 5


def test_get_job_detail(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_get_job"]({"id": "J-0003"}, client)

    assert result["ok"] is True
    job = result["job"]
    assert job["company"] == "액션파워"
    assert job["score"] == 88
    assert job["deadline"] == "2026-12-15"
    assert job["sources"][0]["url"] == "https://example.com/J-0003"
    assert result["company"]["commute"] is None
    assert result["application"]["id"] == "A-0001"


def test_get_job_company_summary(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_get_job"]({"id": "J-0001"}, client)

    company = result["company"]
    assert company["name"] == "데이터라이즈"
    assert company["verdicts"]["growth"]["value"] == "good"
    assert company["commute"]["minutes"] == 45


def test_get_job_missing(client: JobvaultClient) -> None:
    assert tools.HANDLERS["jobvault_get_job"]({"id": "J-9999"}, client)["ok"] is False
    assert tools.HANDLERS["jobvault_get_job"]({}, client)["ok"] is False


# ---------------------------------------------------------------- 회사


def test_get_company_by_id(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_get_company"]({"id": "datarize"}, client)

    assert result["ok"] is True
    assert result["company"]["name"] == "데이터라이즈"
    assert [job["id"] for job in result["jobs"]] == ["J-0001", "J-0004"]


def test_get_company_by_name_and_alias(client: JobvaultClient) -> None:
    by_name = tools.HANDLERS["jobvault_get_company"]({"name": "액션파워"}, client)
    by_alias = tools.HANDLERS["jobvault_get_company"]({"name": "Datarize"}, client)

    assert by_name["company"]["id"] == "actionpower"
    assert by_alias["company"]["id"] == "datarize"


def test_get_company_missing(client: JobvaultClient) -> None:
    assert tools.HANDLERS["jobvault_get_company"]({"name": "없는회사"}, client)["ok"] is False


# ---------------------------------------------------------------- 지원


def test_list_applications(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_list_applications"]({}, client)

    assert result["ok"] is True
    assert result["count"] == 3
    assert result["applications"][0]["id"] == "A-0002"
    assert result["applications"][0]["next"] is None


def test_list_applications_stage_filter_and_resume(client: JobvaultClient) -> None:
    interview = tools.HANDLERS["jobvault_list_applications"]({"stage": "interview"}, client)
    applied = tools.HANDLERS["jobvault_list_applications"]({"stage": "applied"}, client)

    assert [a["id"] for a in interview["applications"]] == ["A-0002"]
    assert applied["applications"][0]["resume"] == "백엔드 이력서"
    assert applied["applications"][0]["next"] == {"what": "1차 면접", "due": "2026-12-13"}


# ---------------------------------------------------------------- 쓰기 도구


def test_set_job_triage_patches_job(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_set_job_triage"]({"id": "J-0001", "triage": "interested"}, client)

    assert result == {"ok": True, "job_id": "J-0001", "triage": "interested"}
    request = fake.requests_to("PATCH", "/api/jobs/J-0001")[0]
    assert request["body"] == {"triage": "interested"}


def test_set_job_triage_rejects_bad_values(client: JobvaultClient, fake: FakeJobvault) -> None:
    bad = tools.HANDLERS["jobvault_set_job_triage"]({"id": "J-0001", "triage": "maybe"}, client)
    missing = tools.HANDLERS["jobvault_set_job_triage"]({"triage": "later"}, client)

    assert bad["ok"] is False
    assert missing["ok"] is False
    assert fake.requests_to("PATCH", "/api/jobs/J-0001") == []


def test_upsert_application_patches_existing(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"](
        {"id": "A-0001", "stage": "interview", "stageNote": "2차 면접"}, client
    )

    assert result["ok"] is True
    assert result["action"] == "updated"
    request = fake.requests_to("PATCH", "/api/applications/A-0001")[0]
    assert request["body"] == {"stage": "interview", "stageNote": "2차 면접"}


def test_upsert_application_creates_from_job(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"]({"jobId": "J-0003"}, client)

    assert result == {"ok": True, "application_id": "A-0009", "action": "created"}
    request = fake.requests_to("POST", "/api/applications")[0]
    assert request["body"] == {
        "companyId": "actionpower",
        "title": "시니어 백엔드 개발자",
        "jobId": "J-0003",
    }


def test_upsert_application_creates_from_company_and_title(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"](
        {"companyId": "beverworks", "title": "백엔드 개발자", "stage": "applied", "appliedAt": "2026-12-10"},
        client,
    )

    assert result["ok"] is True
    request = fake.requests_to("POST", "/api/applications")[0]
    assert request["body"] == {
        "companyId": "beverworks",
        "title": "백엔드 개발자",
        "stage": "applied",
        "appliedAt": "2026-12-10",
    }


def test_upsert_application_needs_target(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"]({}, client)

    assert result["ok"] is False
    assert fake.requests_to("POST", "/api/applications") == []


def test_upsert_application_without_fields_does_not_patch(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"]({"id": "A-0001"}, client)

    assert result["ok"] is False
    assert fake.requests_to("PATCH", "/api/applications/A-0001") == []


# ---------------------------------------------------------------- 실행


def test_start_run_find_jobs(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_start_run"]({"task": "find-jobs", "ids": ["J-0001"]}, client)

    assert result == {
        "ok": True,
        "run_id": "RUN-20261210-090001",
        "task": "find-jobs",
        "agent": "claude-code",
    }
    request = fake.requests_to("POST", "/api/runs")[0]
    assert request["body"] == {"task": "find-jobs", "agent": "claude-code", "ids": ["J-0001"]}


def test_start_run_research_company(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_start_run"](
        {"task": "research-company", "target": "datarize", "skills": ["company-blind"], "note": "빠르게"},
        client,
    )

    assert result["ok"] is True
    request = fake.requests_to("POST", "/api/runs")[0]
    assert request["body"] == {
        "task": "research-company",
        "agent": "claude-code",
        "skills": ["company-blind"],
        "target": "datarize",
        "note": "빠르게",
    }


def test_start_run_rejects_unknown_task(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_start_run"]({"task": "sleep"}, client)

    assert result["ok"] is False
    assert fake.requests_to("POST", "/api/runs") == []


def test_start_run_rescore_jobs(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_start_run"]({"task": "rescore-jobs", "ids": ["J-0001", "J-0003"]}, client)

    assert result["ok"] is True
    request = fake.requests_to("POST", "/api/runs")[0]
    assert request["body"] == {
        "task": "rescore-jobs",
        "agent": "claude-code",
        "ids": ["J-0001", "J-0003"],
    }


def test_start_run_rescore_jobs_without_ids(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_start_run"]({"task": "rescore-jobs"}, client)

    assert result["ok"] is True
    request = fake.requests_to("POST", "/api/runs")[0]
    assert request["body"] == {"task": "rescore-jobs", "agent": "claude-code"}


def test_start_run_schema_leaves_agent_to_settings() -> None:
    properties = tools.SCHEMAS["jobvault_start_run"]["parameters"]["properties"]

    assert "agent" not in properties


def test_start_run_uses_default_agent_from_settings(client: JobvaultClient, fake: FakeJobvault) -> None:
    fake.state["singles"]["settings"] = {"defaultAgent": "codex"}

    result = tools.HANDLERS["jobvault_start_run"]({"task": "research-company", "target": "datarize"}, client)

    assert result["agent"] == "codex"
    request = fake.requests_to("POST", "/api/runs")[0]
    assert request["body"]["agent"] == "codex"


def test_start_run_busy_is_reported() -> None:
    with FakeJobvault(
        responses={("POST", "/api/runs"): (409, {"ok": False, "code": "busy", "message": "이미 실행 중인 일이 있습니다"})}
    ) as server:
        client = JobvaultClient(server.url, timeout=5)
        result = tools.HANDLERS["jobvault_start_run"]({"task": "find-jobs"}, client)

    assert result["ok"] is False
    assert result["status"] == 409
    assert "이미 실행 중인 일이 있습니다" in result["error"]


def test_run_status_returns_state_and_tail_of_log(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_run_status"]({"run_id": "RUN-20261210-090000"}, client)

    assert result["ok"] is True
    assert result["run"]["status"] == "done"
    assert result["run"]["added"] == 7
    assert result["log"] == ["준비", "수집 7건", "고르기 끝"]


def test_run_status_without_log(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_run_status"]({"run_id": "RUN-20261210-100000"}, client)

    assert result["ok"] is True
    assert result["log"] == []


def test_run_status_missing(client: JobvaultClient) -> None:
    result = tools.HANDLERS["jobvault_run_status"]({"run_id": "RUN-19990101-000000"}, client)

    assert result["ok"] is False


# ---------------------------------------------------------------- 오류 처리


def test_server_off_returns_ok_false(dead_url: str) -> None:
    client = JobvaultClient(dead_url, timeout=1)

    for name in ("jobvault_overview", "jobvault_list_jobs", "jobvault_get_job"):
        args = {"id": "J-0001"} if name == "jobvault_get_job" else {}
        result = tools.HANDLERS[name](args, client)
        assert result["ok"] is False
        assert "꺼져 있습니다" in result["error"]


def test_write_4xx_returns_ok_false() -> None:
    with FakeJobvault(
        responses={("PATCH", "/api/jobs/J-0001"): (400, {"ok": False, "message": "요청 값이 맞지 않습니다"})}
    ) as server:
        client = JobvaultClient(server.url, timeout=5)
        result = tools.HANDLERS["jobvault_set_job_triage"]({"id": "J-0001", "triage": "later"}, client)

    assert result["ok"] is False
    assert result["status"] == 400
    assert "요청 값이 맞지 않습니다" in result["error"]


def test_upsert_application_without_job_uses_existing_company_by_name(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"](
        {"companyName": "액션파워", "title": "백엔드 엔지니어(추천)", "channel": "지인 추천"}, client
    )

    assert result["ok"] is True
    request = fake.requests_to("POST", "/api/applications")[0]
    assert request["body"] == {
        "companyId": "actionpower",
        "title": "백엔드 엔지니어(추천)",
        "channel": "지인 추천",
        "companyName": "액션파워",
    }


def test_upsert_application_without_job_asks_for_id_of_new_company(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"]({"companyName": "하늘웍스", "title": "백엔드 엔지니어"}, client)

    assert result["ok"] is False
    assert "companyId" in result["error"]
    assert fake.requests_to("POST", "/api/applications") == []


def test_upsert_application_without_job_creates_new_company(client: JobvaultClient, fake: FakeJobvault) -> None:
    result = tools.HANDLERS["jobvault_upsert_application"](
        {"companyId": "haneul-works", "companyName": "하늘웍스", "title": "백엔드 엔지니어"}, client
    )

    assert result["ok"] is True
    request = fake.requests_to("POST", "/api/applications")[0]
    assert request["body"] == {"companyId": "haneul-works", "title": "백엔드 엔지니어", "companyName": "하늘웍스"}


def test_upsert_application_patches_retro_and_result(client: JobvaultClient, fake: FakeJobvault) -> None:
    retro = {"worked": ["스토리로 답함"], "improve": ["답이 길었다"], "lessons": ["숫자 먼저"]}
    result_value = {"outcome": "rejected", "at": "2026-12-20", "stageReached": "interview", "reason": "", "offer": None}
    tools.HANDLERS["jobvault_upsert_application"](
        {"id": "A-0001", "stage": "closed", "retro": retro, "result": result_value}, client
    )

    request = fake.requests_to("PATCH", "/api/applications/A-0001")[0]
    assert request["body"] == {"stage": "closed", "retro": retro, "result": result_value}
