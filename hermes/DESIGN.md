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
    ├── version.py            로드된 판·디스크 판(표준 라이브러리만)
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
| `jobvault_start_run` | 조사 실행 시작(`find-jobs`, `update-jobs`, `research-company` 등). 시작한 실행 id와 이 세션의 session key를 플러그인 상태에 기록해 끝났을 때 이 세션에도 알리게 한다(아래 "실행 감시") |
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
3. **밀어 주기 — 실행 감시.** 누가 시작했든(jobvault 웹 버튼, 서버 예약기, Desktop 화면, 체이스 도구) 조사 실행이 끝나면 체이스의 Discord 홈 채널로 알린다.
   - 체이스 프로필이 로드될 때(`register`) 감시 스레드 하나가 뜬다. 5분마다 `/api/state`의 `runs`를 보고, 끝난 실행(`done`·`failed`·`check-failed`)을 홈 채널에 `ctx.inject_message("[jobvault] 실행 <task> 끝남: <요약>. jobvault_overview로 결과를 확인하고 은우에게 보고해.", origin=<홈 채널>)`로 알린다. 누가 시작했는지는 알 수 없으니 문구에 쓰지 않는다. `stopped`는 알리지 않는다(jobvault 서버의 macOS 알림과 같은 기준). 서버가 꺼져 있으면 조용히 기다린다.
   - **중복·폭주 방지.** 알린 실행 id와 보고 있는 실행을 플러그인 데이터(`run-notify.json`)에 저장한다. 처음 켜졌을 때(파일이 없을 때) 이미 끝나 있던 실행은 알리지 않고 기억만 한다. 그 뒤 게이트웨이가 꺼져 있는 사이 끝난 실행은 시작이 24시간 안이고 아직 안 알렸으면 한 번 알린다. 알림은 **보내기 전에** 60초 임대(`pending`)를 기억에 쓴다. 쓰기에 실패하면 이번 알림을 건너뛰고, 임대가 살아 있는 실행은 다른 스레드·프로세스가 건드리지 않는다. 받아들여지면 알린 것으로 적는다. 거절되면(게이트웨이가 아직 안 떴거나 이 프로세스에 게이트웨이가 없을 때) 다음 훑기에 다시 시도하고, 3번(`NOTIFY_ATTEMPTS`) 거절되면 그만둔다. 그만둔 알림은 다음 턴 `pre_llm_call` 훅이 「실행 끝남」으로 알려 준다.
   - **알림 대상(origin).** `{platform: discord, chat_id: <홈 채널>, user_id: <허용 사용자>, chat_type}`. 홈 채널과 사용자는 체이스 프로필의 `.env`(`DISCORD_HOME_CHANNEL`, 없으면 `config.yaml`의 `platforms.discord.home_channel`, 그리고 `DISCORD_ALLOWED_USERS`의 첫 숫자 id)에서 읽는다. 게이트웨이는 여러 프로필을 한 프로세스로 돌리므로 `os.environ`이 아니라 플러그인이 로드된 프로필 홈에서 `agent.secret_scope.build_profile_secret_scope`로 읽는다. `chat_type`은 `notify_origin.chat_type`이 있으면 그것, 없으면 스레드 홈이면 `thread`, 아니면 `group`이다(Discord 홈 채널은 서버 채널). 틀린 chat_type은 별도 세션 key가 되므로 추측해 번갈아 시도하지 않는다. 홈 채널이 DM이면 `notify_origin.chat_type: dm`으로 바꾼다. 홈 채널·사용자를 못 구하면 알리지 않고 경고만 남긴다.
   - **체이스가 도구로 시작한 실행**은 시작한 세션도 알린다. `jobvault_start_run`이 실행 id와 session key를 `watch.json`에 적어 두고, 끝나면 홈 채널과 별개로 `session_key=`로 한 번 더 알린다(그 세션이 이미 홈 채널이면 건너뛴다). `watch.json`은 "어느 세션에 알릴지"만 담고 감시 대상을 정하지 않는다. 시작 직후 `/api/state`(fs.watch 캐시)에 아직 안 보이는 실행은 2분(`WATCH_GRACE`) 기다린다. 그 뒤에도 안 보이면 세션 알림 항목만 지운다(홈 채널 알림은 그 실행이 나중에 상태에 나타나 끝나면 그대로 간다). 6시간이 지난 항목도 지운다.
   - 설정(체이스 `config.yaml`의 `plugins.entries.jobvault`): `allow_gateway_injection: true`(필수), `run_notify`(기본 true, false면 홈 채널 알림만 끈다), `notify_origin`(`platform`·`chat_id`·`thread_id`·`user_id`·`chat_type`: 주면 자동 탐지 대신 쓰고, 빈 칸만 홈 채널·허용 사용자로 채운다).
   - `inject_message`가 `origin`으로 보내려면 그 chat에 사람 메시지가 한 번은 들어와 있어야 하고, `user_id`가 게이트웨이 허용 목록을 통과해야 한다(Hermes `plugins.md` "Injecting Messages", `gateway/run_plugin_injection.py`).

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
| `GET /health` | `GET /api/health` → `{ok:true, ..., plugin}`; 꺼져 있으면 `{ok:false, error, plugin}` (HTTP 200) |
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

- `/health`의 `plugin`: `{version, commit, loadedAt, disk:{version, commit}, stale}`. `version.py`가 처음 import될 때 `plugin.yaml`의 `version`과 패키지 폴더(심링크를 푼 경로)를 마지막으로 바꾼 커밋(`git log -1 --format=%h -- .`, 플러그인 폴더의 마지막 커밋이라 jobvault 본체 커밋만 받아서는 바뀌지 않는다)을 잡아 "로드된 판"으로 고정하고, `disk`는 요청마다 다시 읽는다(git이 없거나 실패하면 null). `stale`은 version이나 commit이 다를 때 true이고 한쪽이 null이면 그 칸은 비교하지 않는다. 백엔드는 게이트웨이 웹 서버 프로세스가 `plugin_api.py`를 따로 불러온 것이라 이 값은 "백엔드가 로드한 판"이다. `register`(체이스 프로필, 로그 `jobvault plugin <ver> (<commit>) loaded`)와 같은 게이트웨이 재시작 주기로 바뀌므로 대표값으로 쓴다. `plugins.isolation: host`로 `register`가 자식 프로세스에서 돌면 두 값이 어긋날 수 있다.
- id 경로 인자는 `^[A-Za-z0-9][A-Za-z0-9._-]*$`만 허용.
- jobvault의 상태 코드와 JSON을 그대로 돌려준다. 꺼져 있으면 503 `{ok:false, error}`.
- 블로킹 HTTP는 `run_in_threadpool`로 감싼다.
- 같은 `client.py`를 import한다(패키지 상대 import가 dashboard 로더에서 되는지 확인. 안 되면 `sys.path`에 패키지 루트를 넣는 최소 처리).

## 3. Desktop 반쪽 (`desktop/plugin.js`)
디스크 플러그인 규칙: JSX 금지(`jsx`/`jsxs`), import는 `@hermes/plugin-sdk`·`react`·`react/jsx-runtime`만, 색은 `var(--ui-*)` 테마 변수만, 타이머·리스너는 `ctx.setInterval`/`ctx.addEventListener`. 기준 문서: `~/.hermes/hermes-agent/website/docs/developer-guide/desktop-plugin-sdk.md`, `skills/autonomous-ai-agents/hermes-agent/references/desktop-plugins.md`, SDK export 정본 `apps/desktop/src/sdk/index.ts`, 참고 구현 `apps/desktop/src/plugins/kanban/`.

jobvault 웹 화면을 옮기지 않는다. **Hermes에 맞게 다시 설계한다**: 앱 UI 키트(Button, Badge, Tabs, ScrollArea, EmptyState, StatusDot 등)와 앱 토큰으로, 앱의 다른 화면과 같은 밀도·톤.

### 판 표시
머리의 연결 상태 옆에 `v0.2.0 · 44813c2`를 작게 보이고, `/health`의 `plugin.stale`이면 Badge(warn) 「게이트웨이 재시작 필요」를 더한다. 툴팁에 로드 시각과 디스크 판을 적는다. 60초마다 `/health`를 다시 읽는다.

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

### 출처 브라우저 pane (보류, 2026-12-11)

**보류.** 은우가 단독 플러그인 화면(`/jobvault`)이 더 편하다고 해서 출처는 지금처럼 외부 브라우저로 연다(`openExternal`). 다시 진행할 때는 아래 점검 결과와 "채팅 영역 탭" 방식에서 시작한다.

요청: 공고 상세의 출처를 누르면 외부 브라우저 대신 오른쪽 pane에 띄운다. 누를 때마다 탭이 하나씩 생기고 ✕로 닫는다. 「jobvault 웹 열기」 오른쪽에 pane을 숨기고 보이는 버튼을 둔다.

**결론: 플러그인 화면 안을 나눠 iframe으로 띄우는 방식은 안 된다. Hermes Desktop이 원래 가진 우측 레일의 Browser를 플러그인이 여는 방식으로 한다.** 이 pane은 플러그인 화면 안에 있는 것이 아니라 앱의 오른쪽 레일이다. 탭 줄, 탭별 ✕, 「+」는 앱이 그린다.

#### 가능성 점검

| 길 | 결과 | 근거 |
|---|---|---|
| 플러그인 안에서 나누고 `SandboxedFrame`(SDK의 유일한 임베드, opaque origin iframe)으로 띄우기 | **안 됨.** 공고 사이트 7곳 중 링커리어 1곳만 그려진다 | 2026-12-11 실측(같은 sandbox `allow-scripts allow-forms`로 ego lite에서 띄움). 원티드·그룹바이는 `X-Frame-Options: SAMEORIGIN`이라 빈 화면이다. 점핏·리멤버는 "client-side exception"이 나고, 잡코리아는 오류 페이지, 사람인은 본문이 비어 있다(opaque origin이라 저장소를 못 씀). `allow-same-origin`은 SDK가 허용 목록에서 막는다. Hermes 코드에도 같은 판단이 있다(`lib/listing-embed.ts`: "every listing page ships X-Frame-Options") |
| 플러그인이 `<webview>`를 직접 만들기 | 안 됨 | import는 `@hermes/plugin-sdk`만 되고, SDK는 raw `<webview>`를 금지한다(`SandboxedFrame` 주석) |
| 앱 우측 레일 Browser(`openPreview({kind:'url'})`, `<webview>` guest라 XFO와 상관없다) | **됨** | SDK가 `openPreview`를 내보낸다(`sdk/index.ts`) |
| pane 숨기기·보이기 | **됨** | `ctx.runAction('view.toggleRightSidebar')`(`PLUGIN_APP_ACTIONS`에 있다). `view.showBrowser`는 Browser 탭만 접는다 |
| 누를 때마다 **새 탭** | **공개 SDK로는 안 됨** | `openPreview`의 url 대상은 지금 보고 있거나 마지막으로 쓴 Browser 탭을 다시 쓴다(`browserTabFor`: "A link from chat navigates the browser you already have"). 새 탭을 여는 `openUrlInNewBrowserTab`·`newBrowserTab`은 앱 안에 있지만 SDK와 `ctx`에 없다 |
| 탭 ✕로 닫기 | 됨(앱 탭 줄) | 플러그인이 탭을 닫거나 목록을 읽는 공개 수단은 없다. 필요 없다 |

시험 플러그인 결과(2026-12-11, 은우 확인):
- `/jobvault` 화면(`ROUTES_AREA`)에서 `openPreview`를 불러도 플러그인 화면에는 아무 변화가 없다. 탭은 채팅 쪽 우측 레일에 생긴다. **플러그인 화면 옆에 Browser를 붙이는 길은 없다.**
- 「pane 닫기」는 `view.toggleRightSidebar`다. `view.showBrowser`는 레일은 그대로 두고 Browser 탭만 닫는다.
- jobvault 화면을 채팅 영역의 탭(`host.openWorkspace(id, { render, title })`)으로 열면 우측 레일 Browser와 나란히 보이고, 그 탭 안에서 부른 `openPreview`가 옆 Browser에 뜬다. **이 방식이면 요청을 이룰 수 있다.** 대가는 jobvault가 단독 화면이 아니라 채팅 영역의 탭이 된다는 것이다.

#### 설계 (다시 진행할 때. 채팅 영역 탭 방식 전제)

- jobvault 화면을 `host.openWorkspace('jobvault', …)`로 채팅 영역 탭으로 연다. 레일 버튼·⌘K도 그 탭을 연다(단독 화면은 남길지 그때 정한다).

- **출처 클릭**(`JobDetail`의 출처 버튼, 디렉티브 카드에 출처 버튼을 더하면 그쪽도): `openSource(url, label)` 하나로 모은다.
  1. `openPreview`가 있으면 `openPreview({ kind: 'url', label, source: url, url })`. 열려 있는 Browser 탭이 그 주소로 이동한다.
  2. 없으면(예전 Desktop) 지금처럼 `CTX.os.openExternal(url)`.
  - label은 `<회사> · <사이트>`. 페이지가 뜨면 앱이 탭 제목을 페이지 제목으로 바꾼다.
  - 출처 줄마다 작은 `link-external` 아이콘 버튼을 남겨 외부 브라우저로도 열 수 있게 한다(내장 Browser는 Chrome·ego lite와 로그인이 따로라, 리멤버처럼 로그인이 필요한 페이지는 거기서 한 번 더 로그인해야 한다).
- **pane 버튼**: `PageHeader`의 「jobvault 웹 열기」 오른쪽에 아이콘 버튼(codicon `layout-sidebar-right`, Tip 「오른쪽 패널 보이기·숨기기」). 누르면 `ctx.runAction('view.toggleRightSidebar')`. `ctx.runAction`이 없으면 버튼을 그리지 않는다. 플러그인은 레일이 열렸는지 읽을 수 없으므로 열림 상태 표시 없이 토글만 한다.
- **탭**: 앱의 Browser 탭 줄을 그대로 쓴다. 플러그인은 탭 목록을 들고 있지 않는다(정본은 앱).
- 바뀌는 파일은 `hermes/jobvault/desktop/plugin.js` 하나다. Python 반쪽·백엔드·jobvault 본체는 그대로다.

#### 「누를 때마다 새 탭」은 하지 않는다

공개 SDK 범위에서는 같은 Browser 탭이 이동하고, 새 탭은 사용자가 탭 줄의 「+」로 연다. Hermes 본체에 새 탭 API를 공개하는 업스트림 변경은 올리지 않기로 했다(2026-12-11 은우 결정).

### 지원 상세 pane (2026-12-11)

「지원」 탭 칸반 카드를 누르면 칸반 오른쪽에 지원 상세 pane이 열리고, 상세의 「공고 보기」「회사 정보」는 그 오른쪽에 pane을 하나 더 연다. 탭을 옮기지 않는다. 플러그인 화면 안의 배치라서 앞 절(출처 브라우저)의 제약과 상관없다.

- 상태: atom `$openApp`(지원 id), `$peek`(`{kind:'job'|'company', id}`). 다른 카드를 열면 `$peek`을 비운다. 각 pane의 ✕가 자기 것만 닫고, 상세를 닫으면 겹친 pane도 닫힌다.
- 배치: 칸반(flex 1, 가로 스크롤) | `AppDetail`(min(440px, 45%)) | `PeekPane`(min(420px, 40%)).
- 상세 내용은 웹 지원 상세와 같되 「낸 서류」(이력서 사본 붙이기 포함)는 뺀다: 머리(상태·경로·지원일), 공고 보기·회사 정보·직접 고치기, 단계 줄(누르면 기록을 남기며 단계 변경, 끝남은 고치기 창), 생긴 일 적기(`update-application` 실행, target·note), 「오늘 지원했어요」, 지원 준비(`prep-application`), 다음 일정, 회고(끝남일 때), 기록과 한 줄 기록. 「직접 고치기」는 SDK `Dialog`로 웹 `EditDialog`와 같은 칸을 둔다.
- 공고 pane은 공고 탭의 `JobDetail`을 그대로 쓴다. 회사 pane은 새 `CompanyDetail`(요약, 판단, 장단점, 복지, 물을 것, 주소·규모, 홈페이지, 이 회사 공고)이고, 그 안의 공고를 누르면 같은 pane이 그 공고로 바뀐다.
- 카드 안 단계 Select와 「공고 보기」 줄은 클릭 전파를 막는다(Radix 포털 이벤트도 React 트리를 따라 카드까지 올라온다). 카드의 「공고 보기」도 공고 탭으로 가지 않고 상세+공고 pane을 연다.
- 실행 시작은 `startRun(task, state, extra)`로 `target`·`note`를 함께 보낸다. 프록시는 body를 그대로 넘기므로 Python 반쪽은 바뀌지 않는다.
- 웹도 같은 원칙으로 바꿨다: 지원 상세의 「공고 보기」「회사 정보」가 페이지를 떠나지 않고 `PeekLink`로 오른쪽 서랍을 쌓는다.

## 설치와 켜기 (README에 쓴다)
1. 패키지 연결: 모든 에이전트의 `plugins/jobvault`(default는 `~/.hermes/plugins/jobvault`) → **jobvault 본 체크아웃**(`$HOME/Source/jobvault`, 워크트리가 아니다)의 `hermes/jobvault` 심링크. 심링크가 플러그인 탐색에서 동작하는지 확인하고, 안 되면 `hermes plugins install` 경로 설치 방법을 쓴다. 개발 중 시험 설치만 워크트리를 가리키고, 머지 뒤 본 체크아웃으로 바꾼다.
2. 모든 에이전트의 `plugins.enabled`에 `jobvault`. 체이스 `config.yaml`에만 `plugins.entries.jobvault.allow_gateway_injection: true`.
3. 게이트웨이 재시작(모든 프로필의 봇이 잠깐 끊긴다).
4. Desktop: Capabilities → Plugins → Rescan, jobvault 켜기.
- 개발 중에는 Desktop 반쪽만 `~/.hermes/desktop-plugins/jobvault/plugin.js`에 복사해 hot reload로 다듬는다. 통합 패키지를 설치하기 전에 그 폴더를 지운다(같은 id 충돌).

## 알려진 제약
- **홈 채널 알림은 그 채널에 사람 메시지가 한 번은 있어야 간다.** Hermes는 사람이 아직 말하지 않은 chat에 플러그인이 대화를 열게 두지 않는다(`inject_message`가 False). 체이스 Discord 홈 채널에서 체이스에게 한 번 말을 걸어 둔다. 거절되면 로그에 확인할 것이 남고, 알림은 다음 턴 훅에 맡긴다.
- 홈 채널이 DM인지 서버 채널인지는 `.env`로 알 수 없어 서버 채널(`group`)로 본다. DM이 홈 채널이면 `notify_origin.chat_type: dm`을 준다.
- 허용 사용자가 여러 명이면 첫 숫자 id의 이름으로 알린다. 다르게 하려면 `notify_origin.user_id`.
- Desktop·CLI 세션은 session key를 읽는 공개 방법이 없어(`hermes_cli.plugin_session.session_key()`는 비공개 seam이고 도구 핸들러 kwargs에는 key가 없다) 체이스 도구로 시작한 실행의 세션 알림이 빈 key로 남을 수 있다. 홈 채널 알림이 주 경로라 그대로 둔다.
- 감시 스레드는 게이트웨이 프로세스가 살아 있는 동안만 돈다. 재로드로 스레드가 겹치는 짧은 사이에는 재로드 전·후 모듈의 잠금이 달라 같은 실행이 한 번 더 알려질 수 있다(알린 기록은 파일이라 그 뒤로는 되풀이하지 않는다).
- Desktop의 jobvault 페이지와 카드는 jobvault가 켜진 에이전트가 창의 활성 에이전트일 때 데이터를 받는다. 모든 에이전트에 켜 두므로 보통 늘 열린다. 새 에이전트는 따로 켜야 한다.
- 백엔드 라우트는 게이트웨이 시작 때 붙는다. Python 반쪽을 바꾸면 게이트웨이를 재시작해야 반영된다(게이트웨이는 모든 프로필 공용).

## 구현에서 달라진 점
- 회사 아이콘은 글자 아바타로 그린다. `ctx.rest`는 JSON 응답 전용이고 `<img src>`는 게이트웨이 인증을 싣지 못한다. 프록시의 `/companies/{id}/icon`은 남겨 둔다.
- 프록시는 잘못된 id에 400을 준다. 404는 화면이 "체이스가 아닌 에이전트"로 읽기 때문이다.
- 에이전트 전환 버튼은 없다. SDK에 공개된 전환 동작이 없어 안내문만 둔다.
- 감시는 체이스가 시작한 실행에 한정하지 않고 모든 실행을 상시로 본다(처음엔 `jobvault_start_run`으로 시작한 실행만 봤는데, 웹 버튼·서버 예약기·Desktop에서 시작한 실행은 시작한 대화가 없어 알리지 못했다). 알림은 홈 채널 origin이 기본이고, 체이스 도구로 시작한 실행만 시작한 세션에도 간다.
- 시작 직후의 실행을 버리던 버그를 고쳤다. `/api/state`는 jobvault 서버의 fs.watch 캐시라 방금 만든 실행이 바로 안 보이는데, 예전 감시는 상태에 없으면 그 자리에서 버렸다. 이제 감시가 실행 목록 전체를 보므로 늦게 나타나도 잡히고, `watch.json` 항목(세션 알림용)만 2분 유예한다.
- 감시 스레드는 `register`·훅·도구 안에서 미리 풀어 둔 데이터 폴더와 프로필 홈 경로만 쓴다. 직접 띄운 스레드는 에이전트 범위(`hermes_scope`의 ContextVar)를 물려받지 않는다. `register`는 범위 안에서 불린다(`hermes_cli/plugins_loader.py`의 `_load_plugin`이 `_plugin_home_scope(owner_home)`로 감싸고, 로드 워커 스레드는 `copy_context()`로 그 범위를 물려받는다). 알림 때는 풀어 둔 프로필 홈으로 `config.yaml`과 `.env`를 읽는다.

## 검증
- `uv run --with pytest --with fastapi --with httpx python -m pytest hermes/jobvault/tests` (Hermes 런타임 파이썬에는 pytest·fastapi가 없다. 테스트는 Hermes를 import하지 않게 짠다: `register(ctx)` 배선은 가짜 ctx로 시험)
- `hermes plugins validate hermes/jobvault` 통과
- Desktop 로드 오류: `~/.hermes/logs/gui.log`(`hermes logs gui`), 백엔드 라우트 오류: `~/.hermes/logs/errors.log`의 `Failed to load plugin jobvault API routes` — 가짜 jobvault 서버(`http.server`)로: 클라이언트 헤더, 꺼짐 처리, overview 요약, digest 변화 감지(새 공고·단계 변경·실행 끝), 첫 턴 한 줄 현황, 1,500자 상한, 프록시 허용 목록과 id 검사.
- `node --check hermes/jobvault/desktop/plugin.js` (문법), 금지 import 없음 grep, 하드코딩 색 없음 grep.
- jobvault 기존 검사: `pnpm test`, `pnpm typecheck` 통과(본체를 안 건드렸으니 그대로여야 한다).
- 실제 연결: 게이트웨이에 로드 → 체이스에서 도구 호출, Desktop 페이지·카드 확인(오케스트레이터가 한다).
