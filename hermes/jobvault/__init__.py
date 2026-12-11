"""jobvault Hermes 플러그인 — Python 반쪽(도구, pre_llm_call 훅, 실행 감시).

정본은 jobvault 서버(`./jobvault`, 기본 http://127.0.0.1:4777)다. 이 플러그인은 그 서버에 붙는
또 하나의 클라이언트이고, `data/`를 직접 읽거나 쓰지 않는다. 설계는 hermes/DESIGN.md.

세 겹으로 체이스가 상태를 안다.
1. 도구: 언제든 조회·기록(tools.py)
2. pre_llm_call 훅: 세션마다 마지막으로 알린 지문과 달라진 것만 턴 앞에 붙인다
3. 실행 감시: 누가 시작했든(웹 버튼, 서버 예약기, Desktop, 체이스 도구) jobvault의 실행이 끝나면
   체이스의 홈 채널(Discord)에 inject_message(origin=)로 알린다. 체이스 도구로 시작한 실행은 시작한 세션에도 알린다
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterator

from . import client as _client
from . import digest, tools
from . import version as _version

logger = logging.getLogger(__name__)

PLUGIN_NAME = "jobvault"
TOOLSET = "jobvault"
AGENT_PROFILE = "chase"  # 도구·훅·스킬을 받는 에이전트. JOBVAULT_AGENT_PROFILE로 바꾼다

HOOK_TIMEOUT = 1.0  # pre_llm_call의 상태 조회 제한(초). 턴을 막지 않는다
WATCH_INTERVAL = 300.0  # 실행 감시 간격(초). 조사는 수 분~수십 분 걸려 5분이면 충분하다
WATCH_MAX_AGE = 6 * 3600  # 체이스가 시작한 실행이 이보다 오래 안 끝나면 세션 알림 대상에서 뺀다(초)
WATCH_GRACE = 120.0  # 시작한 실행이 서버 상태에 아직 안 보여도 이 시간은 기다린다(초). /api/state는 fs.watch 캐시라 늦다
WATCH_CATCHUP = 24 * 3600  # 게이트웨이가 꺼진 사이 끝난 실행은 시작이 이 안이면 한 번 알린다(초)
WATCH_THREAD_NAME = "jobvault-run-watch"
AUTOSTART_WATCHER = True  # register가 감시 스레드를 바로 띄운다(테스트가 끈다)
NOTIFIED_KEEP = 500  # 알린 실행 id를 기억하는 수 상한
NOTIFY_ATTEMPTS = 3  # 알림이 거절돼도 이 횟수까지는 다음 훑기에 다시 시도한다(게이트웨이가 아직 안 떴을 때 등)
NOTIFY_LEASE = 60.0  # 보내는 중인 실행은 이 시간 동안 다른 스레드·프로세스가 건드리지 않는다(초)
NOTIFIED_STATUSES = ("done", "failed", "check-failed")  # stopped는 알리지 않는다(jobvault 서버 알림과 같은 기준)
FINGERPRINT_KEEP = 200  # 지문을 기억하는 세션 수 상한

_DIGEST_FILE = "digest-state.json"
_WATCH_FILE = "watch.json"  # 체이스 도구로 시작한 실행: 어느 세션에 알릴지
_NOTIFY_FILE = "run-notify.json"  # 상시 감시의 기억: 처음 훑었는지, 보고 있는 실행, 이미 알린 실행

_FILE_LOCK = threading.RLock()  # 같은 프로세스 안의 세션들이 지문·감시 파일을 동시에 고친다
_PLUGIN: dict[str, Any] = {"ctx": None}  # register가 넣는 ctx(감시 스레드가 inject_message에 쓴다)

# ---------------------------------------------------------------- 저장소(플러그인 데이터 폴더)


def _data_dir() -> Path:
    """`<hermes home>/plugin-data/jobvault/`. 테스트가 바꿔 끼운다. 못 구하면 예외."""
    from plugins.plugin_storage import plugin_data_dir

    return plugin_data_dir(PLUGIN_NAME)


# 데이터 폴더는 에이전트(프로필) 범위에 묶여 있다. `get_hermes_home()`은 ContextVar(`hermes_scope._STATE`)를 읽는데
# 직접 띄운 스레드는 호출 맥락을 물려받지 않아 루트 홈으로 떨어진다. 그래서 스레드는 `_data_dir()`를 부르지 않고,
# 범위가 잡힌 곳(훅·도구)에서 풀어 둔 절대경로(`base`)만 쓴다.
def _read_json(name: str, default: Any, base: Path | None = None) -> Any:
    try:
        path = (base if base is not None else _data_dir()) / name
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except Exception as exc:  # 깨진 파일, 폴더 없음 등: 기억을 잃을 뿐 턴을 막지 않는다
        logger.debug("jobvault: %s를 읽지 못했습니다: %s", name, exc)
        return default


def _write_json(name: str, value: Any, base: Path | None = None) -> bool:
    try:
        path = (base if base is not None else _data_dir()) / name
        tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
        return True
    except Exception as exc:
        logger.debug("jobvault: %s를 쓰지 못했습니다: %s", name, exc)
        return False


# ---------------------------------------------------------------- 도구


def _session_key() -> str:
    """지금 도구·훅이 도는 세션의 route key. 없으면 빈 글자(테스트가 바꿔 끼운다)."""
    try:
        from hermes_cli.plugin_session import session_key

        return session_key() or ""
    except Exception:
        return ""


def _error_result(exc: Exception) -> dict:
    result: dict[str, Any] = {"ok": False, "error": str(exc)}
    if isinstance(exc, _client.JobvaultError):
        result["status"] = exc.status
    return result


def _make_handler(name: str) -> Callable[..., str]:
    def handler(args: dict | None = None, **kwargs: Any) -> str:
        try:
            result = tools.HANDLERS[name](args or {}, _client.JobvaultClient())
        except (_client.JobvaultUnavailable, _client.JobvaultError) as exc:
            result = _error_result(exc)
        except Exception as exc:
            logger.warning("jobvault 도구 %s 실패: %s", name, exc, exc_info=True)
            result = {"ok": False, "error": f"{name} 실행 중 오류: {exc}"}
        if name == "jobvault_start_run" and isinstance(result, dict) and result.get("run_id"):
            try:
                _watch_add(str(result["run_id"]), str(result.get("task") or (args or {}).get("task") or ""), kwargs)
            except Exception as exc:
                logger.warning("jobvault 실행 감시 등록 실패: %s", exc)
        return json.dumps(result, ensure_ascii=False, default=str)

    handler.__name__ = f"{name}_handler"
    return handler


# ---------------------------------------------------------------- pre_llm_call 훅


def _load_fingerprints() -> dict:
    data = _read_json(_DIGEST_FILE, {})
    return data if isinstance(data, dict) else {}


def _save_fingerprint(session_id: str, fp: Any) -> None:
    with _FILE_LOCK:
        data = _load_fingerprints()
        data.pop(session_id, None)  # 맨 뒤로 보낸다(가장 최근)
        data[session_id] = {"fp": fp, "at": time.time()}
        while len(data) > FINGERPRINT_KEEP:
            data.pop(next(iter(data)))
        _write_json(_DIGEST_FILE, data)


def _pre_llm_call(session_id: str = "", **_: Any) -> dict | None:
    """세션 첫 턴(저장된 지문이 없을 때)엔 한 줄 현황, 이후엔 달라진 것만 주입한다. 실패하면 None."""
    try:
        if not session_id:
            return None
        _autostart_watcher()
        state = _client.JobvaultClient(timeout=HOOK_TIMEOUT).get("/api/state", timeout=HOOK_TIMEOUT)
        if not isinstance(state, dict):
            return None
        cur = digest.fingerprint(state)
        with _FILE_LOCK:
            prev = (_load_fingerprints().get(session_id) or {}).get("fp")
            if prev is None:
                text = digest.status_line(state)
            else:
                lines = digest.changes(prev, cur, state)
                text = digest.render_context(lines) if lines else ""
            if prev is None or text:
                _save_fingerprint(session_id, cur)
        return {"context": text} if text else None
    except Exception as exc:  # 서버 꺼짐, 시간 초과, 깨진 응답: 턴을 막지 않는다
        logger.debug("jobvault pre_llm_call 생략: %s", exc)
        return None


# ---------------------------------------------------------------- 실행 감시
#
# 상시 감시: 게이트웨이가 체이스 프로필을 올리면(register) 스레드 하나가 5분마다 `/api/state`의 runs를 본다.
# 누가 시작했든 실행이 끝나면(done·failed·check-failed. stopped는 제외) 체이스의 홈 채널로 알린다.
# `watch.json`은 체이스 도구(jobvault_start_run)로 시작한 실행의 "어느 세션에 알릴지"만 담는다. 감시 대상을 정하지 않는다.


def _watch_load(base: Path | None = None) -> list[dict]:
    data = _read_json(_WATCH_FILE, [], base)
    return [e for e in data if isinstance(e, dict) and e.get("run_id")] if isinstance(data, list) else []


def _watch_add(run_id: str, task: str, kwargs: dict) -> None:
    key = _session_key()
    sid = str(kwargs.get("session_id") or "")
    if not key and sid.startswith("ses_"):
        key = sid  # Desktop·TUI는 durable `ses_…` id가 곧 key다
    if not key:
        # Desktop·CLI 세션은 id가 `local-…`이고 key를 읽는 공개 방법이 없다(README 알려진 제약). 홈 채널 알림이 주 경로다
        logger.info("jobvault: 실행 %s를 시작한 세션의 key를 못 읽었습니다(session_id=%s…)", run_id, sid[:10])
    with _FILE_LOCK:
        entries = [e for e in _watch_load() if e["run_id"] != run_id]
        entries.append({"run_id": run_id, "task": task, "session_key": key, "session_id": sid, "started_at": time.time()})
        _write_json(_WATCH_FILE, entries)
    _autostart_watcher()


def _summarize_run(run: dict) -> str:
    status = digest.RUN_STATUS_LABEL.get(str(run.get("status")), str(run.get("status")))
    steps = [s for s in run.get("steps") or [] if isinstance(s, dict)]
    added = sum(int(s.get("added") or 0) for s in steps)
    updated = sum(int(s.get("updated") or 0) for s in steps)
    parts = [status]
    if added or updated:
        parts.append(f"추가 {added}, 갱신 {updated}")
    errors = [e for e in run.get("errors") or [] if isinstance(e, str)]
    if errors:
        parts.append(f"오류: {errors[0][:80]}")
    return ", ".join(parts)


def _epoch(value: Any) -> float | None:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def _notify_load(base: Path | None = None) -> dict:
    data = _read_json(_NOTIFY_FILE, {}, base)
    data = data if isinstance(data, dict) else {}
    running = data.get("running")
    notified = data.get("notified")
    pending = data.get("pending")  # 알리는 중이거나 거절돼 다시 시도할 실행: {id: {attempts, lease}}
    return {
        "seeded": data.get("seeded") is True,  # 깨진 파일은 처음으로 본다: 알림을 잃을 뿐 같은 알림을 되풀이하지 않는다
        "running": {str(k): v for k, v in running.items() if isinstance(v, dict)} if isinstance(running, dict) else {},
        "notified": [str(x) for x in notified] if isinstance(notified, list) else [],
        "pending": {str(k): v for k, v in pending.items() if isinstance(v, dict)} if isinstance(pending, dict) else {},
    }


def _watch_poll_once(now: float | None = None, base: Path | None = None, home: Path | None = None) -> int | None:
    """실행 목록을 한 번 훑고 새로 끝난 실행을 알린다. 지금 running인 실행 수를 돌려준다(서버가 꺼져 있으면 None).
    `base`는 스레드가 쓰는, 미리 풀어 둔 데이터 폴더(없으면 `_data_dir()`), `home`은 프로필 홈이다."""
    now = time.time() if now is None else now
    try:
        state = _client.JobvaultClient(timeout=10).get("/api/state")
    except (_client.JobvaultUnavailable, _client.JobvaultError):
        return None  # 서버가 꺼졌다: 기억은 그대로 두고 조용히 기다린다
    runs = state.get("runs") if isinstance(state, dict) else None
    if not isinstance(runs, dict):
        return None
    claimed: list[tuple[dict, dict]] = []
    with _FILE_LOCK:
        mem = _notify_load(base)
        entries = {e["run_id"]: e for e in _watch_load(base)}
        notified = mem["notified"]
        known = set(notified)
        pending = mem["pending"]
        attempts: dict[str, int] = {}
        running: dict[str, dict] = {}
        for run_id, run in runs.items():
            if not isinstance(run, dict):
                continue
            status = run.get("status")
            if status == "running":
                running[run_id] = mem["running"].get(run_id) or {"since": now}
                continue
            if run_id in known:
                continue
            if not mem["seeded"]:
                notified.append(run_id)  # 처음 켰을 때 이미 끝나 있던 실행은 알리지 않고 기억만 한다
                continue
            started = _epoch(run.get("startedAt"))
            # 보고 있던 실행이거나, 게이트웨이가 꺼진 사이 끝났어도 시작이 24시간 안이면 한 번 알린다
            seen = run_id in mem["running"] or run_id in pending  # 보고 있었거나 이미 알리던 실행
            if not seen and not (started is not None and now - started <= WATCH_CATCHUP):
                continue
            if status == "stopped":
                notified.append(run_id)
                pending.pop(run_id, None)
            elif status in NOTIFIED_STATUSES:
                lease = pending.get(run_id) or {}
                if float(lease.get("lease") or 0) > now:
                    continue  # 다른 스레드·프로세스가 보내는 중이다
                attempts[run_id] = int(lease.get("attempts") or 0) + 1
                pending[run_id] = {"attempts": attempts[run_id], "lease": now + NOTIFY_LEASE}
                claimed.append((entries.get(run_id) or {}, dict(run, id=run_id)))
        kept: dict[str, dict] = {}
        for run_id, entry in entries.items():
            age = now - float(entry.get("started_at") or 0)
            run = runs.get(run_id)
            if age > WATCH_MAX_AGE:
                logger.info("jobvault: 실행 %s가 6시간 넘게 안 끝나 세션 알림 대상에서 뺍니다", run_id)
            elif not isinstance(run, dict):
                if age <= WATCH_GRACE:  # /api/state는 fs.watch 캐시라 방금 만든 실행은 한동안 안 보인다
                    kept[run_id] = entry
                else:
                    logger.info("jobvault: 실행 %s가 %d초가 지나도 서버 상태에 없어 세션 알림 대상에서 뺍니다", run_id, WATCH_GRACE)
            elif run.get("status") == "running":
                kept[run_id] = entry
        pending = {k: v for k, v in pending.items() if k in runs and k not in set(notified)}
        saved = _write_json(
            _NOTIFY_FILE,
            {"seeded": True, "running": running, "notified": notified[-NOTIFIED_KEEP:], "pending": pending}, base,
        )
        if not saved:
            logger.warning("jobvault: 실행 알림 기록을 쓰지 못해 이번 알림을 건너뜁니다(같은 알림이 되풀이되지 않게)")
            return len(running)
        if set(kept) != set(entries):
            _write_json(_WATCH_FILE, list(kept.values()), base)
    results = [(run, _notify_run_done(entry, run, home)) for entry, run in claimed]
    if results:
        _settle(results, attempts, now, base)
    return len(running)


def _settle(results: list[tuple[dict, bool]], attempts: dict[str, int], now: float, base: Path | None) -> None:
    """보낸 결과를 기억에 적는다. 받아들여졌으면 알린 것으로, 거절됐으면 횟수를 채울 때까지 다음 훑기에 다시 시도한다.
    (게이트웨이가 아직 안 떴거나, 이 프로세스에 게이트웨이가 없을 때 알림이 영영 사라지지 않게)"""
    with _FILE_LOCK:
        mem = _notify_load(base)
        for run, delivered in results:
            run_id = str(run.get("id") or "")
            tries = attempts.get(run_id, 1)
            if delivered or tries >= NOTIFY_ATTEMPTS:
                if not delivered:
                    logger.warning("jobvault: 실행 %s 알림이 %d번 거절돼 그만둡니다. 다음 턴 훅에 맡깁니다", run_id, tries)
                mem["pending"].pop(run_id, None)
                mem["notified"].append(run_id)
            else:
                mem["pending"][run_id] = {"attempts": tries, "lease": 0}
        if not _write_json(
            _NOTIFY_FILE, {"seeded": True, "running": mem["running"], "notified": mem["notified"][-NOTIFIED_KEEP:], "pending": mem["pending"]}, base
        ):
            logger.warning("jobvault: 알림 결과를 기록하지 못했습니다. 같은 알림이 한 번 더 갈 수 있습니다")


# ---- 알림 대상

_DEFAULT_PLATFORM = "discord"


def _hermes_home() -> Path | None:
    """지금 범위(register·훅·도구)의 프로필 홈. 테스트가 바꿔 끼운다."""
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        return None


@contextlib.contextmanager
def _home_scope(home: Path | None) -> Iterator[None]:
    """스레드에는 에이전트 범위가 없으므로, 풀어 둔 프로필 홈을 잠깐 현재 홈으로 묶는다(없으면 그대로)."""
    token = None
    reset = None
    if home is not None:
        try:
            from hermes_constants import reset_hermes_home_override, set_hermes_home_override

            token, reset = set_hermes_home_override(home), reset_hermes_home_override
        except Exception:
            token = None
    try:
        yield
    finally:
        if token is not None and reset is not None:
            reset(token)


def _load_config(home: Path | None) -> dict:
    """프로필의 config.yaml. 못 읽으면 빈 설정."""
    try:
        with _home_scope(home):
            from hermes_cli.config import load_config_readonly

            cfg = load_config_readonly()
        return cfg if isinstance(cfg, dict) else {}
    except Exception as exc:
        logger.debug("jobvault: config를 읽지 못했습니다: %s", exc)
        return {}


def _profile_env(home: Path | None) -> dict[str, str]:
    """프로필의 `.env`(DISCORD_HOME_CHANNEL, DISCORD_ALLOWED_USERS 등). 게이트웨이 한 프로세스가 여러 프로필을 돌리므로
    os.environ이 아니라 그 프로필 홈에서 읽는다(`agent.secret_scope.build_profile_secret_scope`)."""
    if home is None:
        return {}
    try:
        from agent.secret_scope import build_profile_secret_scope

        return {str(k): str(v) for k, v in dict(build_profile_secret_scope(Path(home))).items()}
    except Exception as exc:
        logger.debug("jobvault: 프로필 .env를 읽지 못했습니다: %s", exc)
        return {}


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _plugin_settings(cfg: dict) -> dict:
    """`plugins.entries.jobvault`."""
    return _dict(_dict(_dict(cfg.get("plugins")).get("entries")).get(PLUGIN_NAME))


def _clean(value: Any) -> str:
    return "" if value is None or isinstance(value, (dict, list)) else str(value).strip()


def _flag(value: Any, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, str):
        return value.strip().lower() not in ("false", "0", "no", "off", "")
    return bool(value)


def _resolve_origin(cfg: dict, home: Path | None) -> tuple[dict | None, str]:
    """알림을 보낼 chat의 origin(SessionSource.to_dict() 모양). 못 구하면 (None, 이유).

    `plugins.entries.jobvault.notify_origin`(platform·chat_id·thread_id·user_id·chat_type)이 있으면 그것이 먼저고,
    빈 칸은 프로필의 홈 채널과 허용 사용자로 채운다. 홈 채널은 `<PLATFORM>_HOME_CHANNEL`(.env) → config.yaml
    `platforms.<platform>.home_channel` 순서(cron `_get_home_target_chat_id`와 같다), 사용자는 `<PLATFORM>_ALLOWED_USERS`의 첫 id다."""
    override = _dict(_plugin_settings(cfg).get("notify_origin"))
    platform = (_clean(override.get("platform")) or _DEFAULT_PLATFORM).lower()
    prefix = platform.upper()
    env = _profile_env(home)
    saved = _dict(_dict(_dict(cfg.get("platforms")).get(platform)).get("home_channel"))
    chat_id = _clean(override.get("chat_id"))
    if chat_id:
        thread_id = _clean(override.get("thread_id"))
    elif _clean(env.get(f"{prefix}_HOME_CHANNEL")):
        chat_id = _clean(env.get(f"{prefix}_HOME_CHANNEL"))
        thread_id = _clean(env.get(f"{prefix}_HOME_CHANNEL_THREAD_ID"))
    else:
        chat_id = _clean(saved.get("chat_id"))
        thread_id = _clean(saved.get("thread_id"))
    if not chat_id:
        return None, f"{prefix}_HOME_CHANNEL(또는 notify_origin.chat_id)이 없습니다"
    user_id = _clean(override.get("user_id"))
    if not user_id:
        for item in _clean(env.get(f"{prefix}_ALLOWED_USERS")).split(","):
            item = item.strip()
            # Discord는 이름으로 적은 항목을 어댑터가 숫자 id로 바꿔 쓴다. origin에는 숫자 id만 쓴다
            if item and item != "*" and (platform != "discord" or item.isdigit()):
                user_id = item
                break
    if not user_id:
        return None, f"{prefix}_ALLOWED_USERS(또는 notify_origin.user_id)에서 사용자 id를 못 구했습니다"
    origin: dict[str, Any] = {"platform": platform, "chat_id": chat_id, "user_id": user_id}
    if thread_id:
        origin["thread_id"] = thread_id
        if platform == "discord":  # Discord 스레드는 그 자체가 채널이다
            origin.update(parent_chat_id=chat_id, chat_id=thread_id, chat_type="thread")
    # chat_type: 설정 > 스레드 > group. Discord 홈 채널은 서버 채널(group)이다. DM이면 notify_origin.chat_type: dm.
    # 모르는 값을 추측해 시도하지 않는다(틀린 chat_type은 별도 세션 key가 된다: gateway/session.py build_session_key)
    chat_type = _clean(override.get("chat_type"))
    if chat_type:
        origin["chat_type"] = chat_type
    origin.setdefault("chat_type", "group")
    return origin, ""


def _same_chat(session_key: str, origin: dict | None) -> bool:
    """시작한 세션이 이미 알림 chat 안인지(session key의 `:` 칸에 chat id가 있는지)."""
    if not session_key or origin is None:
        return False
    return str(origin.get("chat_id")) in session_key.split(":")


def _notify_run_done(entry: dict, run: dict, home: Path | None = None) -> bool:
    """알린다. 다시 시도할 필요가 없으면 True(받아들여졌거나, 알릴 곳이 없거나), 보냈는데 모두 거절됐으면 False."""
    entry = entry or {}
    run_id = str(run.get("id") or entry.get("run_id") or "")
    ctx = _PLUGIN.get("ctx")
    if ctx is None or not hasattr(ctx, "inject_message"):
        return True
    task = entry.get("task") or run.get("task") or "실행"
    message = (
        f"[jobvault] 실행 {task} 끝남: {_summarize_run(run)}. "
        "jobvault_overview로 결과를 확인하고 은우에게 보고해."
    )
    cfg = _load_config(home)
    origin = None
    if _flag(_plugin_settings(cfg).get("run_notify"), True):
        origin, why = _resolve_origin(cfg, home)
        if origin is None:
            logger.warning("jobvault: 실행 %s 끝남. 홈 채널로 알리지 못합니다: %s", run_id, why)
    key = str(entry.get("session_key") or "")
    outcomes: list[bool] = []
    if origin is not None:
        outcomes.append(_inject_origin(ctx, message, origin, run_id))
    if key and not _same_chat(key, origin):
        outcomes.append(_inject_session(ctx, message, key, run_id))
    if not outcomes:
        logger.info("jobvault: 실행 %s 끝남. 알릴 곳이 없어 다음 턴 훅에 맡깁니다", run_id)
        return True
    return any(outcomes)


def _inject_origin(ctx: Any, message: str, origin: dict, run_id: str) -> bool:
    try:
        accepted = bool(ctx.inject_message(message, origin=origin))
    except Exception as exc:
        logger.warning("jobvault: 실행 끝남 알림을 홈 채널로 보내지 못했습니다: %s", exc)
        return False
    logger.info(
        "jobvault: 실행 끝남 알림 run_id=%s origin=%s/%s accepted=%s", run_id, origin["platform"], origin["chat_type"], accepted
    )
    if not accepted:
        logger.warning(
            "jobvault: 홈 채널 알림이 거절됐습니다. plugins.entries.jobvault.allow_gateway_injection: true, "
            "홈 채널에 사람 메시지가 한 번은 들어와 있을 것, 허용 사용자 id, chat_type(기본 group, DM이면 "
            "notify_origin.chat_type: dm)을 확인하세요. 알림은 다음 턴 훅에 맡깁니다"
        )
    return accepted


def _inject_session(ctx: Any, message: str, key: str, run_id: str) -> bool:
    try:
        accepted = bool(ctx.inject_message(message, session_key=key))
    except Exception as exc:
        logger.warning("jobvault: 실행 끝남 알림을 보내지 못했습니다: %s", exc)
        return False
    logger.info("jobvault: 실행 끝남 알림 run_id=%s session_key=%s… accepted=%s", run_id, key[:8], accepted)
    if not accepted:
        logger.warning(
            "jobvault: inject_message가 거절됐습니다(plugins.entries.jobvault.allow_gateway_injection: true 필요, "
            "또는 세션을 찾지 못함). 알림은 다음 턴 훅에 맡깁니다"
        )
    return accepted


# ---- 감시 스레드


def _watch_loop(stop: threading.Event, interval: float, base: Path | None, home: Path | None) -> None:
    while not stop.is_set():
        try:
            _watch_poll_once(base=base, home=home)
        except Exception as exc:
            logger.warning("jobvault 실행 감시 오류: %s", exc)
        stop.wait(interval)


def _live_watchers() -> list[threading.Thread]:
    """돌고 있고 멈추라는 신호를 안 받은 감시 스레드."""
    alive = []
    for thread in threading.enumerate():
        if thread.name != WATCH_THREAD_NAME or not thread.is_alive():
            continue
        stop = getattr(thread, "jobvault_stop", None)
        if stop is not None and stop.is_set():
            continue
        alive.append(thread)
    return alive


def _stop_watchers() -> None:
    """이전 로드(재로드)의 감시 스레드를 멈춘다. 모듈이 갈아 끼워져도 스레드 이름으로 찾는다."""
    for thread in threading.enumerate():
        if thread.name == WATCH_THREAD_NAME and thread.is_alive():
            stop = getattr(thread, "jobvault_stop", None)
            if stop is not None:
                stop.set()


def _autostart_watcher() -> None:
    """register·훅·도구가 부른다. 스레드가 죽었거나 register 때 데이터 폴더를 못 풀었으면 여기서 다시 띄운다."""
    if AUTOSTART_WATCHER:
        _ensure_watcher()


def _ensure_watcher(interval: float | None = None) -> bool:
    """감시 스레드가 없으면 하나 띄운다. 띄웠으면 True.
    호출자는 register·훅·도구처럼 에이전트 범위가 잡힌 곳이어야 한다. 여기서 데이터 폴더와 프로필 홈을 풀어 스레드에 넘긴다."""
    with _FILE_LOCK:
        if _live_watchers() or _PLUGIN.get("ctx") is None:
            return False
        try:
            base = _data_dir()
        except Exception as exc:
            logger.debug("jobvault: 데이터 폴더를 못 풀어 감시를 띄우지 않습니다: %s", exc)
            return False
        stop = threading.Event()
        thread = threading.Thread(
            target=_watch_loop, args=(stop, WATCH_INTERVAL if interval is None else interval, base, _hermes_home()),
            name=WATCH_THREAD_NAME, daemon=True,
        )
        thread.jobvault_stop = stop  # type: ignore[attr-defined]
        thread.start()
        return True


# ---------------------------------------------------------------- register


def _agent_profile() -> str:
    """도구·훅·스킬을 받을 에이전트(Hermes 프로필) 이름. 기본은 구직 담당 체이스."""
    return os.environ.get("JOBVAULT_AGENT_PROFILE", "").strip() or AGENT_PROFILE


def register(ctx) -> None:
    # 플러그인은 모든 에이전트에 켠다. Desktop 화면의 ctx.rest가 창의 활성 에이전트로 가므로,
    # 어느 에이전트가 활성이어도 백엔드(dashboard/plugin_api.py)가 응답해야 한다.
    # 백엔드는 게이트웨이가 register와 따로 붙인다. 여기서는 에이전트 쪽 기능만 등록하고,
    # 그건 체이스에게만 준다. 다른 에이전트는 공유 상태(_PLUGIN, 감시 스레드)를 건드리기 전에 끝낸다.
    profile = getattr(ctx, "profile_name", None)
    if profile is not None and profile != _agent_profile():
        logger.debug("jobvault: %s 프로필에는 도구·훅을 등록하지 않는다", profile)
        return
    loaded = _version.loaded()
    logger.info("jobvault plugin %s (%s) loaded", loaded["version"], loaded["commit"])
    _stop_watchers()
    _PLUGIN["ctx"] = ctx
    for name, schema in tools.SCHEMAS.items():
        ctx.register_tool(
            name=name,
            toolset=TOOLSET,
            schema=schema,
            handler=_make_handler(name),
            description=str(schema.get("description", "")),
            emoji="💼",
        )
    ctx.register_hook("pre_llm_call", _pre_llm_call)
    skill = Path(__file__).resolve().parent / "skills" / "jobvault" / "SKILL.md"
    register_skill = getattr(ctx, "register_skill", None)
    if register_skill is not None and skill.is_file():
        register_skill("jobvault", skill)
    # register는 프로필 범위(`_plugin_home_scope`) 안에서 불린다(hermes_cli/plugins_loader.py `_load_plugin`).
    # 데이터 폴더와 프로필 홈은 여기서 풀어 스레드에 넘긴다
    _autostart_watcher()
