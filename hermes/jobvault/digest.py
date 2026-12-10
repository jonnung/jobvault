"""jobvault 상태의 요약과 변화 감지. 전부 순수 함수이고 I/O가 없다.

체이스(에이전트)의 `pre_llm_call` 훅이 매 턴 이 모듈로 지문을 계산해,
세션에서 마지막으로 알린 지문과 달라진 것만 짧게 주입한다.
"""

from __future__ import annotations

from datetime import date
from typing import Any

TRIAGE_LABEL = {"new": "새", "interested": "관심", "later": "보류", "skipped": "제외"}
STAGE_LABEL = {
    "preparing": "준비 중",
    "applied": "지원함",
    "screening": "서류 심사",
    "assignment": "과제",
    "interview": "면접",
    "offer": "오퍼",
    "closed": "끝남",
}
RUN_STATUS_LABEL = {
    "running": "진행 중",
    "done": "성공",
    "failed": "실패",
    "check-failed": "검사 실패",
    "stopped": "멈춤",
}

DEADLINE_SOON_DAYS = 7


# ---------------------------------------------------------------- 상태 읽기


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _jobs(state: dict) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for job_id, job in _dict(state.get("jobs")).items():
        if isinstance(job, dict) and job.get("mergedInto") is None:
            out[job_id] = job
    return out


def _applications(state: dict) -> dict[str, dict]:
    return {k: v for k, v in _dict(state.get("applications")).items() if isinstance(v, dict)}


def _runs(state: dict) -> dict[str, dict]:
    return {k: v for k, v in _dict(state.get("runs")).items() if isinstance(v, dict)}


def job_open(job: dict) -> bool:
    return any(bool(s.get("open")) for s in _list(job.get("sources")) if isinstance(s, dict))


def job_score(job: dict) -> int | None:
    fit = _dict(job.get("fit"))
    score = fit.get("score")
    return score if isinstance(score, int) else None


def deadline_date(job: dict) -> date | None:
    value = _dict(job.get("deadline")).get("date")
    if not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def days_until(day: date, today: date) -> int:
    return (day - today).days


def _company_name(state: dict, company_id: str | None) -> str:
    if not company_id:
        return ""
    company = _dict(_dict(state.get("companies")).get(company_id))
    name = company.get("name")
    return name if isinstance(name, str) and name else company_id


def _job_label(state: dict, job: dict) -> str:
    company = _company_name(state, job.get("companyId"))
    title = job.get("title") if isinstance(job.get("title"), str) else ""
    if company and title:
        return f"{company} {title}"
    return company or title or (job.get("id") if isinstance(job.get("id"), str) else "")


def _app_label(state: dict, app: dict) -> str:
    company = _company_name(state, app.get("companyId"))
    title = app.get("title") if isinstance(app.get("title"), str) else ""
    if company and title:
        return f"{company} {title}"
    return company or title or (app.get("id") if isinstance(app.get("id"), str) else "")


def _today(today: date | None) -> date:
    return today if today is not None else date.today()


# ---------------------------------------------------------------- 지문


def fingerprint(state: dict) -> dict:
    """상태의 지문. JSON으로 직렬화할 수 있는 dict다.

    공고 id → (분류, 적합도 점수, 열림 여부), 지원 id → (단계, 갱신 시각),
    실행 id → 상태. 값이 바뀌면 지문이 바뀐다.
    """
    jobs: dict[str, dict] = {}
    for job_id, job in _dict(state.get("jobs")).items():
        if not isinstance(job, dict):
            continue
        jobs[job_id] = {
            "triage": job.get("triage"),
            "score": job_score(job),
            "open": job_open(job),
        }

    applications: dict[str, dict] = {}
    for app_id, app in _dict(state.get("applications")).items():
        if not isinstance(app, dict):
            continue
        applications[app_id] = {
            "stage": app.get("stage"),
            "updatedAt": app.get("updatedAt"),
        }

    runs: dict[str, Any] = {}
    for run_id, run in _dict(state.get("runs")).items():
        if isinstance(run, dict):
            runs[run_id] = run.get("status")

    return {"jobs": jobs, "applications": applications, "runs": runs}


# ---------------------------------------------------------------- 변화


def _run_task(run: dict) -> str:
    task = run.get("task")
    return task if isinstance(task, str) and task else "실행"


def _run_ended_line(run: dict, status: Any) -> str:
    task = _run_task(run)
    label = RUN_STATUS_LABEL.get(str(status), str(status))
    extra = ""
    added = sum(
        s.get("added", 0)
        for s in _list(run.get("steps"))
        if isinstance(s, dict) and isinstance(s.get("added"), int)
    )
    if added > 0 and task in ("find-jobs", "update-jobs"):
        extra = f", 새 공고 {added}"
    return f"실행 {task} 끝남({label}{extra})"


def changes(prev_fp: dict, cur_fp: dict, state: dict) -> list[str]:
    """이전 지문과 지금 지문의 차이를 사람이 읽는 한국어 한 줄씩 돌려준다.

    `prev_fp`가 비어 있으면(이 세션의 첫 지문) 아무 변화도 내지 않는다.
    """
    if not prev_fp:
        return []

    prev_jobs = _dict(_dict(prev_fp).get("jobs"))
    cur_jobs = _dict(_dict(cur_fp).get("jobs"))
    prev_apps = _dict(_dict(prev_fp).get("applications"))
    cur_apps = _dict(_dict(cur_fp).get("applications"))
    prev_runs = _dict(_dict(prev_fp).get("runs"))
    cur_runs = _dict(_dict(cur_fp).get("runs"))
    jobs = _dict(state.get("jobs"))
    apps = _dict(state.get("applications"))
    runs = _dict(state.get("runs"))

    lines: list[str] = []

    # 새 공고: 이전에 없던 id. 합쳐진 공고는 빼고 센다
    fresh = []
    for job_id in cur_jobs:
        if job_id in prev_jobs:
            continue
        job = _dict(jobs.get(job_id))
        if not job or job.get("mergedInto") is not None:
            continue
        fresh.append(job)
    if fresh:
        best = max(
            fresh,
            key=lambda j: (job_score(j) is not None, job_score(j) or 0, str(j.get("id", ""))),
        )
        score = job_score(best)
        name = _job_label(state, best)
        if score is None:
            lines.append(f"새 공고 {len(fresh)}건({name})")
        else:
            lines.append(f"새 공고 {len(fresh)}건(최고 {score}점 {name})")

    # 공고 마감: 열려 있다가 닫힌 공고
    for job_id, cur in cur_jobs.items():
        prev = _dict(prev_jobs.get(job_id))
        if not prev or prev.get("open") is not True or cur.get("open") is not False:
            continue
        job = _dict(jobs.get(job_id))
        if not job or job.get("mergedInto") is not None:
            continue
        lines.append(f"공고 마감: {_job_label(state, job)}")

    # 지원: 새 지원 기록, 단계 변경
    for app_id, cur in cur_apps.items():
        app = _dict(apps.get(app_id))
        if not app:
            continue
        label = _app_label(state, app)
        prev = _dict(prev_apps.get(app_id))
        if not prev:
            stage = STAGE_LABEL.get(str(cur.get("stage")), str(cur.get("stage") or ""))
            lines.append(f"새 지원: {label}({stage})")
            continue
        before, after = prev.get("stage"), cur.get("stage")
        if before != after:
            was = STAGE_LABEL.get(str(before), str(before or ""))
            now = STAGE_LABEL.get(str(after), str(after or ""))
            lines.append(f"지원 {label}: {was} → {now}")

    # 실행: 두 턴 사이에 시작한 실행, 끝난 실행
    for run_id, status in cur_runs.items():
        run = _dict(runs.get(run_id))
        before = prev_runs.get(run_id)
        if before is None:
            # 이전 지문에 없던 실행: 아직 돌고 있으면 시작, 이미 끝났으면 끝남
            if status == "running":
                lines.append(f"실행 {_run_task(run)} 시작")
            else:
                lines.append(_run_ended_line(run, status))
        elif before == "running" and status != "running":
            lines.append(_run_ended_line(run, status))

    return lines


# ---------------------------------------------------------------- 한 줄 현황


def status_line(state: dict, today: date | None = None) -> str:
    """`[jobvault] 공고 64(새 5) · 지원 12(면접 2) · 실행 중 0 · 7일 안 마감 3`."""
    today = _today(today)
    jobs = _jobs(state)
    apps = _applications(state)
    runs = _runs(state)

    new = sum(1 for j in jobs.values() if j.get("triage") == "new")
    interview = sum(1 for a in apps.values() if a.get("stage") == "interview")
    running = sum(1 for r in runs.values() if r.get("status") == "running")

    due_soon = 0
    for job in jobs.values():
        if job.get("triage") == "skipped" or not job_open(job):
            continue
        day = deadline_date(job)
        if day is None:
            continue
        days = days_until(day, today)
        if 0 <= days <= DEADLINE_SOON_DAYS:
            due_soon += 1

    return (
        f"[jobvault] 공고 {len(jobs)}(새 {new}) · 지원 {len(apps)}(면접 {interview})"
        f" · 실행 중 {running} · {DEADLINE_SOON_DAYS}일 안 마감 {due_soon}"
    )


# ---------------------------------------------------------------- 주입 문맥


def render_context(lines: list[str], limit: int = 1500) -> str:
    """변화 줄들을 `[jobvault 변화]` 머리를 붙여 하나의 글자로 만든다.

    상한(limit)을 넘으면 뒤를 자르고 `… 외 N건 (jobvault_overview로 확인)`을 붙인다.
    줄이 없으면 빈 글자다.
    """
    items = [str(line).strip() for line in _list(lines) if str(line).strip()]
    if not items:
        return ""
    if limit <= 0:
        return ""

    header = "[jobvault 변화]"
    full = "\n".join([header] + [f"- {line}" for line in items])
    if len(full) <= limit:
        return full

    for keep in range(len(items) - 1, -1, -1):
        omitted = len(items) - keep
        suffix = f"… 외 {omitted}건 (jobvault_overview로 확인)"
        parts = [header] + [f"- {line}" for line in items[:keep]] + [suffix]
        candidate = "\n".join(parts)
        if len(candidate) <= limit:
            return candidate

    # 머리와 안내만으로도 상한을 넘을 만큼 작은 값이면 잘라서라도 상한을 지킨다
    suffix = f"… 외 {len(items)}건 (jobvault_overview로 확인)"
    return "\n".join([header, suffix])[:limit]
