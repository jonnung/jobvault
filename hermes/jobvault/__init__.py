"""jobvault Hermes 플러그인 — Python 반쪽(도구, pre_llm_call 훅, 실행 감시).

정본은 jobvault 서버(`./jobvault`, 기본 http://127.0.0.1:4777)다. 이 플러그인은 그 서버에 붙는
또 하나의 클라이언트이고, `data/`를 직접 읽거나 쓰지 않는다. 설계는 hermes/DESIGN.md.

세 겹으로 체이스가 상태를 안다.
1. 도구: 언제든 조회·기록(tools.py)
2. pre_llm_call 훅: 세션마다 마지막으로 알린 지문과 달라진 것만 턴 앞에 붙인다
3. 실행 감시: jobvault_start_run이 시작한 실행이 끝나면 시작한 세션에 inject_message로 알린다
"""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

from . import client as _client
from . import digest, tools

logger = logging.getLogger(__name__)

PLUGIN_NAME = "jobvault"
TOOLSET = "jobvault"
AGENT_PROFILE = "chase"  # 도구·훅·스킬을 받는 에이전트. JOBVAULT_AGENT_PROFILE로 바꾼다

HOOK_TIMEOUT = 1.0  # pre_llm_call의 상태 조회 제한(초). 턴을 막지 않는다
WATCH_INTERVAL = 30.0  # 실행 감시 간격(초)
WATCH_MAX_AGE = 6 * 3600  # 이보다 오래 안 끝나면 감시를 그만둔다(초)
WATCH_THREAD_NAME = "jobvault-run-watch"
FINGERPRINT_KEEP = 200  # 지문을 기억하는 세션 수 상한

_DIGEST_FILE = "digest-state.json"
_WATCH_FILE = "watch.json"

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
        _ensure_watcher()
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


def _watch_load(base: Path | None = None) -> list[dict]:
    data = _read_json(_WATCH_FILE, [], base)
    return [e for e in data if isinstance(e, dict) and e.get("run_id")] if isinstance(data, list) else []


def _watch_add(run_id: str, task: str, kwargs: dict) -> None:
    key = _session_key()
    sid = str(kwargs.get("session_id") or "")
    if not key and sid.startswith("ses_"):
        key = sid  # Desktop·TUI는 durable `ses_…` id가 곧 key다
    with _FILE_LOCK:
        entries = [e for e in _watch_load() if e["run_id"] != run_id]
        entries.append({"run_id": run_id, "task": task, "session_key": key, "session_id": sid, "started_at": time.time()})
        _write_json(_WATCH_FILE, entries)
    _ensure_watcher()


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


def _watch_poll_once(now: float | None = None, base: Path | None = None) -> int:
    """감시 목록을 한 번 훑는다. 아직 보는 실행 수를 돌려준다(0이면 스레드가 끝난다).
    `base`는 스레드가 쓰는, 미리 풀어 둔 데이터 폴더다(없으면 `_data_dir()`)."""
    now = time.time() if now is None else now
    with _FILE_LOCK:
        entries = _watch_load(base)
    if not entries:
        return 0
    try:
        state = _client.JobvaultClient(timeout=10).get("/api/state")
        runs = state.get("runs") if isinstance(state, dict) else None
    except (_client.JobvaultUnavailable, _client.JobvaultError):
        runs = None  # 서버가 꺼졌다: 실행은 그대로 두고 6시간 상한만 본다
    keep: list[dict] = []
    done: list[tuple[dict, dict]] = []
    for entry in entries:
        if now - float(entry.get("started_at") or 0) > WATCH_MAX_AGE:
            logger.info("jobvault: 실행 %s가 6시간 넘게 안 끝나 감시를 그만둡니다", entry["run_id"])
            continue
        if runs is None:
            keep.append(entry)
            continue
        run = runs.get(entry["run_id"])
        if not isinstance(run, dict):
            logger.info("jobvault: 실행 %s가 서버 상태에 없어 감시를 그만둡니다", entry["run_id"])
            continue
        if run.get("status") == "running":
            keep.append(entry)
        else:
            done.append((entry, run))
    if len(keep) != len(entries):
        # 목록에서 지우는 것과 알릴 몫을 한꺼번에 가져간다. 스레드가 둘 겹쳐도(재로드 직후) 알림은 한 번만 나간다
        with _FILE_LOCK:
            current = {e["run_id"]: e for e in _watch_load(base)}
            dropped = {e["run_id"] for e in entries} - {e["run_id"] for e in keep}
            done = [(e, r) for e, r in done if e["run_id"] in current]
            _write_json(_WATCH_FILE, [e for rid, e in current.items() if rid not in dropped], base)
    for entry, run in done:
        _notify_run_done(entry, run)
    return len(keep)


def _notify_run_done(entry: dict, run: dict) -> None:
    key = entry.get("session_key") or ""
    if not key:
        logger.info("jobvault: 실행 %s 끝남. 세션 key가 없어 알림은 다음 턴 훅에 맡깁니다", entry["run_id"])
        return
    ctx = _PLUGIN.get("ctx")
    if ctx is None or not hasattr(ctx, "inject_message"):
        return
    task = entry.get("task") or run.get("task") or "실행"
    message = (
        f"[jobvault] 실행 {task} 끝남: {_summarize_run(run)}. "
        "jobvault_overview로 결과를 확인하고 은우에게 보고해."
    )
    try:
        accepted = ctx.inject_message(message, session_key=key)
    except Exception as exc:
        logger.warning("jobvault: 실행 끝남 알림을 보내지 못했습니다: %s", exc)
        return
    logger.info(
        "jobvault: 실행 끝남 알림 run_id=%s session_key=%s… accepted=%s", entry["run_id"], key[:8], bool(accepted)
    )
    if not accepted:
        logger.warning(
            "jobvault: inject_message가 거절됐습니다(plugins.entries.jobvault.allow_gateway_injection: true 필요, "
            "또는 세션을 찾지 못함). 알림은 다음 턴 훅에 맡깁니다"
        )


def _watch_loop(stop: threading.Event, interval: float, base: Path | None) -> None:
    while not stop.is_set():
        try:
            if _watch_poll_once(base=base) == 0:
                return
        except Exception as exc:
            logger.warning("jobvault 실행 감시 오류: %s", exc)
        stop.wait(interval)


def _live_watchers() -> list[threading.Thread]:
    return [t for t in threading.enumerate() if t.name == WATCH_THREAD_NAME and t.is_alive()]


def _stop_watchers() -> None:
    """이전 로드(재로드)의 감시 스레드를 멈춘다. 모듈이 갈아 끼워져도 스레드 이름으로 찾는다."""
    for thread in _live_watchers():
        stop = getattr(thread, "jobvault_stop", None)
        if stop is not None:
            stop.set()


def _ensure_watcher(interval: float | None = None) -> bool:
    """감시할 실행이 있고 스레드가 없으면 하나 띄운다. 띄웠으면 True.
    호출자는 훅·도구처럼 에이전트 범위가 잡힌 곳이어야 한다. 여기서 데이터 폴더를 풀어 스레드에 넘긴다."""
    with _FILE_LOCK:
        try:
            base = _data_dir()
        except Exception as exc:
            logger.debug("jobvault: 데이터 폴더를 못 풀어 감시를 띄우지 않습니다: %s", exc)
            return False
        if _live_watchers() or not _watch_load(base):
            return False
        stop = threading.Event()
        thread = threading.Thread(
            target=_watch_loop, args=(stop, WATCH_INTERVAL if interval is None else interval, base),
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
