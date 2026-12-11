"""register(ctx) 배선 시험: 가짜 ctx와 가짜 jobvault 서버로 도구·훅·스킬·실행 감시를 본다.

Hermes를 import하지 않는다. conftest는 `jobvault`를 빈 패키지로 등록해 두므로, 진짜 `__init__.py`는
다른 이름(`jobvault_real`)으로 불러온다.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import time
from pathlib import Path

import pytest

PACKAGE_DIR = Path(__file__).resolve().parent.parent
REAL_NAME = "jobvault_real"


def _load_real_package():
    for name in [n for n in sys.modules if n == REAL_NAME or n.startswith(REAL_NAME + ".")]:
        del sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        REAL_NAME, PACKAGE_DIR / "__init__.py", submodule_search_locations=[str(PACKAGE_DIR)]
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[REAL_NAME] = module
    spec.loader.exec_module(module)
    return module


class FakeCtx:
    """Hermes PluginContext 중 이 플러그인이 쓰는 부분만."""

    def __init__(self, accept_injection: bool = True, profile_name: str = "chase"):
        self.profile_name = profile_name
        self.tools: dict[str, dict] = {}
        self.hooks: dict[str, list] = {}
        self.skills: dict[str, Path] = {}
        self.injected: list[tuple[str, str | None]] = []
        self.accept_injection = accept_injection

    def register_tool(self, name, toolset, schema, handler, **kwargs):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, **kwargs}

    def register_hook(self, hook_name, callback, **kwargs):
        self.hooks.setdefault(hook_name, []).append(callback)

    def register_skill(self, name, path, **kwargs):
        self.skills[name] = Path(path)

    def inject_message(self, content, role="user", *, session_key=None, origin=None):
        self.injected.append((content, session_key))
        return self.accept_injection


@pytest.fixture
def plugin(fake, monkeypatch, tmp_path):
    """진짜 패키지. 서버 주소·데이터 폴더·세션 key를 시험용으로 바꾼다. 실 서버(:4777)는 절대 안 건드린다."""
    assert ":4777" not in fake.url
    monkeypatch.setenv("JOBVAULT_URL", fake.url)
    module = _load_real_package()
    monkeypatch.setattr(module, "_data_dir", lambda: tmp_path)
    monkeypatch.setattr(module, "_session_key", lambda: "agent:chase:desktop:ses_test")
    yield module
    module._stop_watchers()


@pytest.fixture
def ctx(plugin):
    c = FakeCtx()
    plugin.register(c)
    return c


# ---------------------------------------------------------------- 등록


def test_registers_nine_tools_hook_and_skill(plugin, ctx):
    assert set(ctx.tools) == {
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
    assert all(t["toolset"] == "jobvault" for t in ctx.tools.values())
    assert all(t["schema"]["name"] == name for name, t in ctx.tools.items())
    assert len(ctx.hooks["pre_llm_call"]) == 1
    assert ctx.skills["jobvault"].name == "SKILL.md" and ctx.skills["jobvault"].is_file()


def test_register_survives_ctx_without_skill_support(plugin):
    class Bare(FakeCtx):
        register_skill = None

    bare = Bare()
    plugin.register(bare)
    assert len(bare.tools) == 9


def test_other_profiles_get_nothing_and_keep_chase_ctx(plugin, ctx):
    pm = FakeCtx(profile_name="pm")
    plugin.register(pm)
    assert pm.tools == {} and pm.hooks == {} and pm.skills == {}
    assert plugin._PLUGIN["ctx"] is ctx  # 체이스의 inject_message 대상이 그대로다


def test_agent_profile_can_be_renamed(plugin, monkeypatch):
    monkeypatch.setenv("JOBVAULT_AGENT_PROFILE", "scout")
    scout, chase = FakeCtx(profile_name="scout"), FakeCtx(profile_name="chase")
    plugin.register(scout)
    plugin.register(chase)
    assert len(scout.tools) == 9 and chase.tools == {}


def test_ctx_without_profile_name_registers(plugin):
    old = FakeCtx()
    del old.profile_name  # profile_name이 없는 옛 Hermes
    plugin.register(old)
    assert len(old.tools) == 9


def test_register_starts_no_thread_and_writes_nothing(plugin, tmp_path):
    plugin.register(FakeCtx())
    assert plugin._live_watchers() == []
    assert list(tmp_path.iterdir()) == []


def test_manifest_lists_what_register_registers(ctx):
    import re

    text = (PACKAGE_DIR / "plugin.yaml").read_text(encoding="utf-8")
    listed = set(re.findall(r"^\s+- (jobvault_\w+)$", text, re.M))
    assert listed == set(ctx.tools)
    assert "pre_llm_call" in text


# ---------------------------------------------------------------- 도구 핸들러


def test_tool_handler_returns_json_string(ctx, fake):
    out = ctx.tools["jobvault_overview"]["handler"]({}, task_id="t")
    assert isinstance(out, str)
    data = json.loads(out)
    assert data["ok"] is True and data["jobs"]["total"] == 6
    assert fake.requests_to("GET", "/api/state")[0]["headers"]["x-jobvault"] == "1"


def test_tool_handler_reports_server_down_without_raising(ctx, dead_url, monkeypatch):
    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    data = json.loads(ctx.tools["jobvault_overview"]["handler"]({}))
    assert data["ok"] is False and "jobvault" in data["error"]


def test_tool_handler_turns_server_error_into_result(ctx, fake):
    fake.responses[("PATCH", "/api/jobs/J-0001")] = (404, {"ok": False, "message": "공고가 없습니다"})
    data = json.loads(ctx.tools["jobvault_set_job_triage"]["handler"]({"job_id": "J-0001", "triage": "interested"}))
    assert data["ok"] is False


# ---------------------------------------------------------------- pre_llm_call 훅


def _hook(ctx):
    return ctx.hooks["pre_llm_call"][0]


def test_hook_first_turn_status_line_then_only_changes(ctx, fake):
    first = _hook(ctx)(session_id="s1", is_first_turn=True)
    assert first["context"].startswith("[jobvault] 공고 6(새 3)")

    assert _hook(ctx)(session_id="s1", is_first_turn=False) is None  # 달라진 게 없다

    fake.state["jobs"]["J-0009"] = dict(fake.state["jobs"]["J-0002"], id="J-0009", title="새로 올라온 공고", triage="new")
    fake.state["applications"]["A-0001"]["stage"] = "interview"
    second = _hook(ctx)(session_id="s1", is_first_turn=False)
    assert second and "새 공고" in second["context"] and "면접" in second["context"]
    assert len(second["context"]) <= 1500

    assert _hook(ctx)(session_id="s1") is None  # 알린 것은 다시 알리지 않는다


def test_hook_tracks_each_session_separately(ctx, fake):
    assert _hook(ctx)(session_id="a")["context"].startswith("[jobvault]")
    assert _hook(ctx)(session_id="b")["context"].startswith("[jobvault]")  # b는 자기 첫 턴
    assert _hook(ctx)(session_id="a") is None


def test_hook_resumed_session_gets_diff_not_status_line(plugin, ctx, fake):
    _hook(ctx)(session_id="s1")
    fake.state["runs"]["RUN-20261210-100000"]["status"] = "done"
    fake.state["runs"]["RUN-20261210-100000"]["finishedAt"] = "2026-12-10T10:05:00+09:00"
    fresh = FakeCtx()
    plugin.register(fresh)  # 게이트웨이 재시작: 지문은 파일에서 돌아온다
    out = _hook(fresh)(session_id="s1", is_first_turn=True)
    assert out and "update-jobs" in out["context"]


def test_hook_returns_none_when_server_down(ctx, dead_url, monkeypatch):
    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    started = time.monotonic()
    assert _hook(ctx)(session_id="s1") is None
    assert time.monotonic() - started < 2


def test_hook_returns_none_on_garbage_state_or_missing_session(ctx, fake):
    fake.responses[("GET", "/api/state")] = (200, ["not", "a", "dict"])
    assert _hook(ctx)(session_id="s1") is None
    fake.responses.clear()
    assert _hook(ctx)(session_id="") is None


def test_hook_survives_unwritable_data_dir(plugin, ctx, monkeypatch):
    def boom():
        raise FileNotFoundError("agent deleted")

    monkeypatch.setattr(plugin, "_data_dir", boom)
    out = _hook(ctx)(session_id="s1")  # 기억은 못 하지만 턴은 막지 않는다
    assert out is None or out["context"].startswith("[jobvault]")


def test_hook_uses_one_second_timeout(plugin, ctx, monkeypatch):
    seen = {}
    real = plugin._client.JobvaultClient

    class Spy(real):
        def __init__(self, *a, **kw):
            seen["timeout"] = kw.get("timeout")
            super().__init__(*a, **kw)

    monkeypatch.setattr(plugin._client, "JobvaultClient", Spy)
    _hook(ctx)(session_id="s1")
    assert seen["timeout"] == 1.0


# ---------------------------------------------------------------- 실행 감시


RUN_ID = "RUN-20261210-090001"  # 가짜 서버의 POST /api/runs가 돌려주는 id


def _start_run(ctx, fake, **kwargs):
    fake.state["runs"][RUN_ID] = dict(fake.state["runs"]["RUN-20261210-100000"], id=RUN_ID, task="find-jobs", status="running")
    out = json.loads(ctx.tools["jobvault_start_run"]["handler"]({"task": "find-jobs"}, session_id="ses_test", **kwargs))
    assert out["ok"] is True and out["run_id"] == RUN_ID
    return out


def test_start_run_records_run_and_session_key(plugin, ctx, fake):
    _start_run(ctx, fake)
    entries = plugin._watch_load()
    assert [(e["run_id"], e["task"], e["session_key"]) for e in entries] == [(RUN_ID, "find-jobs", "agent:chase:desktop:ses_test")]
    plugin._stop_watchers()


def test_watch_keeps_running_then_injects_when_done(plugin, ctx, fake):
    _start_run(ctx, fake)
    plugin._stop_watchers()  # 스레드 말고 _watch_poll_once를 직접 부른다

    assert plugin._watch_poll_once() == 1
    assert ctx.injected == []

    fake.state["runs"][RUN_ID].update(
        status="done",
        steps=[{"phase": "collect", "skill": "source-wanted", "status": "done", "added": 7, "updated": 2, "note": ""}],
    )
    assert plugin._watch_poll_once() == 0
    [(message, key)] = ctx.injected
    assert key == "agent:chase:desktop:ses_test"
    assert message.startswith("[jobvault] 실행 find-jobs 끝남: 성공, 추가 7, 갱신 2")
    assert "jobvault_overview" in message
    assert plugin._watch_load() == []  # 끝난 실행은 지운다


@pytest.mark.parametrize("status,label", [("failed", "실패"), ("stopped", "멈춤"), ("check-failed", "검사 실패")])
def test_watch_reports_each_end_status(plugin, ctx, fake, status, label):
    _start_run(ctx, fake)
    plugin._stop_watchers()
    fake.state["runs"][RUN_ID]["status"] = status
    plugin._watch_poll_once()
    assert label in ctx.injected[0][0]


def test_watch_without_session_key_skips_injection(plugin, ctx, fake, monkeypatch):
    monkeypatch.setattr(plugin, "_session_key", lambda: "")
    fake.state["runs"][RUN_ID] = dict(fake.state["runs"]["RUN-20261210-100000"], id=RUN_ID, status="running")
    ctx.tools["jobvault_start_run"]["handler"]({"task": "find-jobs"}, session_id="not-a-ses-id")
    plugin._stop_watchers()
    assert plugin._watch_load()[0]["session_key"] == ""
    fake.state["runs"][RUN_ID]["status"] = "done"
    assert plugin._watch_poll_once() == 0
    assert ctx.injected == []  # 알림은 다음 턴 훅에 맡긴다


def test_watch_falls_back_to_ses_session_id(plugin, ctx, fake, monkeypatch):
    monkeypatch.setattr(plugin, "_session_key", lambda: "")
    fake.state["runs"][RUN_ID] = dict(fake.state["runs"]["RUN-20261210-100000"], id=RUN_ID, status="running")
    ctx.tools["jobvault_start_run"]["handler"]({"task": "find-jobs"}, session_id="ses_abc")
    plugin._stop_watchers()
    assert plugin._watch_load()[0]["session_key"] == "ses_abc"


def test_watch_survives_refused_injection(plugin, fake):
    refusing = FakeCtx(accept_injection=False)
    plugin.register(refusing)
    _start_run(refusing, fake)
    plugin._stop_watchers()
    fake.state["runs"][RUN_ID]["status"] = "done"
    assert plugin._watch_poll_once() == 0
    assert len(refusing.injected) == 1
    assert plugin._watch_load() == []


def test_watch_keeps_entries_while_server_is_down(plugin, ctx, fake, dead_url, monkeypatch):
    _start_run(ctx, fake)
    plugin._stop_watchers()
    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    assert plugin._watch_poll_once() == 1
    assert len(plugin._watch_load()) == 1
    assert ctx.injected == []


def test_watch_gives_up_after_six_hours(plugin, ctx, fake):
    _start_run(ctx, fake)
    plugin._stop_watchers()
    started = plugin._watch_load()[0]["started_at"]
    assert plugin._watch_poll_once(now=started + plugin.WATCH_MAX_AGE + 1) == 0
    assert plugin._watch_load() == []
    assert ctx.injected == []


def test_watch_drops_run_missing_from_state(plugin, ctx, fake):
    _start_run(ctx, fake)
    plugin._stop_watchers()
    del fake.state["runs"][RUN_ID]
    assert plugin._watch_poll_once() == 0
    assert ctx.injected == []


def test_watch_list_survives_gateway_restart(plugin, ctx, fake):
    _start_run(ctx, fake)
    plugin._stop_watchers()
    fresh = FakeCtx()
    plugin.register(fresh)  # 재시작: 감시 목록은 파일에 있다
    fake.state["runs"][RUN_ID]["status"] = "done"
    plugin._watch_poll_once()
    assert len(fresh.injected) == 1 and ctx.injected == []  # 새 ctx로 알린다


def _wait(cond, seconds=5.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if cond():
            return True
        time.sleep(0.02)
    return False


def test_watcher_thread_is_single_daemon_and_ends_on_completion(plugin, ctx, fake):
    _start_run(ctx, fake)  # 기본 간격(30초)으로 한 스레드가 이미 떴다
    assert len(plugin._live_watchers()) == 1
    assert plugin._ensure_watcher() is False  # 중복 시작 방지
    thread = plugin._live_watchers()[0]
    assert thread.daemon and thread.name == plugin.WATCH_THREAD_NAME

    # 첫 순회는 즉시 돌았고 이제 30초를 잔다. 멈추고 짧은 간격의 새 스레드로 끝남 감지를 본다
    plugin._stop_watchers()
    assert _wait(lambda: not plugin._live_watchers())
    assert plugin._ensure_watcher(interval=0.05) is True
    fake.state["runs"][RUN_ID]["status"] = "done"
    assert _wait(lambda: len(ctx.injected) == 1)
    assert _wait(lambda: not plugin._live_watchers())  # 볼 것이 없으면 스레드가 끝난다


def test_register_stops_previous_watcher(plugin, ctx, fake):
    _start_run(ctx, fake)
    assert len(plugin._live_watchers()) == 1
    plugin.register(FakeCtx())  # 재로드
    assert _wait(lambda: not plugin._live_watchers())


# ---------------------------------------------------------------- 리뷰 1차: 스레드의 데이터 폴더와 알림 로그


def test_watcher_thread_never_resolves_data_dir_itself(plugin, ctx, fake, tmp_path, monkeypatch):
    """직접 띄운 스레드는 에이전트 범위(ContextVar)를 못 물려받으므로 `_data_dir()`를 부르면 안 된다.
    범위가 잡힌 호출자(여기선 메인 스레드)가 풀어 둔 경로만 쓴다."""
    import threading

    callers: list[int] = []

    def scoped_data_dir():
        callers.append(threading.get_ident())
        if threading.get_ident() != main:
            raise AssertionError("스레드가 범위 없이 _data_dir()를 불렀다")
        return tmp_path

    main = threading.get_ident()
    monkeypatch.setattr(plugin, "_data_dir", scoped_data_dir)
    _start_run(ctx, fake)
    plugin._stop_watchers()
    assert _wait(lambda: not plugin._live_watchers())

    assert plugin._ensure_watcher(interval=0.05) is True
    fake.state["runs"][RUN_ID]["status"] = "done"
    assert _wait(lambda: len(ctx.injected) == 1)  # 스레드가 목록을 읽고 알렸다
    assert _wait(lambda: not plugin._live_watchers())
    assert plugin._watch_load() == []  # 스레드가 같은 파일에서 지웠다
    assert set(callers) == {main}


def test_thread_keeps_reading_the_resolved_dir_even_if_scope_moves(plugin, ctx, fake, tmp_path, monkeypatch):
    """스레드가 도는 동안 `_data_dir()`가 다른 곳(루트 홈)을 가리켜도 처음 풀어 둔 경로를 쓴다."""
    other = tmp_path / "root-home"
    other.mkdir()
    _start_run(ctx, fake)
    plugin._stop_watchers()
    assert _wait(lambda: not plugin._live_watchers())
    assert plugin._ensure_watcher(interval=0.05) is True
    monkeypatch.setattr(plugin, "_data_dir", lambda: other)  # 범위를 잃은 곳의 모양
    fake.state["runs"][RUN_ID]["status"] = "done"
    assert _wait(lambda: len(ctx.injected) == 1)
    assert list(other.iterdir()) == []  # 엉뚱한 폴더에는 아무것도 안 썼다


def test_ensure_watcher_skips_when_data_dir_unresolvable(plugin, ctx, fake, monkeypatch):
    _start_run(ctx, fake)
    plugin._stop_watchers()
    assert _wait(lambda: not plugin._live_watchers())

    def gone():
        raise FileNotFoundError("agent deleted")

    monkeypatch.setattr(plugin, "_data_dir", gone)
    assert plugin._ensure_watcher() is False


def test_accepted_notification_is_logged_with_run_id_and_key_prefix(plugin, ctx, fake, caplog):
    import logging

    _start_run(ctx, fake)
    plugin._stop_watchers()
    fake.state["runs"][RUN_ID]["status"] = "done"
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin._watch_poll_once()
    line = [r.getMessage() for r in caplog.records if "알림" in r.getMessage() and r.levelno == logging.INFO]
    assert len(line) == 1
    assert RUN_ID in line[0] and "agent:ch" in line[0] and "accepted=True" in line[0]
    assert "agent:chase:desktop" not in line[0]  # key 전체는 남기지 않는다


def test_refused_notification_logs_accepted_false_and_warning(plugin, fake, caplog):
    import logging

    refusing = FakeCtx(accept_injection=False)
    plugin.register(refusing)
    _start_run(refusing, fake)
    plugin._stop_watchers()
    fake.state["runs"][RUN_ID]["status"] = "done"
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin._watch_poll_once()
    msgs = [(r.levelno, r.getMessage()) for r in caplog.records]
    assert any("accepted=False" in m for _, m in msgs)
    assert any(lv == logging.WARNING and "allow_gateway_injection" in m for lv, m in msgs)
