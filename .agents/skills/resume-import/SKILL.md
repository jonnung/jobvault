---
name: resume-import
description: 올린 이력서 파일(PDF, Word, 마크다운, 텍스트)을 읽어 내 정보(data/profile/me.json)와 경력, 프로젝트, 학력, 자격(data/profile/career.json)을 채운다. 「이력서로 이력 채워 줘」라고 하거나, 화면에서 이력 채우기를 누르거나, 처음 설정에서 이력서를 올리면 쓴다.
jobvault:
  kind: helper
  label: 이력 채우기
  needs: []
---

# 이력서로 이력 채우기

먼저 `jobvault-data` 스킬을 읽는다.

## 순서

1. 실행의 대상(`대상: CV-0002`)이 있으면 그 판을 고른다. 대상이 없으면 `isSource: true`인 판, 그것도 없으면 날짜가 가장 최근인 판.
2. 그 폴더의 원본 파일을 읽는다. PDF는 에이전트의 파일 읽기 도구로 읽는다. 읽을 수 없는 형식이면 사용자에게 텍스트로 붙여 달라고 한다(대화일 때).
3. 내용을 나눈다:
   - `experiences`: 회사, 역할, 기간(YYYY-MM), 고용 형태, 한 줄 요약, 성과(한 줄씩, 숫자는 이력서에 적힌 그대로), 기술
   - `projects`: 개인, 팀, 학교, 오픈 소스 프로젝트
   - `education`, `certifications`
4. 이미 `career.json`이 있으면 덮어쓰기 전에 다른 점을 확인한다. 사람이 고친 흔적(`updatedBy: user`)이 있으면 바꾸지 말고 사용자에게 무엇이 다른지 알린다(버튼 실행이면 실행 기록에 남긴다). 대상을 받은 실행은 사용자가 그 판으로 다시 채우기를 고른 것이므로 사람이 고친 이력도 덮어쓴다.
5. 저장: 전체를 JSON으로 만들어 `jv`로 쓴다. 메타 필드는 빼고 내용만 준다. JSON 입력 파일은 저장소 루트의 `.cache/agent-input/`에만 쓴다(버튼 실행의 쓰기 권한은 그 자리뿐이다).

```bash
pnpm -s jv profile set career --file .cache/agent-input/resume-import-career.json
```

6. `me.json`을 채운다. 같은 방식으로 `.cache/agent-input/resume-import-me.json`에 쓰고 `jv profile set me --file`로 넘긴다. 대화 실행에서도 같은 자리를 쓴다.
   - `me.json`이 없으면(처음 설정에서 이력서부터 올린 경우) 이력서로 새로 만든다.
     - `name`: 이력서에 적힌 이름.
     - `stage`: 경력이 없으면 `new`, 경력이 있고 마지막 경력이 끝난 지 1년이 넘었으면 `returning`, 그 밖에는 `experienced`.
     - `years`: 정규직, 계약직 경력 기간을 더해 년 단위로 내림한다. 인턴과 겹치는 기간은 빼고, 신입이면 0.
     - `headline`: 이력서의 한 줄 소개가 있으면 그대로, 없으면 빈 문자열. 지어내지 않는다.
     - `skills`: 이력서에 적힌 기술만.
   - `me.json`이 이미 있으면 비어 있는 `years`(0)와 `skills`만 채우고 나머지는 그대로 둔다.
   - 이 파일은 사용자가 다음 화면에서 확인하고 고친다.

## 지키는 것

- 이력서에 없는 내용을 더하지 않는다. 기간이 불분명하면 연도만 아는 만큼 적고, 모르면 `period`를 비우지 말고 사용자에게 묻는다(대화일 때).
- 숫자를 다듬거나 키우지 않는다.
