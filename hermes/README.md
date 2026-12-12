# jobvault Hermes 플러그인

jobvault(취업 준비 도구)를 Hermes Desktop과 체이스(Hermes `chase` 프로필) 안으로 가져온다. 이미 실행 중인 jobvault 서버에 붙는 또 하나의 클라이언트라서, 데이터와 조사 엔진은 jobvault에 그대로 있다. 설계는 [DESIGN.md](./DESIGN.md).

| 무엇 | 어디서 |
| --- | --- |
| 체이스 도구 9개(`jobvault_overview` 등) | Hermes에서 toolset `jobvault` |
| 턴마다 바뀐 점 알림(`pre_llm_call`) | 체이스가 매 턴 jobvault 변화를 앎 |
| 실행 끝 알림 | 누가 시작했든(웹 버튼, 서버 예약기, Desktop, 체이스) 조사가 끝나면 체이스의 Discord 홈 채널로 알림. 체이스가 시작한 조사는 시작한 대화에도 |
| 체이스용 사용법 스킬 | `jobvault:jobvault` (`skill_view`로 읽음) |
| Desktop 화면 | 레일의 jobvault 버튼 → 오늘·공고·지원 탭, 공고 카드, ⌘K 명령 |

## 설치

1. **jobvault 서버를 켠다.** 저장소에서 `./jobvault` (기본 주소 `http://127.0.0.1:4777`). 다른 주소를 쓰면 게이트웨이를 띄우는 환경에 `JOBVAULT_URL`을 준다.
2. **패키지를 모든 에이전트에 연결하고 켠다.** Desktop 화면의 `ctx.rest`는 창의 활성 에이전트로 가므로, 어느 에이전트가 활성이어도 백엔드가 응답하게 모두 켠다. 도구·턴 알림·스킬은 `register`가 체이스(`AGENT_PROFILE`, 환경변수 `JOBVAULT_AGENT_PROFILE`로 바꾼다)에만 등록하고, 다른 에이전트에서는 바로 끝난다. 심링크는 플러그인 탐색과 Desktop 반쪽 복사가 모두 따라간다.

   ```sh
   src="$HOME/Source/jobvault/hermes/jobvault"
   ln -s "$src" ~/.hermes/plugins/jobvault && hermes plugins enable --no-allow-tool-override jobvault   # default
   for p in $(ls ~/.hermes/profiles); do
     ln -s "$src" ~/.hermes/profiles/$p/plugins/jobvault
     hermes -p "$p" plugins enable --no-allow-tool-override jobvault
   done
   ```

   새 에이전트를 만들면 그 에이전트에도 같은 두 줄을 실행한다. 안 하면 그 에이전트가 활성일 때 화면에 「이 에이전트에는 jobvault가 켜져 있지 않습니다」가 뜬다. 개발 중에는 워크트리를 가리켜도 된다(머지 뒤 본 체크아웃으로 바꾼다). 이미 같은 id의 `~/.hermes/desktop-plugins/jobvault/`가 있으면(개발 중 복사본) 지운다. 같은 id가 겹친다.
3. **체이스에만 실행 끝 알림 권한을 준다**(`~/.hermes/profiles/chase/config.yaml`).

   ```yaml
   plugins:
     entries:
       jobvault:
         allow_gateway_injection: true   # 실행 끝 알림(inject_message)에 필요하다
         # 아래는 모두 선택이다
         run_notify: true                # false면 홈 채널 알림을 끈다(체이스가 시작한 실행의 세션 알림은 남는다)
         notify_origin:                  # 홈 채널 자동 탐지 대신 쓸 곳(빈 칸은 자동으로 채운다)
           platform: discord
           chat_id: "<채널 id>"
           user_id: "<허용 사용자 id>"
           chat_type: group              # 기본 group(서버 채널). 홈 채널이 DM이면 dm, 스레드면 thread를 쓴다
   ```

   `allow_gateway_injection`이 없으면 알림은 가지 않지만, 다음 턴에 훅이 「실행 끝남」을 알려 준다.

   **알림은 체이스의 Discord 홈 채널로 간다.** 홈 채널은 체이스 프로필 `.env`의 `DISCORD_HOME_CHANNEL`, 알리는 사용자는 `DISCORD_ALLOWED_USERS`의 첫 숫자 id다. 전제가 하나 있다: **그 홈 채널에 사람 메시지가 한 번은 들어와 있어야 한다.** Hermes는 사람이 말한 적 없는 chat에 플러그인이 대화를 열지 못하게 한다. 설치 뒤 홈 채널에서 체이스에게 아무 말이나 한 번 건다. 안 되면 `~/.hermes/profiles/chase/logs/gateway.log`에 이유가 남는다(`Plugin message injection refused`).
4. **게이트웨이를 재시작한다.** 게이트웨이는 모든 프로필이 공용이라 다른 봇도 잠깐 끊긴다. 플러그인 코드나 위 설정을 바꿀 때도 재시작한다.
5. **Desktop**: Capabilities → Plugins → Rescan → jobvault 켜기(Desktop 반쪽은 처음에 꺼져 있다). 레일에 jobvault 버튼이 생긴다.

켠 뒤 확인:

```sh
hermes plugins validate hermes/jobvault        # 저장소에서
```

체이스에게 「jobvault 현황 알려 줘」라고 하면 `jobvault_overview`를 부른다. Desktop에서는 어느 에이전트가 활성이어도 jobvault 버튼으로 화면이 열린다. 다른 에이전트(예: `pm`)에게는 jobvault 도구가 없어야 한다.

## 쓰는 법

- **체이스**: 「새 공고 찾아 줘」→ `jobvault_start_run`으로 jobvault에 맡기고, 끝나면 결과를 보고한다. jobvault 웹이나 Desktop에서 시작한 조사가 끝나도 홈 채널로 알림이 와서 체이스가 결과를 확인해 보고한다. 공고를 소개할 때 `::jobvault-job{id="J-0001"}` 한 줄을 쓰면 Desktop에서 카드(관심·나중에·건너뛰기·자세히·지원 준비 요청)로 그려진다.
- **Desktop 화면**: 오늘(지원할 공고, 다가오는 일, 새 공고) · 공고(필터, 상세, 분류 바꾸기, 지원 기록 만들기) · 지원(단계별 열, 단계 옮기기, 카드를 누르면 오른쪽에 지원 상세가 열리고 그 안의 「공고 보기」「회사 정보」는 그 오른쪽 pane에 연다). 머리의 「새 공고 찾기」「공고 업데이트」는 jobvault의 `POST /api/runs`를 부른다. 설정·지도·온보딩은 「jobvault 웹 열기」로 웹 화면에서 한다(주소는 Settings → Plugins → jobvault).
- **⌘K**: `jobvault 열기`, `jobvault: 새 공고 찾기`.

## 개발

```sh
# Python 반쪽(도구, 훅, 감시, 프록시). Hermes를 import하지 않고 가짜 jobvault 서버로 시험한다.
uv run --with pytest --with fastapi --with httpx python -m pytest hermes/jobvault/tests -q

# Desktop 반쪽 문법과 금지 항목
node --check hermes/jobvault/desktop/plugin.js
grep -nE "#[0-9a-fA-F]{3,8}\b|rgba?\(" hermes/jobvault/desktop/plugin.js   # 하드코딩 색: 없어야 한다
```

Desktop 반쪽만 다듬을 때는 `plugin.js`를 `~/.hermes/desktop-plugins/jobvault/plugin.js`에 복사하면 hot reload된다(⌘K → Reload desktop plugins). 이 복사본은 패키지를 설치하기 전에 지운다.

파일 배치:

```
hermes/jobvault/
├── plugin.yaml  __init__.py      register(ctx): 도구, pre_llm_call 훅, 실행 감시
├── client.py  digest.py  tools.py   HTTP 클라이언트, 변화 감지, 도구 스키마·핸들러
├── dashboard/                    /api/plugins/jobvault/* 허용 목록 프록시(plugin_api.py)
├── desktop/plugin.js             Desktop 화면(JSX 없음, @hermes/plugin-sdk·react만 import)
├── skills/jobvault/SKILL.md      체이스가 읽는 사용법
└── tests/
```

## 버전 관리

- 플러그인(`hermes/jobvault/`)을 바꾸는 PR은 `plugin.yaml`의 `version`을 올린다(semver: 동작·설정 추가는 minor, 버그 수정은 patch).
- 배포 뒤에는 Desktop 머리의 `v0.2.0 · 44813c2`(commit은 플러그인 폴더의 마지막 커밋)나 gateway 로그의 `jobvault plugin <ver> (<commit>) loaded`로 게이트웨이가 불러온 판을 확인한다. `hermes plugins list`는 디스크의 `plugin.yaml` 값만 보여 주므로 로드된 판의 증거가 아니다.
- 디스크 판과 로드된 판이 다르면 Desktop 머리에 「게이트웨이 재시작 필요」 배지가 뜬다. 그때는 `hermes gateway restart`.

## 알려진 제약

- **모든 에이전트에 켜 둬야 Desktop 화면이 늘 열린다.** `ctx.rest`에는 에이전트를 고르는 옵션이 없고, Desktop은 창의 활성 에이전트(Bot Chat의 에이전트가 아니다)로 보낸다. 켜지 않은 에이전트가 활성이면 안내 화면이 뜬다.
- **Python 반쪽을 바꾸면 게이트웨이를 재시작해야 한다.** 백엔드 라우트와 도구 등록은 게이트웨이 시작 때 붙는다.
- **회사 아이콘은 글자 아바타로 대신 그린다.** `ctx.rest`가 JSON용이라 `GET /companies/{id}/icon`(이진)을 화면이 받지 못한다. 프록시 라우트는 열려 있다.
- **세션 key는 비공개 seam에서 읽는다.** 체이스가 시작한 실행을 그 대화에도 알리려면 도구가 도는 대화를 알아야 하는데, 공개된 방법이 없어 `hermes_cli.plugin_session.session_key()`를 쓴다(`hermes plugins validate`가 경고로 알린다). Desktop·CLI 세션(id가 `local-…`)은 못 읽을 수 있고, 그때는 홈 채널 알림만 간다.
- **실행 감시는 게이트웨이 프로세스가 살아 있는 동안만 돈다.** 체이스 프로필이 로드되면 스레드가 뜨고, 알린 실행은 `<hermes home>/plugin-data/jobvault/run-notify.json`에 기억해서 재시작해도 되풀이하지 않는다. 처음 켰을 때 이미 끝나 있던 실행은 알리지 않고, 꺼져 있던 사이 끝난 실행은 시작이 24시간 안이면 한 번 알린다. `stopped`는 알리지 않는다. 거절된 알림은 다음 훑기에 최대 3번까지 다시 시도한다.
- **홈 채널은 서버 채널(`group`)로 본다.** DM이 홈 채널이면 `notify_origin.chat_type: dm`으로 바꾼다. 홈 채널 스레드(`DISCORD_HOME_CHANNEL_THREAD_ID`)가 있으면 `thread`로 보낸다. 허용 사용자가 여러 명이면 첫 숫자 id로 알린다(`notify_origin.user_id`로 바꾼다).
- **`plugins.isolation: host`**(플러그인 호스트 분리) 모드는 시험하지 않았다. 감시 스레드와 `inject_message`가 호스트 프로세스에서도 되는지는 실제 게이트웨이에서 확인해야 한다.
