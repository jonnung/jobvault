# jobvault Hermes 플러그인 설계

jobvault를 Hermes Desktop과 체이스(Hermes `chase` 프로필, 구직 전담 에이전트) 안으로 가져오는 통합 플러그인이다. 플러그인은 **이미 실행 중인 jobvault 서버(`./jobvault`, 기본 `http://127.0.0.1:4777`)에 붙는 또 하나의 클라이언트**다. 데이터·조사 엔진·스킬은 jobvault에 그대로 있고, 플러그인은 jobvault를 다시 구현하지 않는다.

## 원칙

- **정본은 jobvault다.** 지원 기록·공고·회사 데이터는 jobvault `data/`에만 있다. 플러그인은 자기 사본을 정본처럼 쓰지 않는다(변화 감지용 지문은 예외).
- **`data/`를 직접 읽거나 쓰지 않는다.** 모든 읽기·쓰기는 jobvault HTTP API로 한다(jobvault AGENTS.md의 규칙과 같다).
- **조사 LLM 작업은 jobvault가 한다.** 「새 공고 찾기」「공고 업데이트」「회사 조사」 같은 실행은 jobvault의 `POST /api/runs`로 시작하고, jobvault가 자기 스킬로 Claude Code를 띄운다. 체이스는 시작·지켜보기·결과 해석을 맡는다.
- **경로·포트를 하드코딩하지 않는다.** 서버 주소는 환경변수 `JOBVAULT_URL`(기본 `http://127.0.0.1:4777`)로 바꾼다.
- **jobvault 본체(`src/`, `scripts/`, `.agents/`)는 건드리지 않는다.** 이 작업의 변경은 `hermes/` 아래와 문서뿐이다. 본체를 바꿔야 할 사정이 생기면 멈추고 보고한다.

## 패키지 구조

플러그인 id는 `jobvault`. Hermes "통합 패키지" 형태로 한 폴더에 둔다.

```
hermes/
├── DESIGN.md                 이 문서
├── README.md                 설치·켜기·개발 방법(사용자용)
└── jobvault/                 ← 플러그인 패키지 루트 (설치 대상)
    ├── plugin.yaml
    ├── __init__.py           register(ctx): 도구, pre_llm_call 훅, 실행 감시
    ├── client.py             jobvault HTTP 클라이언트(공용)
    ├── digest.py             상태 요약·변화 감지(순수 함수)
    ├── tools.py              도구 스키마와 핸들러
    ├── skills/jobvault/SKILL.md   체이스가 읽는 사용법
    ├── dashboard/
    │   ├── manifest.json     { "name": "jobvault", "api": "plugin_api.py" }
    │   └── plugin_api.py     FastAPI 라우터 → /api/plugins/jobvault/*
    ├── desktop/plugin.js     Desktop 화면
    └── tests/                pytest (가짜 jobvault 서버로)
```

## jobvault API 요약 (플러그인이 쓰는 것만)

- 모든 `/api/*`는 `Host`가 `127.0.0.1`·`localhost`여야 한다. 읽기가 아닌 요청과 일부 GET은 헤더 `x-jobvault: 1`이 있어야 한다. **클라이언트는 모든 요청에 `x-jobvault: 1`을 붙인다.**
- `GET /api/health` → `{app, version, root, boot, clients, pid}`
- `GET /api/state` → `{root, jobs:{id:job}, companies:{id:company}, applications:{id:app}, runs:{id:run}, resumes, singles:{me, preferences, settings, sources, marker}, issues}`
  - 스키마는 `src/shared/schema/*.ts`(zod)가 정본이다. `job.triage`: `new|interested|later|skipped`. `application.stage`: `preparing|applied|screening|assignment|interview|offer|closed`. `run.status`는 `misc.ts`의 `runStatus`.
- `GET /api/todo?task=find-jobs|update-jobs` → 조사 미리 보기
- `POST /api/runs` body `{task, agent?, ids?, skills?, target?, note?, skipLogin?}` → `{ok, ...}` 또는 409 `{ok:false, code, message}`. 정확한 body 스키마는 `src/server/api.ts`의 `researchRun`·`agentRun`.
- `POST /api/runs/:id/stop`, `GET /api/runs/:id/log` → `{lines}`
- `PATCH /api/jobs/:id`, `POST /api/jobs/:id/viewed`
- `POST /api/applications`, `PATCH /api/applications/:id`
- `GET /api/companies/:id/icon` (이미지)

필드 의미가 애매하면 `src/web/`의 해당 화면 코드가 그 값을 어떻게 쓰는지 보고 맞춘다.

## 1. Python 반쪽 (`__init__.py`, `client.py`, `digest.py`, `tools.py`)

### client.py
- `JobvaultClient(base_url=os.environ.get("JOBVAULT_URL", "http://127.0.0.1:4777"), timeout=10)`
- 표준 라이브러리(`urllib.request`)만 쓴다. 새 의존성 없이.
- 모든 요청에 `x-jobvault: 1`, JSON 몸체는 `content-type: application/json`.
- 서버가 꺼져 있으면 `JobvaultUnavailable` 예외(메시지: "jobvault 서버가 꺼져 있습니다. `jobvault`로 켜세요"). 4xx는 서버 메시지를 담은 `JobvaultError(status, body)`.

### 도구 (toolset `jobvault`)
도구 결과는 모두 JSON 문자열. 모델 토큰을 아끼도록 **요약 형태**로 돌려준다(원본 전체 덤프 금지). 서버가 꺼져 있으면 `{"ok": false, "error": "..."}`.

| 도구 | 하는 일 |
|---|---|
| `jobvault_overview` | 현재 상황 요약: 공고 수(triage별), 새 공고 수, 적합도 상위 N개(기본 10: id, 제목, 회사, 점수, 마감), 다가오는 마감(14일 안), 지원 단계별 수와 각 지원(회사·공고·단계·마지막 갱신), 진행 중 실행, 최근 끝난 실행 3개 |
| `jobvault_list_jobs` | 필터(`triage`, `min_score`, `company`, `query`, `open_only`, `limit`)로 공고 목록 요약 |
| `jobvault_get_job` | 공고 하나 상세(요건·우대·주요 업무·전형·적합도 근거와 걸리는 점·출처 URL) + 회사 요약(평판·성장성·출퇴근) + 연결된 지원 |
| `jobvault_get_company` | 회사 상세 요약 + 그 회사 공고 목록 |
| `jobvault_list_applications` | 지원 목록(단계, 다음 일정, 낸 이력서 판) |
| `jobvault_set_job_triage` | 공고 triage 변경(`interested|later|skipped|new`). `PATCH /api/jobs/:id` |
| `jobvault_upsert_application` | 지원 기록 추가 또는 단계·메모 변경. `POST/PATCH /api/applications` |
| `jobvault_start_run` | 조사 실행 시작(`find-jobs`, `update-jobs`, `research-company` 등). 시작한 실행 id와 이 세션의 session key를 플러그인 상태에 기록(아래 "실행 감시") |
| `jobvault_run_status` | 실행 하나의 상태와 로그 끝 30줄 |

쓰기 도구(`set_job_triage`, `upsert_application`, `start_run`)는 체이스 SOUL의 "밖으로 나가는 행동" 기준에 해당하지 않는 내부 기록이지만, 도구 description에 "은우가 요청했거나 대화에서 합의한 경우에만 쓴다"를 넣는다.

### 체이스가 상태를 아는 기제 (핵심)
세 겹으로 둔다.

1. **당겨 보기 — 도구.** 위 도구로 언제든 조회한다.
2. **턴마다 알림 — `pre_llm_call` 훅.** 매 턴 jobvault 상태의 지문(공고 id·triage·적합도, 지원 id·stage·updatedAt, 실행 id·status)을 계산해, **이 세션에서 마지막으로 알린 지문과 달라진 것만** 짧은 요약(최대 1,500자)으로 주입한다.
   - 세션의 첫 턴에는 변화 대신 한 줄 현황(`[jobvault] 공고 64(새 5) · 지원 12(면접 2) · 실행 중 0 · 7일 안 마감 3`)을 넣는다.
   - 변화 예: `새 공고 3건(최고 82점 ○○)`, `지원 ○○: applied → interview`, `실행 find-jobs 끝남(성공, 새 공고 7)`.
   - 서버가 꺼져 있으면 아무것도 주입하지 않는다(턴을 막지 않는다). 훅은 1초 안에 끝나야 한다. 상태 조회 타임아웃 1초, 실패 시 None.
   - 세션별 마지막 지문은 플러그인 데이터 폴더(`<hermes home>/plugin-data/jobvault/`)에 저장한다. 문서 "Store durable state" 절의 헬퍼를 쓴다.
3. **밀어 주기 — 실행 감시.** `jobvault_start_run`이 시작한 실행은 백그라운드 스레드가 30초 간격으로 `/api/state`의 `runs[id].status`를 본다. 끝나면(성공·실패·멈춤) 시작한 세션에 `ctx.inject_message("[jobvault] 실행 <task> 끝남: <요약>. jobvault_overview로 결과를 확인하고 은우에게 보고해.", session_key=<그 세션>)`으로 알린다.
   - session key는 도구 호출 맥락에서 얻는다(`gateway.session_context.get_session_env` 또는 핸들러 kwargs — Hermes 소스에서 실제 이름을 확인해 쓴다). 못 얻으면 감시는 하되 주입은 생략하고 2번(다음 턴 알림)에 맡긴다.
   - 감시 대상은 플러그인 데이터에 저장해 게이트웨이 재시작 뒤에도 이어 본다. 끝난 실행은 지운다. 6시간 넘게 안 끝나면 감시를 그만둔다.
   - `inject_message`는 `plugins.entries.jobvault.allow_gateway_injection: true`가 있어야 동작한다. 없으면 False가 돌아오므로 로그만 남긴다.

### 스킬 (`skills/jobvault/SKILL.md`)
`ctx.register_skill("jobvault", path)`로 등록. 내용:
- jobvault가 무엇이고 정본이라는 것, 도구 목록과 언제 쓰는지
- 조사는 `jobvault_start_run`으로 jobvault에 맡기고, 끝나면 결과를 해석해 보고한다
- 지원 기록은 jobvault에만 쓴다. 볼트 `2026년_재취업/기회/`에는 회사별 맥락·면접 준비 노트만 둔다
- 지어내지 않기, 리뷰 원문 옮기지 않기(jobvault AGENTS.md 규칙 재진술)
- **공고 카드 디렉티브**: 공고를 소개할 때 문단 하나로 `::jobvault-job{id="<job id>"}`을 쓰면 Desktop에서 카드로 그려진다. 여러 개면 한 줄에 하나씩. Discord 등 Desktop 밖에서는 평문으로 남으므로 카드 앞뒤에 회사·제목을 글로도 쓴다.

## 2. 백엔드 (`dashboard/plugin_api.py`)
`router = APIRouter()`. Desktop 반쪽이 `ctx.rest`로 부른다. **얇은 프록시**이며 허용 목록 밖 경로는 404.

| 플러그인 경로 | jobvault |
|---|---|
| `GET /health` | `GET /api/health` → `{ok:true, ...}`; 꺼져 있으면 `{ok:false, error}` (HTTP 200) |
| `GET /state` | `GET /api/state` |
| `GET /overview` | 도구 `jobvault_overview`와 같은 요약(공용 함수) |
| `GET /todo?task=` | `GET /api/todo` |
| `POST /runs` | `POST /api/runs` |
| `POST /runs/{id}/stop` | `POST /api/runs/:id/stop` |
| `GET /runs/{id}/log` | `GET /api/runs/:id/log` |
| `PATCH /jobs/{id}` | `PATCH /api/jobs/:id` |
| `POST /jobs/{id}/viewed` | `POST /api/jobs/:id/viewed` |
| `POST /applications` | `POST /api/applications` |
| `PATCH /applications/{id}` | `PATCH /api/applications/:id` |
| `GET /companies/{id}/icon` | `GET /api/companies/:id/icon` (바이트·content-type 그대로) |

- id 경로 인자는 `^[A-Za-z0-9][A-Za-z0-9._-]*$`만 허용.
- jobvault의 상태 코드와 JSON을 그대로 돌려준다. 꺼져 있으면 503 `{ok:false, error}`.
- 블로킹 HTTP는 `run_in_threadpool`로 감싼다.
- 같은 `client.py`를 import한다(패키지 상대 import가 dashboard 로더에서 되는지 확인. 안 되면 `sys.path`에 패키지 루트를 넣는 최소 처리).

## 3. Desktop 반쪽 (`desktop/plugin.js`)
디스크 플러그인 규칙: JSX 금지(`jsx`/`jsxs`), import는 `@hermes/plugin-sdk`·`react`·`react/jsx-runtime`만, 색은 `var(--ui-*)` 테마 변수만, 타이머·리스너는 `ctx.setInterval`/`ctx.addEventListener`. 기준 문서: `~/.hermes/hermes-agent/website/docs/developer-guide/desktop-plugin-sdk.md`, `skills/autonomous-ai-agents/hermes-agent/references/desktop-plugins.md`, SDK export 정본 `apps/desktop/src/sdk/index.ts`, 참고 구현 `apps/desktop/src/plugins/kanban/`.

jobvault 웹 화면을 옮기지 않는다. **Hermes에 맞게 다시 설계한다**: 앱 UI 키트(Button, Badge, Tabs, ScrollArea, EmptyState, StatusDot 등)와 앱 토큰으로, 앱의 다른 화면과 같은 밀도·톤.

### 기여 영역
- **페이지** `ROUTES_AREA` `/jobvault` + **레일 버튼** `SIDEBAR_NAV_AREA` (label `jobvault`, codicon `briefcase`). 페이지 안 탭 셋:
  1. **오늘** — 지원할 공고(관심 표시했는데 지원 기록이 없는 것), 다가오는 일(마감 14일 안, 지원 다음 일정), 새 공고(triage `new`, 적합도순 상위). jobvault `Today.tsx`의 기준을 참고하되 localStorage 기반 "오늘 고를 공고" 무작위 뽑기는 하지 않는다.
  2. **공고** — 목록(필터: triage, 최소 점수, 검색) + 고른 공고 상세 패널(적합도 점수·근거·걸리는 점, 마감, 요건, 회사 평판·성장성·출퇴근, 출처 링크는 `ctx.os.openExternal`류 SDK 동작으로 연다). 상세에서 triage 변경, 「지원 기록 만들기」.
  3. **지원** — 단계별 열(보드). 카드에서 단계 이동(드래그 대신 드롭다운/버튼으로 충분).
  - 머리에 서버 상태(StatusDot), 진행 중 실행 표시, 「새 공고 찾기」「공고 업데이트」 버튼(→ `POST /runs`), 「jobvault 웹 열기」 링크(설정·지도·온보딩 같은 나머지 화면용; 주소는 `/health`의 정보가 아니라 플러그인 설정값, 기본 `http://127.0.0.1:4777`).
- **트랜스크립트 디렉티브** `TRANSCRIPT_DIRECTIVE_AREA` 이름 `jobvault-job`: `attrs.id`로 공고 카드(제목, 회사+아이콘, 점수, 마감, triage 배지, 버튼: 「관심」「나중에」「건너뛰기」 → `PATCH /jobs/{id}`, 「자세히」 → `/jobvault` 페이지에서 그 공고 열기, 「지원 준비 요청」 → `host.composer.submit(sessionId, "<회사> <제목> 지원 준비해 줘 (jobvault job <id>)")`). id 형식이 아니거나 없는 공고면 아무것도 그리지 않는다.
- **⌘K 팔레트** `jobvault 열기`, `jobvault: 새 공고 찾기`.

### 데이터와 갱신
- `ctx.rest('/state')`를 React Query로. 페이지가 보일 때 15초 간격, 실행 중이면 5초 간격 재조회. 소켓은 쓰지 않는다(체이스 같은 보조 프로필에서는 501일 수 있다).
- `ctx.rest`는 **창의 활성 에이전트**(Bot Chat의 에이전트가 아니다)로 간다. 에이전트를 고르는 옵션이 없다. 그래서 패키지는 모든 에이전트에 설치·켜고, `register`가 체이스(`AGENT_PROFILE`)가 아니면 아무것도 등록하지 않고 끝난다. 백엔드는 게이트웨이가 `plugins.enabled`만 보고 붙이므로 어느 에이전트에서든 응답한다. 켜지 않은 에이전트가 활성이면 404 → 「이 에이전트에는 jobvault가 켜져 있지 않습니다」 안내.
- 서버 꺼짐(503/`ok:false`)은 "jobvault 서버가 꺼져 있습니다 — 터미널에서 `jobvault`" 안내.

## 설치와 켜기 (README에 쓴다)
1. 패키지 연결: 모든 에이전트의 `plugins/jobvault`(default는 `~/.hermes/plugins/jobvault`) → **jobvault 본 체크아웃**(`$HOME/Source/jobvault`, 워크트리가 아니다)의 `hermes/jobvault` 심링크. 심링크가 플러그인 탐색에서 동작하는지 확인하고, 안 되면 `hermes plugins install` 경로 설치 방법을 쓴다. 개발 중 시험 설치만 워크트리를 가리키고, 머지 뒤 본 체크아웃으로 바꾼다.
2. 모든 에이전트의 `plugins.enabled`에 `jobvault`. 체이스 `config.yaml`에만 `plugins.entries.jobvault.allow_gateway_injection: true`.
3. 게이트웨이 재시작(모든 프로필의 봇이 잠깐 끊긴다).
4. Desktop: Capabilities → Plugins → Rescan, jobvault 켜기.
- 개발 중에는 Desktop 반쪽만 `~/.hermes/desktop-plugins/jobvault/plugin.js`에 복사해 hot reload로 다듬는다. 통합 패키지를 설치하기 전에 그 폴더를 지운다(같은 id 충돌).

## 알려진 제약
- Desktop의 jobvault 페이지와 카드는 jobvault가 켜진 에이전트가 창의 활성 에이전트일 때 데이터를 받는다. 모든 에이전트에 켜 두므로 보통 늘 열린다. 새 에이전트는 따로 켜야 한다.
- 백엔드 라우트는 게이트웨이 시작 때 붙는다. Python 반쪽을 바꾸면 게이트웨이를 재시작해야 반영된다(게이트웨이는 모든 프로필 공용).

## 구현에서 달라진 점
- 회사 아이콘은 글자 아바타로 그린다. `ctx.rest`는 JSON 응답 전용이고 `<img src>`는 게이트웨이 인증을 싣지 못한다. 프록시의 `/companies/{id}/icon`은 남겨 둔다.
- 프록시는 잘못된 id에 400을 준다. 404는 화면이 "체이스가 아닌 에이전트"로 읽기 때문이다.
- 에이전트 전환 버튼은 없다. SDK에 공개된 전환 동작이 없어 안내문만 둔다.
- Desktop 화면이나 ⌘K에서 시작한 실행은 감시 대상이 아니다(시작한 대화가 없다). 끝난 사실은 다음 턴의 `pre_llm_call` 알림으로 체이스가 안다.
- 감시 스레드는 훅·도구 안에서 미리 풀어 둔 데이터 폴더 경로만 쓴다. 직접 띄운 스레드는 에이전트 범위(`hermes_scope`의 ContextVar)를 물려받지 않는다.

## 검증
- `uv run --with pytest --with fastapi --with httpx python -m pytest hermes/jobvault/tests` (Hermes 런타임 파이썬에는 pytest·fastapi가 없다. 테스트는 Hermes를 import하지 않게 짠다: `register(ctx)` 배선은 가짜 ctx로 시험)
- `hermes plugins validate hermes/jobvault` 통과
- Desktop 로드 오류: `~/.hermes/logs/gui.log`(`hermes logs gui`), 백엔드 라우트 오류: `~/.hermes/logs/errors.log`의 `Failed to load plugin jobvault API routes` — 가짜 jobvault 서버(`http.server`)로: 클라이언트 헤더, 꺼짐 처리, overview 요약, digest 변화 감지(새 공고·단계 변경·실행 끝), 첫 턴 한 줄 현황, 1,500자 상한, 프록시 허용 목록과 id 검사.
- `node --check hermes/jobvault/desktop/plugin.js` (문법), 금지 import 없음 grep, 하드코딩 색 없음 grep.
- jobvault 기존 검사: `pnpm test`, `pnpm typecheck` 통과(본체를 안 건드렸으니 그대로여야 한다).
- 실제 연결: 게이트웨이에 로드 → 체이스에서 도구 호출, Desktop 페이지·카드 확인(오케스트레이터가 한다).
