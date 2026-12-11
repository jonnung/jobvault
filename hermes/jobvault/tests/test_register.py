"""register(ctx) 배선 시험: 가짜 ctx와 가짜 jobvault 서버로 도구·훅·스킬·실행 감시를 본다.

Hermes를 import하지 않는다. conftest는 `jobvault`를 빈 패키지로 등록해 두므로, 진짜 `__init__.py`는
다른 이름(`jobvault_real`)으로 불러온다.
"""

from __future__ import annotations

import importlib.util
import json
import logging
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
        self.origins: list[dict | None] = []
        self.accept_injection = accept_injection  # bool, 또는 (session_key, origin) -> bool

    def register_tool(self, name, toolset, schema, handler, **kwargs):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler, **kwargs}

    def register_hook(self, hook_name, callback, **kwargs):
        self.hooks.setdefault(hook_name, []).append(callback)

    def register_skill(self, name, path, **kwargs):
        self.skills[name] = Path(path)

    def inject_message(self, content, role="user", *, session_key=None, origin=None):
        self.injected.append((content, session_key))
        self.origins.append(origin)
        if callable(self.accept_injection):
            return self.accept_injection(session_key, origin)
        return self.accept_injection


@pytest.fixture
def plugin(fake, monkeypatch, tmp_path):
    """진짜 패키지. 서버 주소·데이터 폴더·세션 key를 시험용으로 바꾼다. 실 서버(:4777)는 절대 안 건드린다."""
    assert ":4777" not in fake.url
    monkeypatch.setenv("JOBVAULT_URL", fake.url)
    module = _load_real_package()
    monkeypatch.setattr(module, "_data_dir", lambda: tmp_path)
    monkeypatch.setattr(module, "_session_key", lambda: "agent:chase:desktop:ses_test")
    monkeypatch.setattr(module, "AUTOSTART_WATCHER", False)  # 스레드는 필요한 시험에서만 직접 띄운다
    monkeypatch.setattr(module, "_hermes_home", lambda: tmp_path)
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


def test_register_logs_loaded_version_for_chase_only(plugin, caplog):
    version = plugin._version.loaded()
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin.register(FakeCtx(profile_name="pm"))
    assert not any("plugin" in r.getMessage() and "loaded" in r.getMessage() for r in caplog.records)

    caplog.clear()
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin.register(FakeCtx())
    expected = f"jobvault plugin {version['version']} ({version['commit']}) loaded"
    assert any(r.getMessage() == expected for r in caplog.records)
    assert version["version"] == "0.2.0"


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




# ---------------------------------------------------------------- 실행 감시(상시)

import logging  # noqa: E402
import types  # noqa: E402
from datetime import datetime, timedelta  # noqa: E402

RUN_ID = "RUN-20261210-090001"  # 가짜 서버의 POST /api/runs가 돌려주는 id
WEB_RUN = "RUN-20261211-120000"  # 웹 버튼·서버 예약기가 시작한 실행(체이스 도구를 거치지 않음)
HOME_CHAT, USER = "1100000000000000001", "2200000000000000002"


def _iso(offset_seconds: float = 0) -> str:
    return (datetime.now().astimezone() + timedelta(seconds=offset_seconds)).isoformat(timespec="seconds")


@pytest.fixture
def chat(plugin, monkeypatch):
    """체이스 프로필의 .env와 config.yaml. 플러그인은 프로필 홈 기준으로 읽으므로 시험은 그 두 함수를 바꿔 끼운다."""
    seen: list = []
    box = types.SimpleNamespace(
        env={"DISCORD_HOME_CHANNEL": HOME_CHAT, "DISCORD_ALLOWED_USERS": USER}, cfg={}, homes=seen
    )
    monkeypatch.setattr(plugin, "_profile_env", lambda home: (seen.append(home), dict(box.env))[1])
    monkeypatch.setattr(plugin, "_load_config", lambda home: (seen.append(home), box.cfg)[1])
    return box


def _put_run(fake, run_id, status="running", **overrides):
    base = fake.state["runs"]["RUN-20261210-100000"]
    fake.state["runs"][run_id] = {**base, "id": run_id, "task": "find-jobs", "status": status, "startedAt": _iso(-60), **overrides}


def _start_run(ctx, fake, **kwargs):
    _put_run(fake, RUN_ID)
    out = json.loads(ctx.tools["jobvault_start_run"]["handler"]({"task": "find-jobs"}, session_id="ses_test", **kwargs))
    assert out["ok"] is True and out["run_id"] == RUN_ID
    return out


def _seed(plugin, fake):
    """처음 훑기. 이미 있는 실행은 알리지 않고 기억만 한다."""
    for run in fake.state["runs"].values():
        if run["status"] == "running":
            run["status"] = "done"  # 시험 시나리오를 깨끗하게: 가짜 서버의 진행 중 실행은 끝난 것으로
    plugin._watch_poll_once()


def _finish(fake, run_id, status="done", **overrides):
    fake.state["runs"][run_id].update(status=status, finishedAt=_iso(), **overrides)


def test_start_run_records_run_and_session_key(plugin, ctx, fake):
    _start_run(ctx, fake)
    entries = plugin._watch_load()
    assert [(e["run_id"], e["task"], e["session_key"]) for e in entries] == [(RUN_ID, "find-jobs", "agent:chase:desktop:ses_test")]


def test_start_run_falls_back_to_ses_session_id(plugin, ctx, fake, monkeypatch):
    monkeypatch.setattr(plugin, "_session_key", lambda: "")
    _put_run(fake, RUN_ID)
    ctx.tools["jobvault_start_run"]["handler"]({"task": "find-jobs"}, session_id="ses_abc")
    assert plugin._watch_load()[0]["session_key"] == "ses_abc"


def test_start_run_without_session_key_keeps_empty_key_and_logs(plugin, ctx, fake, monkeypatch, caplog):
    monkeypatch.setattr(plugin, "_session_key", lambda: "")
    _put_run(fake, RUN_ID)
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        ctx.tools["jobvault_start_run"]["handler"]({"task": "find-jobs"}, session_id="local-0123456789abcdef")
    assert plugin._watch_load()[0]["session_key"] == ""
    assert any("local-0123" in r.getMessage() for r in caplog.records)


def test_first_poll_only_seeds_and_never_notifies(plugin, ctx, fake, chat):
    # 가짜 서버에는 끝난 실행 3개와 진행 중 1개가 있다
    assert plugin._watch_poll_once() == 1
    assert ctx.injected == []
    saved = json.loads((plugin._data_dir() / "run-notify.json").read_text(encoding="utf-8"))
    assert saved["seeded"] is True and set(saved["running"]) == {"RUN-20261210-100000"}
    assert set(saved["notified"]) == {"RUN-20261210-090000", "RUN-20261209-180000"} | (
        set(fake.state["runs"]) - {"RUN-20261210-090000", "RUN-20261209-180000", "RUN-20261210-100000"}
    )
    assert plugin._watch_poll_once() == 1
    assert ctx.injected == []


def test_any_run_ending_notifies_the_home_channel(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)  # 웹 버튼이 시작: 체이스 도구를 거치지 않았다
    assert plugin._watch_poll_once() == 1
    assert ctx.injected == []

    _finish(fake, WEB_RUN, steps=[{"phase": "collect", "skill": "source-wanted", "status": "done", "added": 7, "updated": 2, "note": ""}])
    assert plugin._watch_poll_once() == 0
    [(message, key)] = ctx.injected
    assert key is None
    assert message.startswith("[jobvault] 실행 find-jobs 끝남: 성공, 추가 7, 갱신 2")
    assert "jobvault_overview" in message and "시작" not in message  # 누가 시작했는지는 모르니 쓰지 않는다
    assert ctx.origins == [{"platform": "discord", "chat_id": HOME_CHAT, "user_id": USER, "chat_type": "group"}]


@pytest.mark.parametrize("status,label", [("failed", "실패"), ("check-failed", "검사 실패")])
def test_each_end_status_is_reported(plugin, ctx, fake, chat, status, label):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN, status)
    plugin._watch_poll_once()
    assert label in ctx.injected[0][0]


def test_stopped_run_is_not_reported_like_the_desktop_notifier(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN, "stopped")
    plugin._watch_poll_once()
    assert ctx.injected == []
    _finish(fake, WEB_RUN, "failed")  # 알린 것으로 기억하지 않아도 같은 id가 다시 알림이 되면 안 된다는 뜻이 아니다
    plugin._watch_poll_once()
    assert ctx.injected == []  # stopped도 처리됨으로 기억한다


def test_same_run_is_not_reported_twice_even_after_restart(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    plugin._watch_poll_once()
    plugin._watch_poll_once()
    assert len(ctx.injected) == 1

    fresh = FakeCtx()
    plugin.register(fresh)  # 게이트웨이 재시작: 기억은 파일에서 돌아온다
    plugin._watch_poll_once()
    assert fresh.injected == []


def test_run_that_ended_while_gateway_was_down_is_reported_once_if_recent(plugin, ctx, fake, chat):
    _seed(plugin, fake)  # 게이트웨이가 한 번 떠 있었다
    _put_run(fake, WEB_RUN, "done", startedAt=_iso(-3600))  # 꺼진 사이 시작하고 끝났다
    _put_run(fake, "RUN-20261201-000000", "done", startedAt=_iso(-3 * 86400))  # 사흘 전: 알리기엔 늦다
    _put_run(fake, "RUN-20261211-120001", "failed", startedAt=_iso(-1800))
    plugin._watch_poll_once()
    assert sorted(m[0].split("끝남: ")[1].split(".")[0] for m in ctx.injected) == ["성공", "실패"]
    plugin._watch_poll_once()
    assert len(ctx.injected) == 2


def test_run_seen_running_is_reported_even_if_older_than_a_day(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN, startedAt=_iso(-2 * 86400))
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    plugin._watch_poll_once()
    assert len(ctx.injected) == 1


def test_server_down_changes_nothing(plugin, ctx, fake, chat, dead_url, monkeypatch):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    before = (plugin._data_dir() / "run-notify.json").read_text(encoding="utf-8")
    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    assert plugin._watch_poll_once() is None
    assert ctx.injected == []
    assert (plugin._data_dir() / "run-notify.json").read_text(encoding="utf-8") == before


def test_unseeded_poll_with_server_down_stays_unseeded(plugin, ctx, fake, chat, dead_url, monkeypatch):
    monkeypatch.setenv("JOBVAULT_URL", dead_url)
    assert plugin._watch_poll_once() is None
    assert not (plugin._data_dir() / "run-notify.json").exists()


def test_failed_state_write_skips_the_notification_instead_of_repeating_it(plugin, ctx, fake, chat, monkeypatch):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    real = plugin._write_json
    monkeypatch.setattr(plugin, "_write_json", lambda name, value, base=None: False if name == "run-notify.json" else real(name, value, base))
    plugin._watch_poll_once()
    assert ctx.injected == []


# ---- 체이스가 시작한 실행: 세션 알림, 유예


def test_chase_started_run_also_notifies_its_own_session(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _start_run(ctx, fake)
    plugin._watch_poll_once()
    _finish(fake, RUN_ID)
    plugin._watch_poll_once()
    assert ctx.injected[0][1] is None and ctx.origins[0]["chat_id"] == HOME_CHAT  # 홈 채널
    assert ctx.injected[1] == (ctx.injected[0][0], "agent:chase:desktop:ses_test")  # 시작한 세션
    assert plugin._watch_load() == []  # 끝난 실행의 항목은 지운다


def test_session_that_is_the_home_chat_is_not_notified_twice(plugin, ctx, fake, chat, monkeypatch):
    monkeypatch.setattr(plugin, "_session_key", lambda: f"agent:chase:discord:group:{HOME_CHAT}:{USER}")
    _seed(plugin, fake)
    _start_run(ctx, fake)
    plugin._watch_poll_once()
    _finish(fake, RUN_ID)
    plugin._watch_poll_once()
    assert len(ctx.injected) == 1 and ctx.origins[0] is not None


def test_run_not_in_state_yet_is_kept_for_the_grace_period(plugin, ctx, fake, chat):
    """버그 1: /api/state는 fs.watch 캐시라 방금 만든 실행이 바로 안 보인다. 시작 직후 감시를 버리면 안 된다."""
    _seed(plugin, fake)
    _start_run(ctx, fake)
    del fake.state["runs"][RUN_ID]  # 아직 캐시에 안 올라왔다
    started = plugin._watch_load()[0]["started_at"]
    plugin._watch_poll_once(now=started + 5)
    assert [e["run_id"] for e in plugin._watch_load()] == [RUN_ID]

    _put_run(fake, RUN_ID)  # 이제 보인다
    plugin._watch_poll_once(now=started + 40)
    _finish(fake, RUN_ID)
    plugin._watch_poll_once(now=started + 70)
    assert len(ctx.injected) == 2  # 홈 채널 + 시작한 세션
    assert plugin._watch_load() == []


def test_run_never_appearing_in_state_is_dropped_after_the_grace_period(plugin, ctx, fake, chat, caplog):
    _seed(plugin, fake)
    _start_run(ctx, fake)
    del fake.state["runs"][RUN_ID]
    started = plugin._watch_load()[0]["started_at"]
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin._watch_poll_once(now=started + plugin.WATCH_GRACE + 1)
    assert plugin._watch_load() == [] and ctx.injected == []
    assert any(RUN_ID in r.getMessage() for r in caplog.records)


def test_chase_started_entry_is_dropped_after_six_hours(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _start_run(ctx, fake)
    started = plugin._watch_load()[0]["started_at"]
    plugin._watch_poll_once(now=started + plugin.WATCH_MAX_AGE + 1)
    assert plugin._watch_load() == []
    _finish(fake, RUN_ID)
    plugin._watch_poll_once()  # 세션 알림은 없지만 홈 채널에는 알린다
    assert len(ctx.injected) == 1 and ctx.origins[0] is not None


# ---- 알림 대상(origin)


def test_run_notify_false_turns_off_the_home_channel_only(plugin, ctx, fake, chat):
    chat.cfg["plugins"] = {"entries": {"jobvault": {"run_notify": False}}}
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    _start_run(ctx, fake)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    _finish(fake, RUN_ID)
    plugin._watch_poll_once()
    assert ctx.origins == [None] and ctx.injected[0][1] == "agent:chase:desktop:ses_test"  # 체이스가 시작한 것만 세션으로


def test_notify_origin_override_replaces_autodetection(plugin, ctx, fake, chat):
    chat.cfg["plugins"] = {"entries": {"jobvault": {"notify_origin": {"chat_id": "42", "user_id": "7", "chat_type": "group"}}}}
    chat.env.clear()  # .env가 없어도 된다
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    plugin._watch_poll_once()
    assert ctx.origins == [{"platform": "discord", "chat_id": "42", "user_id": "7", "chat_type": "group"}]


def test_origin_fills_blanks_from_profile_env_in_the_plugins_home(plugin, ctx, fake, chat, tmp_path):
    """게이트웨이 한 프로세스가 여러 프로필을 돌리므로 os.environ이 아니라 프로필 홈에서 읽는다."""
    chat.cfg["plugins"] = {"entries": {"jobvault": {"notify_origin": {"chat_type": "group"}}}}
    chat.env["DISCORD_ALLOWED_USERS"] = "someone-name, 555 ,666"  # 이름은 건너뛰고 첫 숫자 id
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once(home=tmp_path)
    _finish(fake, WEB_RUN)
    plugin._watch_poll_once(home=tmp_path)
    assert ctx.origins == [{"platform": "discord", "chat_id": HOME_CHAT, "user_id": "555", "chat_type": "group"}]
    assert chat.homes and all(h == tmp_path for h in chat.homes)


def test_home_channel_falls_back_to_config_yaml_and_thread(plugin, chat):
    chat.env.pop("DISCORD_HOME_CHANNEL")
    chat.cfg["platforms"] = {"discord": {"home_channel": {"chat_id": "321", "thread_id": "654"}}}
    origin, why = plugin._resolve_origin(chat.cfg, None)
    assert why == ""
    assert origin == {
        "platform": "discord", "chat_id": "654", "thread_id": "654", "parent_chat_id": "321",
        "chat_type": "thread", "user_id": USER,
    }
    chat.env["DISCORD_HOME_CHANNEL"] = "999"  # env가 config보다 먼저(cron과 같은 순서)
    origin, _ = plugin._resolve_origin(chat.cfg, None)
    assert origin["chat_id"] == "999" and "thread_id" not in origin


@pytest.mark.parametrize("drop,expect", [("DISCORD_HOME_CHANNEL", "HOME_CHANNEL"), ("DISCORD_ALLOWED_USERS", "ALLOWED_USERS")])
def test_missing_home_or_user_logs_a_warning_and_sends_nothing(plugin, ctx, fake, chat, caplog, drop, expect):
    chat.env.pop(drop)
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin._watch_poll_once()
    assert ctx.injected == []
    assert any(r.levelno == logging.WARNING and expect in r.getMessage() for r in caplog.records)


def test_default_chat_type_is_group_and_never_guessed(plugin, fake, chat):
    """틀린 chat_type은 별도 세션 key가 되므로 dm·group을 번갈아 시도하지 않는다."""
    refusing = FakeCtx(accept_injection=False)
    plugin.register(refusing)
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    plugin._watch_poll_once()
    assert [o["chat_type"] for o in refusing.origins] == ["group"]
    assert not hasattr(plugin, "_origin_variants")


def test_dm_home_channel_via_notify_origin_chat_type(plugin, ctx, fake, chat):
    chat.cfg["plugins"] = {"entries": {"jobvault": {"notify_origin": {"chat_type": "dm"}}}}
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    plugin._watch_poll_once()
    assert [o["chat_type"] for o in ctx.origins] == ["dm"]


def _refuse_then_finish(plugin, fake, ctx_refusing):
    plugin.register(ctx_refusing)
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)


def test_refused_origin_logs_the_checklist(plugin, fake, chat, caplog):
    refusing = FakeCtx(accept_injection=False)
    _refuse_then_finish(plugin, fake, refusing)
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin._watch_poll_once()
    assert [o["chat_type"] for o in refusing.origins] == ["group"]
    assert any(r.levelno == logging.WARNING and "allow_gateway_injection" in r.getMessage() for r in caplog.records)


def test_refused_notification_is_retried_by_a_process_that_can_deliver(plugin, fake, chat):
    """이 프로세스에 게이트웨이가 없거나(inject_message가 False) 아직 안 떴을 때 알림이 영영 사라지면 안 된다.
    같은 데이터 폴더를 보는 다른 쪽이 받아들이면 정확히 한 번만 알려진다."""
    refusing = FakeCtx(accept_injection=False)
    _refuse_then_finish(plugin, fake, refusing)
    plugin._watch_poll_once()
    assert len(refusing.injected) == 1  # 거절(group)
    accepting = FakeCtx()
    plugin.register(accepting)
    plugin._watch_poll_once()
    plugin._watch_poll_once()
    assert len(accepting.injected) == 1 and accepting.origins[0]["chat_type"] == "group"


def test_refused_notification_gives_up_after_the_attempt_cap(plugin, fake, chat, caplog):
    refusing = FakeCtx(accept_injection=False)
    _refuse_then_finish(plugin, fake, refusing)
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        for _ in range(plugin.NOTIFY_ATTEMPTS + 2):
            plugin._watch_poll_once()
    assert len(refusing.injected) == plugin.NOTIFY_ATTEMPTS
    assert any("그만둡니다" in r.getMessage() for r in caplog.records)
    saved = json.loads((plugin._data_dir() / "run-notify.json").read_text(encoding="utf-8"))
    assert WEB_RUN in saved["notified"] and saved["pending"] == {}


def test_run_being_sent_by_another_process_is_left_alone_until_its_lease_ends(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    path = plugin._data_dir() / "run-notify.json"
    saved = json.loads(path.read_text(encoding="utf-8"))
    now = time.time()
    saved["pending"] = {WEB_RUN: {"attempts": 1, "lease": now + 30}}  # 다른 프로세스가 보내는 중
    path.write_text(json.dumps(saved), encoding="utf-8")
    plugin._watch_poll_once(now=now)
    assert ctx.injected == []
    plugin._watch_poll_once(now=now + 31)  # 임대가 끝났다: 보낸 쪽이 죽었다고 보고 이어받는다
    assert len(ctx.injected) == 1


def test_inject_exception_does_not_break_the_poll(plugin, fake, chat):
    class Boom(FakeCtx):
        def inject_message(self, *a, **kw):
            raise RuntimeError("gateway gone")

    boom = Boom()
    plugin.register(boom)
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    plugin._watch_poll_once()
    _finish(fake, WEB_RUN)
    assert plugin._watch_poll_once() == 0


def test_session_notification_log_has_run_id_and_key_prefix_only(plugin, ctx, fake, chat, caplog):
    _seed(plugin, fake)
    _start_run(ctx, fake)
    plugin._watch_poll_once()
    _finish(fake, RUN_ID)
    with caplog.at_level(logging.INFO, logger=plugin.logger.name):
        plugin._watch_poll_once()
    line = [r.getMessage() for r in caplog.records if "session_key=" in r.getMessage()]
    assert len(line) == 1 and RUN_ID in line[0] and "agent:ch" in line[0] and "accepted=True" in line[0]
    assert "agent:chase:desktop" not in line[0]  # key 전체는 남기지 않는다


# ---- 스레드


def _wait(cond, seconds=5.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if cond():
            return True
        time.sleep(0.02)
    return False


def test_register_starts_one_always_on_daemon_thread(plugin, monkeypatch, tmp_path):
    monkeypatch.setattr(plugin, "AUTOSTART_WATCHER", True)
    plugin.register(FakeCtx())
    [thread] = plugin._live_watchers()
    assert thread.daemon and thread.name == plugin.WATCH_THREAD_NAME
    assert plugin._ensure_watcher() is False  # 중복 시작 방지
    plugin.register(FakeCtx(profile_name="pm"))  # 다른 에이전트는 건드리지 않는다
    assert plugin._live_watchers() == [thread]


def test_reload_replaces_the_thread(plugin, monkeypatch):
    monkeypatch.setattr(plugin, "AUTOSTART_WATCHER", True)
    plugin.register(FakeCtx())
    [old] = plugin._live_watchers()
    plugin.register(FakeCtx())  # 재로드
    assert _wait(lambda: not old.is_alive())
    assert len(plugin._live_watchers()) == 1 and plugin._live_watchers()[0] is not old


def test_thread_keeps_running_with_nothing_to_watch_and_detects_endings(plugin, ctx, fake, chat):
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    assert plugin._ensure_watcher(interval=0.05) is True
    time.sleep(0.2)
    assert plugin._live_watchers() and ctx.injected == []  # 체이스 도구로 시작한 실행이 없어도 계속 본다
    _finish(fake, WEB_RUN)
    assert _wait(lambda: len(ctx.injected) == 1)
    time.sleep(0.2)
    assert len(ctx.injected) == 1
    assert plugin._live_watchers()


def test_thread_never_resolves_data_dir_or_home_itself(plugin, ctx, fake, chat, tmp_path, monkeypatch):
    """직접 띄운 스레드는 에이전트 범위(ContextVar)를 못 물려받으므로 `_data_dir()`·`_hermes_home()`을 부르면 안 된다.
    범위가 잡힌 호출자(여기선 메인 스레드)가 풀어 둔 경로만 쓴다."""
    import threading

    main = threading.get_ident()

    def scoped(value):
        def resolve():
            if threading.get_ident() != main:
                raise AssertionError("스레드가 범위 없이 경로를 풀었다")
            return value

        return resolve

    monkeypatch.setattr(plugin, "_data_dir", scoped(tmp_path))
    monkeypatch.setattr(plugin, "_hermes_home", scoped(tmp_path))
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    assert plugin._ensure_watcher(interval=0.05) is True
    _finish(fake, WEB_RUN)
    assert _wait(lambda: len(ctx.injected) == 1)
    assert chat.homes and all(h == tmp_path for h in chat.homes)  # 알림 때 프로필 홈을 그대로 넘겼다


def test_thread_keeps_using_the_resolved_dir_even_if_scope_moves(plugin, ctx, fake, chat, tmp_path, monkeypatch):
    other = tmp_path / "root-home"
    other.mkdir()
    _seed(plugin, fake)
    _put_run(fake, WEB_RUN)
    assert plugin._ensure_watcher(interval=0.05) is True
    monkeypatch.setattr(plugin, "_data_dir", lambda: other)  # 범위를 잃은 곳의 모양
    _finish(fake, WEB_RUN)
    assert _wait(lambda: len(ctx.injected) == 1)
    assert list(other.iterdir()) == []  # 엉뚱한 폴더에는 아무것도 안 썼다


def test_ensure_watcher_skips_when_data_dir_unresolvable(plugin, ctx, monkeypatch):
    def gone():
        raise FileNotFoundError("agent deleted")

    monkeypatch.setattr(plugin, "_data_dir", gone)
    assert plugin._ensure_watcher() is False
    assert plugin._live_watchers() == []


def test_hook_restarts_a_dead_thread(plugin, ctx, fake, chat, monkeypatch):
    monkeypatch.setattr(plugin, "AUTOSTART_WATCHER", True)
    assert plugin._live_watchers() == []
    _hook(ctx)(session_id="s1")
    assert len(plugin._live_watchers()) == 1
