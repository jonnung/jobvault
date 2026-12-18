"""테스트용 가짜 jobvault 서버.

`http.server.ThreadingHTTPServer`를 임의 포트에 띄워 실제 서버 없이 클라이언트와 도구를 시험한다.
- `x-jobvault: 1` 헤더가 없으면 403 (실제 서버와 같다)
- 요청을 `requests`에 `{method, path, headers, body}`로 남긴다
- `responses={(method, path): (status, body)}`로 특정 요청의 응답을 바꿔 오류를 시험한다
"""

from __future__ import annotations

import json
import threading
import urllib.parse
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TODAY = date(2026, 12, 10)


def day(offset: int) -> str:
    return (TODAY + timedelta(days=offset)).isoformat()


def _job(job_id: str, title: str, company: str, **overrides) -> dict:
    job = {
        "schemaVersion": 1,
        "createdAt": "2026-12-09T18:59:48+09:00",
        "updatedAt": "2026-12-09T19:08:59+09:00",
        "updatedBy": "user",
        "id": job_id,
        "title": title,
        "companyId": company,
        "sources": [
            {
                "skill": "source-wanted",
                "site": "원티드",
                "url": f"https://example.com/{job_id}",
                "postingId": job_id,
                "foundAt": "2026-12-09T18:59:48+09:00",
                "lastSeenAt": "2026-12-09T18:59:48+09:00",
                "open": True,
                "checkedAt": None,
                "fingerprint": None,
                "failures": 0,
            }
        ],
        "employmentType": "full-time",
        "experience": {"min": 3, "max": None, "any": False, "newGradOk": False},
        "location": {"text": "서울 강남구", "coords": None},
        "remote": "hybrid",
        "salaryText": None,
        "stack": ["Python", "PostgreSQL"],
        "summary": f"{title} 요약",
        "duties": ["서비스를 만든다"],
        "hiring": {"steps": ["서류 전형", "1차 면접"], "notes": []},
        "requirements": ["3년 이상"],
        "preferred": ["클라우드 경험"],
        "deadline": {"date": None, "rolling": False},
        "triage": "new",
        "skipReason": None,
        "note": "",
        "fit": None,
        "runId": None,
        "possibleDuplicateOf": [],
        "mergedInto": None,
        "viewedAt": None,
        "change": None,
    }
    job.update(overrides)
    return job


def _fit(score: int, reasons: list[str] | None = None, gaps: list[str] | None = None) -> dict:
    return {
        "score": score,
        "reasons": reasons or [f"{score}점 근거"],
        "gaps": gaps or [],
        "scoredAt": "2026-12-09T19:10:00+09:00",
    }


def _app(app_id: str, company: str, title: str, **overrides) -> dict:
    app = {
        "schemaVersion": 1,
        "createdAt": "2026-12-09T19:53:39+09:00",
        "updatedAt": "2026-12-09T19:53:39+09:00",
        "updatedBy": "user",
        "id": app_id,
        "jobId": None,
        "companyId": company,
        "title": title,
        "stage": "preparing",
        "stageNote": "",
        "appliedAt": None,
        "channel": None,
        "contact": None,
        "expectedSalary": None,
        "documents": [],
        "events": [],
        "next": None,
        "result": None,
        "retro": None,
        "prep": None,
    }
    app.update(overrides)
    return app


def _run(run_id: str, task: str, status: str, **overrides) -> dict:
    run = {
        "schemaVersion": 1,
        "createdAt": "2026-12-10T09:00:00+09:00",
        "updatedAt": "2026-12-10T09:08:00+09:00",
        "updatedBy": "agent:claude-code",
        "id": run_id,
        "mode": "button",
        "agent": "claude-code",
        "task": task,
        "skills": [],
        "status": status,
        "startedAt": "2026-12-10T09:00:00+09:00",
        "finishedAt": None,
        "steps": [],
        "errors": [],
    }
    run.update(overrides)
    return run


def sample_state() -> dict:
    """테스트 픽스처. TODAY(2026-12-10)를 기준으로 마감일을 잡는다."""
    companies = {
        "datarize": {
            "schemaVersion": 1,
            "createdAt": "2026-12-09T18:59:00+09:00",
            "updatedAt": "2026-12-09T20:40:00+09:00",
            "updatedBy": "agent:claude-code",
            "id": "datarize",
            "name": "데이터라이즈",
            "aliases": ["Datarize"],
            "homepage": "https://datarize.ai",
            "industry": ["B2B SaaS"],
            "size": {"employees": 80, "asOf": "2026-10-01"},
            "funding": "Series B",
            "founded": 2018,
            "address": {"text": "서울 강남구 도곡로 205", "coords": None},
            "summary": "고객 데이터 플랫폼",
            "verdicts": {
                "growth": {"value": "good", "why": "매출이 늘고 있다", "sourceUrls": ["https://example.com/news"]},
                "reputation": {"value": "ok", "why": "리뷰가 무난하다", "sourceUrls": ["https://example.com/review"]},
                "benefits": {"value": "unknown", "why": "", "sourceUrls": []},
            },
            "benefits": ["주 2회 재택"],
            "pros": ["기술 과제가 좋다"],
            "cons": ["성장이 빠르다"],
            "askInInterview": ["온콜은 어떻게 하나"],
            "commute": {"minutes": 45, "route": "2호선", "mode": "transit", "via": "naver", "from": "다산역", "basis": "평일 08:30", "measuredAt": "2026-12-09", "legs": [], "url": None},
            "sources": [{"title": "회사 소개", "url": "https://example.com/about", "accessedAt": "2026-12-09", "skill": "company-public"}],
            "researchedAt": "2026-12-09T20:40:00+09:00",
            "research": {"company-public": {"at": "2026-12-09T20:40:00+09:00", "status": "ok", "note": "직원 80명", "failures": 0}},
        },
        "beverworks": {
            "schemaVersion": 1,
            "createdAt": "2026-12-09T18:59:00+09:00",
            "updatedAt": "2026-12-09T19:00:00+09:00",
            "updatedBy": "user",
            "id": "beverworks",
            "name": "베버웍스",
            "aliases": [],
            "homepage": None,
            "industry": [],
            "size": {"employees": None, "asOf": None},
            "funding": None,
            "founded": None,
            "address": {"text": None, "coords": None},
            "summary": "",
            "verdicts": {
                "growth": {"value": "unknown", "why": "", "sourceUrls": []},
                "reputation": {"value": "unknown", "why": "", "sourceUrls": []},
                "benefits": {"value": "unknown", "why": "", "sourceUrls": []},
            },
            "benefits": [],
            "pros": [],
            "cons": [],
            "askInInterview": [],
            "commute": None,
            "sources": [],
            "researchedAt": None,
            "research": {},
        },
        "actionpower": {
            "schemaVersion": 1,
            "createdAt": "2026-12-09T18:59:00+09:00",
            "updatedAt": "2026-12-09T19:00:00+09:00",
            "updatedBy": "user",
            "id": "actionpower",
            "name": "액션파워",
            "aliases": [],
            "homepage": "https://actionpower.kr",
            "industry": ["AI"],
            "size": {"employees": 28, "asOf": "2026-10-01"},
            "funding": None,
            "founded": 2016,
            "address": {"text": None, "coords": None},
            "summary": "다글로를 만든다",
            "verdicts": {
                "growth": {"value": "ok", "why": "", "sourceUrls": ["https://example.com/ap"]},
                "reputation": {"value": "unknown", "why": "", "sourceUrls": []},
                "benefits": {"value": "unknown", "why": "", "sourceUrls": []},
            },
            "benefits": [],
            "pros": [],
            "cons": [],
            "askInInterview": [],
            "commute": None,
            "sources": [],
            "researchedAt": None,
            "research": {},
        },
    }

    jobs = {
        "J-0001": _job(
            "J-0001",
            "DevOps Engineer",
            "datarize",
            triage="new",
            fit=_fit(82, ["인프라 경험이 맞는다"], ["리더급이 아니다"]),
            deadline={"date": None, "rolling": True},
        ),
        "J-0002": _job(
            "J-0002",
            "백엔드 개발자",
            "beverworks",
            triage="new",
            fit=_fit(70),
            deadline={"date": day(20), "rolling": False},
        ),
        "J-0003": _job(
            "J-0003",
            "시니어 백엔드 개발자",
            "actionpower",
            triage="interested",
            fit=_fit(88, ["결제 시스템 경험"], []),
            deadline={"date": day(5), "rolling": False},
        ),
        "J-0004": _job(
            "J-0004",
            "인프라 엔지니어",
            "datarize",
            triage="later",
            fit=None,
            deadline={"date": day(40), "rolling": False},
        ),
        "J-0005": _job(
            "J-0005",
            "프론트엔드 개발자",
            "beverworks",
            triage="skipped",
            fit=_fit(40),
            deadline={"date": day(3), "rolling": False},
        ),
        "J-0006": _job(
            "J-0006",
            "Platform Engineer",
            "actionpower",
            triage="new",
            fit=_fit(60),
            deadline={"date": day(2), "rolling": False},
            sources=[
                {
                    "skill": "source-jumpit",
                    "site": "점핏",
                    "url": "https://example.com/J-0006",
                    "postingId": None,
                    "foundAt": "2026-12-09T18:59:48+09:00",
                    "lastSeenAt": "2026-12-09T18:59:48+09:00",
                    "open": False,
                    "checkedAt": None,
                    "fingerprint": None,
                    "failures": 2,
                }
            ],
        ),
        "J-0007": _job(
            "J-0007",
            "중복 DevOps 공고",
            "datarize",
            triage="new",
            fit=_fit(50),
            mergedInto="J-0001",
        ),
    }

    applications = {
        "A-0001": _app(
            "A-0001",
            "actionpower",
            "시니어 백엔드 개발자",
            jobId="J-0003",
            stage="applied",
            appliedAt=day(-6),
            channel="원티드 지원",
            documents=[{"kind": "resume", "label": "백엔드 이력서", "resumeId": None, "file": None, "submittedAt": day(-6)}],
            next={"what": "1차 면접", "due": day(3)},
        ),
        "A-0002": _app(
            "A-0002",
            "datarize",
            "DevOps Engineer",
            jobId="J-0001",
            stage="interview",
            appliedAt=day(-12),
            updatedAt="2026-12-09T21:00:00+09:00",
        ),
        "A-0003": _app(
            "A-0003",
            "beverworks",
            "백엔드 개발자",
            stage="closed",
            appliedAt=day(-30),
            updatedAt="2026-12-08T10:00:00+09:00",
            result={
                "outcome": "rejected",
                "at": day(-2),
                "stageReached": "interview",
                "reason": "",
                "offer": None,
            },
        ),
    }

    runs = {
        "RUN-20261210-090000": _run(
            "RUN-20261210-090000",
            "find-jobs",
            "done",
            finishedAt="2026-12-10T09:08:00+09:00",
            steps=[
                {"phase": "collect", "skill": "source-wanted", "status": "done", "added": 7, "updated": 2, "note": ""},
                {"phase": "judge", "skill": "find-jobs", "status": "done", "added": 0, "updated": 0, "note": ""},
            ],
        ),
        "RUN-20261210-100000": _run(
            "RUN-20261210-100000",
            "update-jobs",
            "running",
            startedAt="2026-12-10T10:00:00+09:00",
            updatedAt="2026-12-10T10:01:00+09:00",
        ),
        "RUN-20261209-180000": _run(
            "RUN-20261209-180000",
            "research-company",
            "failed",
            startedAt="2026-12-09T18:00:00+09:00",
            finishedAt="2026-12-09T18:02:00+09:00",
            errors=["브라우저를 찾지 못했습니다"],
        ),
    }

    return {
        "root": "/tmp/jobvault-data",
        "jobs": jobs,
        "companies": companies,
        "applications": applications,
        "runs": runs,
        "resumes": {},
        "singles": {
            "me": None,
            "preferences": {
                "roles": ["백엔드 개발"],
                "experienceRange": {"min": 13, "max": 18, "includeAny": True},
                "skills": [],
                "locations": ["서울"],
                "remote": "any",
                "employmentTypes": ["full-time"],
                "salaryMin": None,
                "avoid": [],
                "commute": {"from": "다산역", "fromCoords": None, "maxMinutes": 70, "mode": "transit"},
            },
            "settings": None,
            "sources": None,
            "marker": {"schemaVersion": 1},
        },
        "issues": [],
    }


class FakeJobvault:
    def __init__(self, state: dict | None = None, responses: dict | None = None):
        self.state = state if state is not None else sample_state()
        # (method, path) -> (status, body). 특정 요청의 응답을 바꿔 4xx/5xx를 시험한다
        self.responses = dict(responses or {})
        self.requests: list[dict] = []
        self.logs = {"RUN-20261210-090000": ["준비", "수집 7건", "고르기 끝"]}
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    def start(self) -> "FakeJobvault":
        self._thread.start()
        return self

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)

    def __enter__(self) -> "FakeJobvault":
        return self.start()

    def __exit__(self, *exc_info) -> None:
        self.stop()

    def requests_to(self, method: str, path: str) -> list[dict]:
        return [r for r in self.requests if r["method"] == method and r["path"] == path]

    # ------------------------------------------------------------ 서버

    def _handler(self):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):  # 조용히
                pass

            def _send(self, status: int, payload, content_type: str = "application/json; charset=utf-8") -> None:
                body = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", content_type)
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _handle(self, method: str) -> None:
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length) if length else b""
                parsed = urllib.parse.urlsplit(self.path)
                path = parsed.path
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    body = raw.decode("utf-8", "replace")
                outer.requests.append(
                    {
                        "method": method,
                        "path": path,
                        "query": parsed.query,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body,
                    }
                )

                if self.headers.get("x-jobvault") != "1":
                    self._send(403, {"ok": False, "message": "jobvault 화면에서 보낸 요청이 아닙니다"})
                    return

                if (method, path) in outer.responses:
                    status, payload = outer.responses[(method, path)]
                    self._send(status, payload)
                    return

                if method == "GET":
                    if path == "/api/health":
                        self._send(200, {"app": "jobvault", "version": "0.1.0", "root": "/tmp/jobvault-data", "boot": "1", "clients": 1, "pid": 1})
                    elif path == "/api/state":
                        self._send(200, outer.state)
                    elif path == "/api/todo":
                        self._send(200, {"ok": True, "task": urllib.parse.parse_qs(parsed.query).get("task", [None])[0]})
                    elif path == "/api/companies/datarize/icon":
                        self._send(200, b"\x89PNG\r\n\x1a\nfake", "image/png")
                    elif path.startswith("/api/runs/") and path.endswith("/log"):
                        run_id = path[len("/api/runs/") : -len("/log")]
                        lines = outer.logs.get(run_id)
                        if lines is None:
                            self._send(404, {"error": "실행 기록이 없습니다"})
                        else:
                            self._send(200, {"lines": lines})
                    else:
                        self._send(404, {"ok": False, "message": "없는 경로입니다"})
                elif method == "POST":
                    if path == "/api/runs":
                        self._send(200, {"ok": True, "id": "RUN-20261210-090001", "agent": (outer.state["singles"].get("settings") or {}).get("defaultAgent") or "claude-code"})
                    elif path == "/api/applications":
                        self._send(200, {"ok": True, "id": "A-0009", "action": "created"})
                    else:
                        self._send(200, {"ok": True})
                elif method == "PATCH":
                    self._send(200, {"ok": True})
                else:
                    self._send(405, {"ok": False, "message": "허용하지 않은 메서드입니다"})

            def do_GET(self):  # noqa: N802
                self._handle("GET")

            def do_POST(self):  # noqa: N802
                self._handle("POST")

            def do_PATCH(self):  # noqa: N802
                self._handle("PATCH")

        return Handler
