"""jobvault 도구의 스키마와 핸들러.

`SCHEMAS`는 Hermes에 등록할 도구 9개의 스키마이고, `HANDLERS`는 이름 → 핸들러다.
핸들러는 `(args: dict, client: JobvaultClient) -> dict`이고 결과는 JSON 직렬화할 수 있다.
서버가 꺼져 있거나 오류면 예외를 잡아 `{"ok": False, "error": "..."}`를 돌려준다.

도구 결과는 요약이다. 원본 state를 통째로 덤프하지 않는다.
"""

from __future__ import annotations

import urllib.parse
from datetime import date, datetime
from typing import Any, Callable

from .client import JobvaultClient, JobvaultError, JobvaultUnavailable
from .digest import deadline_date, days_until, job_open, job_score

TRIAGES = ("new", "interested", "later", "skipped")
STAGES = ("preparing", "applied", "screening", "assignment", "interview", "offer", "closed")
RUN_TASKS = (
    "find-jobs",
    "update-jobs",
    "rescore-jobs",
    "research-company",
    "import-resume",
    "commute",
    "update-application",
    "prep-application",
)
DUE_SOON_DAYS = 14


# ---------------------------------------------------------------- 작은 도우미


def _dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list:
    return value if isinstance(value, list) else []


def _text(value: Any, limit: int | None = None) -> str:
    text = value if isinstance(value, str) else ""
    if limit is not None and len(text) > limit:
        return text[: limit - 1].rstrip() + "…"
    return text


def _state(client: JobvaultClient) -> dict:
    return _dict(client.get("/api/state"))


def _live_jobs(state: dict) -> list[dict]:
    return [
        job
        for job in _dict(state.get("jobs")).values()
        if isinstance(job, dict) and job.get("mergedInto") is None
    ]


def _company_name(state: dict, company_id: Any) -> str:
    company = _dict(_dict(state.get("companies")).get(company_id)) if company_id else {}
    return _text(company.get("name")) or (str(company_id) if company_id else "")


def _deadline(job: dict) -> tuple[str | None, bool]:
    deadline = _dict(job.get("deadline"))
    value = deadline.get("date")
    return (value if isinstance(value, str) else None, bool(deadline.get("rolling")))


def _at(value: Any) -> datetime | None:
    """ISO 시각. 'Z'와 '+09:00'이 섞여 있어도 읽는다."""
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _basis_at(singles: dict) -> datetime | None:
    """이력 기준 시각. me, career, preferences 의 updatedAt 중 가장 늦은 것. 없으면 None."""
    latest: datetime | None = None
    for name in ("me", "career", "preferences"):
        at = _at(_dict(singles.get(name)).get("updatedAt"))
        if at is not None and (latest is None or at > latest):
            latest = at
    return latest


def _fit_is_stale(job: dict, basis: datetime | None) -> bool:
    """적합도가 지금 이력(basis)보다 먼저 매겨졌으면 True. 적합도가 없으면 낡은 것이 아니다."""
    if basis is None:
        return False
    scored = _at(_dict(job.get("fit")).get("scoredAt"))
    return scored is not None and scored < basis


def _experience_text(experience: dict) -> str:
    if not experience:
        return ""
    if experience.get("any"):
        return "경력 무관"
    low, high = experience.get("min"), experience.get("max")
    if low == 0 and high == 0:
        return "신입"
    if isinstance(low, int) and isinstance(high, int):
        return f"{low}~{high}년"
    if isinstance(low, int):
        return f"{low}년 이상"
    if isinstance(high, int):
        return f"{high}년 이하"
    return "신입 가능" if experience.get("newGradOk") else ""


def _job_brief(state: dict, job: dict) -> dict:
    deadline, rolling = _deadline(job)
    return {
        "id": job.get("id"),
        "title": job.get("title"),
        "companyId": job.get("companyId"),
        "company": _company_name(state, job.get("companyId")),
        "triage": job.get("triage"),
        "score": job_score(job),
        "deadline": deadline,
        "rolling": rolling,
        "open": job_open(job),
    }


def _app_brief(state: dict, app: dict, *, with_resume: bool = False) -> dict:
    documents = [d for d in _list(app.get("documents")) if isinstance(d, dict)]
    resume = next((d for d in documents if d.get("kind") == "resume"), None)
    brief = {
        "id": app.get("id"),
        "jobId": app.get("jobId"),
        "companyId": app.get("companyId"),
        "company": _company_name(state, app.get("companyId")),
        "title": app.get("title"),
        "stage": app.get("stage"),
        "stageNote": app.get("stageNote") or None,
        "appliedAt": app.get("appliedAt"),
        "next": _dict(app.get("next")) or None,
        "updatedAt": app.get("updatedAt"),
    }
    if with_resume:
        brief["resume"] = (resume.get("label") or None) if resume else None
    return brief


def _score_key(job: dict) -> tuple[int, str]:
    score = job_score(job)
    return (-(score if score is not None else -1), str(job.get("id", "")))


def _run_brief(run: dict) -> dict:
    steps = [s for s in _list(run.get("steps")) if isinstance(s, dict)]
    return {
        "id": run.get("id"),
        "task": run.get("task"),
        "status": run.get("status"),
        "startedAt": run.get("startedAt"),
        "finishedAt": run.get("finishedAt"),
        "added": sum(s.get("added", 0) for s in steps if isinstance(s.get("added"), int)),
    }


# ---------------------------------------------------------------- overview


def overview(state: dict, today: date | None = None, top: int = 10) -> dict:
    """현재 상황 요약. `jobvault_overview` 도구와 백엔드 `/overview`가 함께 쓴다."""
    today = today if today is not None else date.today()
    state = _dict(state)
    jobs = _live_jobs(state)
    apps = [a for a in _dict(state.get("applications")).values() if isinstance(a, dict)]
    runs = [r for r in _dict(state.get("runs")).values() if isinstance(r, dict)]

    triage_counts = {name: 0 for name in TRIAGES}
    for job in jobs:
        name = job.get("triage")
        if name in triage_counts:
            triage_counts[name] += 1

    try:
        top = max(0, min(int(top), 50))
    except (TypeError, ValueError):
        top = 10

    ranked = [j for j in jobs if job_score(j) is not None and j.get("triage") != "skipped"]
    ranked.sort(key=_score_key)

    due: list[dict] = []
    for job in jobs:
        if job.get("triage") == "skipped" or not job_open(job):
            continue
        day = deadline_date(job)
        if day is None:
            continue
        days = days_until(day, today)
        if 0 <= days <= DUE_SOON_DAYS:
            entry = _job_brief(state, job)
            entry["days"] = days
            due.append(entry)
    due.sort(key=lambda j: (j.get("deadline") or "9999", str(j.get("id", ""))))

    by_stage = {name: 0 for name in STAGES}
    for app in apps:
        name = app.get("stage")
        if name in by_stage:
            by_stage[name] += 1

    recent_runs = [r for r in runs if r.get("status") != "running"]
    recent_runs.sort(key=lambda r: str(r.get("finishedAt") or r.get("updatedAt") or ""), reverse=True)
    basis = _basis_at(_dict(state.get("singles")))
    stale_fits = sum(1 for job in jobs if job_open(job) and _fit_is_stale(job, basis))

    return {
        "ok": True,
        "jobs": {
            "total": len(jobs),
            "open": sum(1 for j in jobs if job_open(j)),
            "triage": triage_counts,
        },
        "stale_fits": stale_fits,
        "top": [_job_brief(state, job) for job in ranked[:top]],
        "due": due,
        "applications": {
            "total": len(apps),
            "byStage": by_stage,
            "items": [_app_brief(state, app) for app in _sorted_apps(apps)],
        },
        "runs": {
            "running": [_run_brief(r) for r in runs if r.get("status") == "running"],
            "recent": [_run_brief(r) for r in recent_runs[:3]],
        },
    }


def _sorted_apps(apps: list[dict]) -> list[dict]:
    return sorted(apps, key=lambda a: str(a.get("updatedAt") or ""), reverse=True)


# ---------------------------------------------------------------- 핸들러


def _need(args: dict, key: str, what: str) -> Any:
    value = args.get(key)
    if value is None or (isinstance(value, str) and not value.strip()):
        raise ValueError(f"{what}({key})이(가) 필요합니다")
    return value


def _overview_handler(args: dict, client: JobvaultClient) -> dict:
    return overview(_state(client), top=args.get("top", 10))


def _list_jobs(args: dict, client: JobvaultClient) -> dict:
    state = _state(client)
    triage = args.get("triage")
    min_score = args.get("min_score")
    company = _text(args.get("company")).strip().casefold()
    query = _text(args.get("query")).strip().casefold()
    open_only = args.get("open_only", True)
    try:
        limit = max(0, min(int(args.get("limit", 20)), 100))
    except (TypeError, ValueError):
        limit = 20

    jobs = _live_jobs(state)
    if triage in TRIAGES:
        jobs = [j for j in jobs if j.get("triage") == triage]
    if isinstance(min_score, (int, float)):
        jobs = [j for j in jobs if job_score(j) is not None and job_score(j) >= min_score]
    if open_only:
        jobs = [j for j in jobs if job_open(j)]
    if company:
        jobs = [
            j
            for j in jobs
            if company in str(j.get("companyId", "")).casefold()
            or company in _company_name(state, j.get("companyId")).casefold()
        ]
    if query:
        def matches(job: dict) -> bool:
            haystack = " ".join(
                [
                    _text(job.get("title")),
                    _text(job.get("summary")),
                    _company_name(state, job.get("companyId")),
                    " ".join(x for x in _list(job.get("stack")) if isinstance(x, str)),
                ]
            ).casefold()
            return query in haystack

        jobs = [j for j in jobs if matches(j)]

    jobs.sort(key=_score_key)
    picked = jobs[:limit]
    return {
        "ok": True,
        "total": len(jobs),
        "count": len(picked),
        "jobs": [_job_brief(state, job) for job in picked],
    }


def _get_job(args: dict, client: JobvaultClient) -> dict:
    job_id = str(_need(args, "id", "공고 id"))
    state = _state(client)
    job = _dict(_dict(state.get("jobs")).get(job_id))
    if not job:
        return {"ok": False, "error": f"공고 {job_id}를 찾지 못했습니다"}

    deadline, rolling = _deadline(job)
    fit = _dict(job.get("fit"))
    company = _dict(_dict(state.get("companies")).get(job.get("companyId")))
    verdicts = _dict(company.get("verdicts"))
    commute = _dict(company.get("commute"))

    app = next(
        (
            a
            for a in _dict(state.get("applications")).values()
            if isinstance(a, dict) and a.get("jobId") == job_id
        ),
        None,
    )

    return {
        "ok": True,
        "job": {
            "id": job.get("id"),
            "title": job.get("title"),
            "companyId": job.get("companyId"),
            "company": _text(company.get("name")) or str(job.get("companyId")),
            "triage": job.get("triage"),
            "score": job_score(job),
            "fit": (
                {
                    "score": fit.get("score"),
                    "reasons": _list(fit.get("reasons")),
                    "gaps": _list(fit.get("gaps")),
                    "scoredAt": fit.get("scoredAt"),
                }
                if fit
                else None
            ),
            "deadline": deadline,
            "rolling": rolling,
            "employmentType": job.get("employmentType"),
            "experience": _experience_text(_dict(job.get("experience"))),
            "remote": job.get("remote"),
            "location": _text(_dict(job.get("location")).get("text")),
            "salary": _text(job.get("salaryText")) or None,
            "stack": _list(job.get("stack")),
            "summary": _text(job.get("summary")),
            "duties": _list(job.get("duties")) if job.get("duties") is not None else None,
            "hiring": _dict(job.get("hiring")) or None,
            "requirements": _list(job.get("requirements")),
            "preferred": _list(job.get("preferred")),
            "note": _text(job.get("note")),
            "open": job_open(job),
            "sources": [
                {"site": _text(s.get("site")), "url": _text(s.get("url")), "open": bool(s.get("open"))}
                for s in _list(job.get("sources"))
                if isinstance(s, dict)
            ],
        },
        "company": (
            {
                "id": company.get("id"),
                "name": company.get("name"),
                "summary": _text(company.get("summary")),
                "verdicts": {
                    kind: {
                        "value": _dict(verdicts.get(kind)).get("value"),
                        "why": _text(_dict(verdicts.get(kind)).get("why"), 300),
                    }
                    for kind in ("growth", "reputation", "benefits")
                },
                "commute": {"minutes": commute.get("minutes"), "route": _text(commute.get("route"))} if commute else None,
                "address": _text(_dict(company.get("address")).get("text")) or None,
            }
            if company
            else None
        ),
        "application": _app_brief(state, app) if app else None,
    }


def _get_company(args: dict, client: JobvaultClient) -> dict:
    state = _state(client)
    companies = [c for c in _dict(state.get("companies")).values() if isinstance(c, dict)]
    company = None
    company_id = _text(args.get("id")).strip()
    name = _text(args.get("name")).strip().casefold()
    if company_id:
        company = next((c for c in companies if c.get("id") == company_id), None)
    if company is None and name:
        company = next(
            (
                c
                for c in companies
                if _text(c.get("name")).casefold() == name
                or name in [_text(a).casefold() for a in _list(c.get("aliases"))]
            ),
            None,
        )
        if company is None:
            company = next((c for c in companies if name in _text(c.get("name")).casefold()), None)
    if company is None:
        return {"ok": False, "error": "회사를 찾지 못했습니다. id나 이름을 확인해 주세요"}

    verdicts = _dict(company.get("verdicts"))
    commute = _dict(company.get("commute"))
    jobs = [j for j in _live_jobs(state) if j.get("companyId") == company.get("id")]

    return {
        "ok": True,
        "company": {
            "id": company.get("id"),
            "name": company.get("name"),
            "homepage": company.get("homepage"),
            "industry": _list(company.get("industry")),
            "size": _dict(company.get("size")),
            "funding": _text(company.get("funding")) or None,
            "founded": company.get("founded"),
            "address": _text(_dict(company.get("address")).get("text")) or None,
            "summary": _text(company.get("summary")),
            "verdicts": {
                kind: {
                    "value": _dict(verdicts.get(kind)).get("value"),
                    "why": _text(_dict(verdicts.get(kind)).get("why"), 400),
                }
                for kind in ("growth", "reputation", "benefits")
            },
            "benefits": _list(company.get("benefits")),
            "pros": _list(company.get("pros")),
            "cons": _list(company.get("cons")),
            "askInInterview": _list(company.get("askInInterview")),
            "commute": (
                {
                    "minutes": commute.get("minutes"),
                    "route": _text(commute.get("route")),
                    "measuredAt": commute.get("measuredAt"),
                }
                if commute
                else None
            ),
            "researchedAt": company.get("researchedAt"),
            "sources": [
                {"title": _text(s.get("title")), "url": _text(s.get("url"))}
                for s in _list(company.get("sources"))[:5]
                if isinstance(s, dict)
            ],
        },
        "jobs": [_job_brief(state, job) for job in sorted(jobs, key=lambda j: str(j.get("id", "")))],
    }


def _list_applications(args: dict, client: JobvaultClient) -> dict:
    state = _state(client)
    apps = [a for a in _dict(state.get("applications")).values() if isinstance(a, dict)]
    stage = args.get("stage")
    if stage in STAGES:
        apps = [a for a in apps if a.get("stage") == stage]
    try:
        limit = max(0, min(int(args.get("limit", 50)), 100))
    except (TypeError, ValueError):
        limit = 50
    apps = _sorted_apps(apps)[:limit]
    return {
        "ok": True,
        "count": len(apps),
        "applications": [_app_brief(state, app, with_resume=True) for app in apps],
    }


def _set_job_triage(args: dict, client: JobvaultClient) -> dict:
    job_id = str(_need(args, "id", "공고 id"))
    triage = _text(args.get("triage")).strip()
    if triage not in TRIAGES:
        raise ValueError(f"triage는 {'/'.join(TRIAGES)} 중 하나여야 합니다")
    client.patch(f"/api/jobs/{urllib.parse.quote(job_id, safe='')}", {"triage": triage})
    return {"ok": True, "job_id": job_id, "triage": triage}


def _upsert_application(args: dict, client: JobvaultClient) -> dict:
    patch: dict[str, Any] = {}
    for key in ("stage", "stageNote", "appliedAt", "channel", "contact", "expectedSalary", "next", "retro", "result"):
        if key in args and args[key] is not None:
            patch[key] = args[key]
    stage = patch.get("stage")
    if stage is not None and stage not in STAGES:
        raise ValueError(f"stage는 {'/'.join(STAGES)} 중 하나여야 합니다")

    app_id = _text(args.get("id")).strip()
    if app_id:
        if not patch:
            return {"ok": False, "error": "바꿀 필드가 없습니다. id와 함께 stage·stageNote·appliedAt·next 등을 주세요"}
        client.patch(f"/api/applications/{urllib.parse.quote(app_id, safe='')}", patch)
        return {"ok": True, "application_id": app_id, "action": "updated", **patch}

    job_id = _text(args.get("jobId")).strip()
    company_id = _text(args.get("companyId")).strip()
    company_name = _text(args.get("companyName")).strip()
    title = _text(args.get("title")).strip()
    if job_id and (not company_id or not title):
        job = _dict(_dict(_state(client).get("jobs")).get(job_id))
        if not job:
            return {"ok": False, "error": f"공고 {job_id}를 찾지 못했습니다"}
        company_id = company_id or _text(job.get("companyId"))
        title = title or _text(job.get("title"))
    if not job_id and company_name and not company_id:
        # 공고 없는 지원(추천, 제안): 같은 이름의 회사가 이미 있으면 그 회사를 쓴다
        wanted = company_name.casefold()
        companies = [c for c in _dict(_state(client).get("companies")).values() if isinstance(c, dict)]
        found = next((c for c in companies if _text(c.get("name")).strip().casefold() == wanted), None)
        if found is None:
            return {
                "ok": False,
                "error": f"jobvault에 '{company_name}' 회사가 없습니다. 새 회사로 만들려면 companyId(영문 소문자·숫자·하이픈, 예: haneul-works)를 함께 주세요",
            }
        company_id = _text(found.get("id"))
    if not company_id or not title:
        raise ValueError("지원 기록에는 companyId와 title이 필요합니다(또는 jobId)")

    body: dict[str, Any] = {"companyId": company_id, "title": title, **patch}
    if job_id:
        body["jobId"] = job_id
    elif company_name:
        body["companyName"] = company_name  # 회사가 없으면 서버가 이 이름으로 만든다
    result = _dict(client.post("/api/applications", body))
    return {
        "ok": True,
        "application_id": result.get("id"),
        "action": result.get("action", "created"),
    }


def _start_run(args: dict, client: JobvaultClient) -> dict:
    task = _text(args.get("task")).strip()
    if task not in RUN_TASKS:
        raise ValueError(f"task는 {'/'.join(RUN_TASKS)} 중 하나여야 합니다")
    settings = _dict(_dict(_state(client).get("singles")).get("settings"))
    agent = _text(settings.get("defaultAgent")).strip() or "claude-code"

    body: dict[str, Any] = {"task": task, "agent": agent}
    if task in ("find-jobs", "update-jobs", "rescore-jobs"):
        ids = args.get("ids")
        if isinstance(ids, list) and ids:
            body["ids"] = [str(x) for x in ids]
    else:
        skills = args.get("skills")
        if isinstance(skills, list) and skills:
            body["skills"] = [str(x) for x in skills]
        target = args.get("target")
        if isinstance(target, str) and target.strip():
            body["target"] = target.strip()
        note = args.get("note")
        if isinstance(note, str) and note.strip():
            body["note"] = note
    skip_login = args.get("skipLogin")
    if isinstance(skip_login, list) and skip_login:
        body["skipLogin"] = [str(x) for x in skip_login]

    result = _dict(client.post("/api/runs", body))
    run_id = result.get("id")
    return {"ok": True, "run_id": run_id, "task": task, "agent": agent}


def _run_status(args: dict, client: JobvaultClient) -> dict:
    run_id = str(_need(args, "run_id", "실행 id"))
    state = _state(client)
    run = _dict(_dict(state.get("runs")).get(run_id))
    if not run:
        return {"ok": False, "error": f"실행 {run_id}를 찾지 못했습니다"}

    lines: list[str] = []
    try:
        log = _dict(client.get(f"/api/runs/{urllib.parse.quote(run_id, safe='')}/log"))
        lines = [x for x in _list(log.get("lines")) if isinstance(x, str)]
    except JobvaultError as err:
        if err.status != 404:
            raise

    return {
        "ok": True,
        "run": {
            **_run_brief(run),
            "mode": run.get("mode"),
            "agent": run.get("agent"),
            "steps": [
                {
                    "phase": s.get("phase"),
                    "skill": s.get("skill"),
                    "status": s.get("status"),
                    "added": s.get("added"),
                    "updated": s.get("updated"),
                    "note": _text(s.get("note")),
                }
                for s in _list(run.get("steps"))
                if isinstance(s, dict)
            ],
            "errors": _list(run.get("errors")),
        },
        "log": lines[-30:],
    }


# ---------------------------------------------------------------- 감싸기


def _guard(fn: Callable[[dict, JobvaultClient], dict]) -> Callable[[dict, JobvaultClient], dict]:
    def wrapped(args: dict, client: JobvaultClient) -> dict:
        try:
            return fn(_dict(args), client)
        except JobvaultUnavailable as exc:
            return {"ok": False, "error": str(exc)}
        except JobvaultError as exc:
            return {"ok": False, "error": str(exc), "status": exc.status}
        except (ValueError, TypeError) as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:  # noqa: BLE001 - 도구는 한 턴을 막지 않는다
            return {"ok": False, "error": f"도구를 실행하지 못했습니다: {exc}"}

    wrapped.__name__ = getattr(fn, "__name__", "handler")
    wrapped.__doc__ = fn.__doc__
    return wrapped


HANDLERS: dict[str, Callable[[dict, JobvaultClient], dict]] = {
    "jobvault_overview": _guard(_overview_handler),
    "jobvault_list_jobs": _guard(_list_jobs),
    "jobvault_get_job": _guard(_get_job),
    "jobvault_get_company": _guard(_get_company),
    "jobvault_list_applications": _guard(_list_applications),
    "jobvault_set_job_triage": _guard(_set_job_triage),
    "jobvault_upsert_application": _guard(_upsert_application),
    "jobvault_start_run": _guard(_start_run),
    "jobvault_run_status": _guard(_run_status),
}


# ---------------------------------------------------------------- 스키마

WRITE_NOTE = "은우가 요청했거나 대화에서 합의한 경우에만 쓴다."


def _schema(name: str, description: str, properties: dict, required: list[str] | None = None) -> dict:
    return {
        "name": name,
        "description": description,
        "parameters": {
            "type": "object",
            "properties": properties,
            "required": required or [],
            "additionalProperties": False,
        },
    }


SCHEMAS: dict[str, dict] = {
    "jobvault_overview": _schema(
        "jobvault_overview",
        "jobvault 현황을 요약해 본다. 공고 수(분류별), 적합도 상위 공고, 14일 안 마감, "
        "지원 단계별 수와 목록, 진행 중·최근 실행 3개. 대화를 시작하거나 "
        "「요즘 어때」처럼 지원 현황을 물을 때 먼저 쓴다.",
        {
            "top": {
                "type": "integer",
                "minimum": 1,
                "maximum": 50,
                "default": 10,
                "description": "적합도 상위 몇 개까지 볼지(기본 10)",
            }
        },
    ),
    "jobvault_list_jobs": _schema(
        "jobvault_list_jobs",
        "공고 목록을 조건으로 걸러 요약해 본다. 분류(triage), 최소 적합도, 회사, "
        "검색어로 찾고 적합도 높은 순으로 돌려준다. 상세는 jobvault_get_job을 쓴다. "
        "Desktop에서는 공고를 소개할 때 회사·제목을 글로 쓴 뒤 다음 줄에 문단 하나로 ::jobvault-job{id=\"<공고 id>\"} 을 쓰면 공고 카드로 그려진다(공고마다 한 줄).",
        {
            "triage": {
                "type": "string",
                "enum": list(TRIAGES),
                "description": "new(분류 전) / interested(관심) / later(보류) / skipped(제외)",
            },
            "min_score": {
                "type": "integer",
                "minimum": 0,
                "maximum": 100,
                "description": "이 적합도 점수 이상만",
            },
            "company": {"type": "string", "description": "회사 이름이나 회사 id의 일부"},
            "query": {"type": "string", "description": "제목·요약·기술·회사 이름에서 찾을 말"},
            "open_only": {
                "type": "boolean",
                "default": True,
                "description": "열린 공고만 볼지(기본 true)",
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 100,
                "default": 20,
                "description": "최대 몇 건(기본 20)",
            },
        },
    ),
    "jobvault_get_job": _schema(
        "jobvault_get_job",
        "공고 하나의 상세를 본다. 요건·우대·주요 업무·전형·적합도 근거와 걸리는 점·출처, "
        "회사 요약(평판·성장성·출퇴근), 연결된 지원 기록. 공고를 소개하거나 지원을 판단할 때 쓴다. "
        "Desktop에서는 공고를 소개할 때 회사·제목을 글로 쓴 뒤 다음 줄에 문단 하나로 ::jobvault-job{id=\"<공고 id>\"} 을 쓰면 공고 카드로 그려진다(공고마다 한 줄).",
        {"id": {"type": "string", "description": "공고 id(예: J-0001)"}},
        ["id"],
    ),
    "jobvault_get_company": _schema(
        "jobvault_get_company",
        "회사 하나의 조사 결과를 본다. 성장성·평판·복지 판단과 근거, 복지, 장단점, 출퇴근, "
        "그 회사의 공고 목록. 회사를 소개하거나 지원을 판단할 때 쓴다.",
        {
            "id": {"type": "string", "description": "회사 id(예: datarize)"},
            "name": {"type": "string", "description": "회사 이름(id를 모를 때)"},
        },
    ),
    "jobvault_list_applications": _schema(
        "jobvault_list_applications",
        "지원 목록을 본다. 단계, 다음 일정, 지원일, 낸 이력서, 최근 갱신 순.",
        {
            "stage": {
                "type": "string",
                "enum": list(STAGES),
                "description": "이 단계만(생략하면 전부)",
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 100,
                "default": 50,
                "description": "최대 몇 건(기본 50)",
            },
        },
    ),
    "jobvault_set_job_triage": _schema(
        "jobvault_set_job_triage",
        "공고 분류(triage)를 바꾼다. " + WRITE_NOTE,
        {
            "id": {"type": "string", "description": "공고 id(예: J-0001)"},
            "triage": {
                "type": "string",
                "enum": list(TRIAGES),
                "description": "바꿀 분류",
            },
        },
        ["id", "triage"],
    ),
    "jobvault_upsert_application": _schema(
        "jobvault_upsert_application",
        "지원 기록을 새로 만들거나(id 없이) 단계·메모·다음 일정·회고·결과를 바꾼다(id로). "
        "공고 없이 들어간 지원(추천, 리크루터 제안)은 jobId 없이 companyName과 title로 만든다. "
        + WRITE_NOTE,
        {
            "id": {"type": "string", "description": "바꿀 지원 id(예: A-0001). 없으면 새로 만든다"},
            "jobId": {"type": "string", "description": "지원할 공고 id(새로 만들 때)"},
            "companyId": {"type": "string", "description": "회사 id(새로 만들 때, jobId가 있으면 생략 가능). jobvault에 없는 회사면 companyName과 함께 영문 소문자·숫자·하이픈으로 새로 정한다"},
            "companyName": {"type": "string", "description": "회사 이름(공고 없는 지원을 만들 때). 같은 이름의 회사가 있으면 그 회사를 쓰고, 없으면 companyId와 함께 주어 새로 만든다"},
            "title": {"type": "string", "description": "공고 제목(새로 만들 때, jobId가 있으면 생략 가능)"},
            "stage": {"type": "string", "enum": list(STAGES), "description": "지원 단계"},
            "stageNote": {"type": "string", "description": "단계에 덧붙일 말(2차 면접 등)"},
            "appliedAt": {"type": "string", "description": "지원한 날(YYYY-MM-DD)"},
            "channel": {"type": "string", "description": "지원 경로(원티드 등)"},
            "contact": {"type": "string", "description": "담당자 연락처"},
            "expectedSalary": {"type": "string", "description": "기대 연봉"},
            "next": {
                "type": "object",
                "description": "다음 일정",
                "properties": {
                    "what": {"type": "string", "description": "할 일(1차 면접 등)"},
                    "due": {"type": "string", "description": "기한(YYYY-MM-DD)"},
                },
                "required": ["what"],
                "additionalProperties": False,
            },
            "retro": {
                "type": "object",
                "description": "회고(은우와 대화로 정리한 것). 주면 통째로 바뀐다",
                "properties": {
                    "worked": {"type": "array", "items": {"type": "string"}, "description": "잘된 점"},
                    "improve": {"type": "array", "items": {"type": "string"}, "description": "아쉬운 점"},
                    "lessons": {"type": "array", "items": {"type": "string"}, "description": "다음에 가져갈 것"},
                },
                "required": ["worked", "improve", "lessons"],
                "additionalProperties": False,
            },
            "result": {
                "type": "object",
                "description": "결과(끝난 지원). 오퍼 수락이 아니면 stage를 closed로 함께 바꾼다",
                "properties": {
                    "outcome": {"type": "string", "enum": ["rejected", "withdrawn", "offer-accepted", "offer-declined", "no-response"], "description": "결과"},
                    "at": {"type": "string", "description": "결과가 난 날(YYYY-MM-DD)"},
                    "stageReached": {"type": "string", "enum": list(STAGES), "description": "어디까지 갔나"},
                    "reason": {"type": "string", "description": "이유(아는 만큼)"},
                    "offer": {"type": ["string", "null"], "description": "오퍼 내용(없으면 null)"},
                },
                "required": ["outcome", "at", "stageReached", "reason", "offer"],
                "additionalProperties": False,
            },
        },
    ),
    "jobvault_start_run": _schema(
        "jobvault_start_run",
        "jobvault 조사 실행을 시작한다. 새 공고 찾기, 공고 업데이트, 적합도 다시 매기기(rescore-jobs), "
        "회사 조사, 이력서 읽기, 출퇴근 재기, 지원 소식 반영, 지원 준비 메모. 조사는 jobvault가 자기 스킬로 하고, "
        "끝나면 결과를 해석해 보고한다. " + WRITE_NOTE,
        {
            "task": {
                "type": "string",
                "enum": list(RUN_TASKS),
                "description": "무엇을 할지",
            },
            "ids": {
                "type": "array",
                "items": {"type": "string"},
                "description": "find-jobs·update-jobs·rescore-jobs에서 다룰 공고 id(생략하면 jobvault가 고른다)",
            },
            "skills": {
                "type": "array",
                "items": {"type": "string"},
                "description": "쓸 조사 스킬 이름(회사 조사 등)",
            },
            "target": {"type": "string", "description": "대상(회사 id, 지원 id 등)"},
            "note": {"type": "string", "description": "에이전트에게 남길 지시"},
            "skipLogin": {
                "type": "array",
                "items": {"type": "string"},
                "description": "로그인이 필요해 건너뛸 스킬",
            },
        },
        ["task"],
    ),
    "jobvault_run_status": _schema(
        "jobvault_run_status",
        "실행 하나의 상태와 로그 끝 30줄을 본다. 시작한 실행이 끝났는지 확인할 때 쓴다.",
        {"run_id": {"type": "string", "description": "실행 id(예: RUN-20261210-090000)"}},
        ["run_id"],
    ),
}
