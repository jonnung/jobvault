// jv: 에이전트와 사람이 data/를 바꾸는 입구. 쓰기 전에 규격으로 검사한다.
//   pnpm jv help 로 명령 목록을 본다.
import { readFileSync, existsSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { dataRoot, readJson, writeJsonAtomic } from '../core/store.ts'
import { check, type Issue } from '../core/check.ts'
import * as ops from '../core/ops.ts'
import { filterSeen, addSeen } from '../core/seen.ts'
import { currentPrefsKey } from '../core/prefsKey.ts'
import { computeTodo } from '../core/todo.ts'
import { rescoreTargets } from '../core/rescore.ts'

const HELP = `jv: jobvault 데이터 도구

  jv init                              data 폴더를 만든다
  jv check [--json] [--fix] [--changed <파일>...]
                                       data 전체(또는 바뀐 파일)를 검사한다. 오류가 있으면 종료 코드 1
  jv job add [--file <json>]           공고 하나를 더한다(없으면 표준 입력의 JSON). 같은 공고면 출처만 붙인다
  jv job set <J-id> [--file <json>]    공고의 필드를 바꾼다(맨 위 필드 단위로 덮어씀)
  jv job merge <남길 J-id> <합칠 J-id> 두 공고를 하나로 합친다
  jv job reread <J-id> [--file <json>] 최신화로 바뀐 공고를 다시 읽고 고친 칸을 준다(요약, 자격 요건 등). 다시 읽음으로 표시한다
  jv company upsert [--file <json>]    회사를 만들거나 고친다(id, name 필수)
  jv company research <회사 id> --skill <회사 소스> --status <ok|not-found|login-required|failed> [--note 요약]
                                       회사 소스 하나의 조사 기록을 남긴다(다른 소스 기록은 그대로)
  jv app add [--file <json>]           지원 기록을 만든다(companyId, title 필수)
  jv app set <A-id> [--file <json>]    지원 기록을 고친다
  jv run start --task <할 일> --agent <claude-code|codex|model|other> [--mode interactive] [--skills a,b]
  jv run step <RUN-id> --skill <이름> --status <running|done|failed|skipped> [--phase <단계>] [--added N] [--updated N] [--note 글]
                                       단계: prepare collect refresh judge reread company commute
  jv run finish <RUN-id> [--status done|failed|stopped]
                                       실행을 닫는다. 검사에 오류가 있으면 check-failed로 닫고 종료 코드 1
  jv watch add --name <회사> [--url <채용 페이지>] [--company <회사 id>]
  jv watch set --name <회사> [--url <채용 페이지>] [--suggest <찾은 주소>] [--company <회사 id>] [--checked yes]
                                       회사 채용 사이트를 고친다. 에이전트가 찾은 주소는 --suggest 로 남긴다(사람이 화면에서 확인)
  jv profile set <me|career|preferences|settings> [--file <json>]
                                       프로필이나 설정을 통째로 저장한다(메타 필드는 빼고 내용만)
  jv profile patch <me|career|preferences|settings> [--file <json>]
                                       준 필드만 바꾼다(맨 위 필드 단위)
  jv source query <스킬> [--file <json>] 공고 소스의 검색 인자(목록 스크립트 인자 배열)를 지금 찾는 조건과 함께 저장한다
  jv todo <find-jobs|update-jobs|rescore-jobs> [--run <RUN-id>] [--ids <J-id,…>]
                                       남은 에이전트 일: 검색 인자 정하기, 판단할 대기열 공고, 다시 읽을 공고, 조사할 회사(소스별), 출퇴근
                                       rescore-jobs: 다시 매길 공고 ids(합계 up to limit, left: 나머지). --ids 로 고른 공고만 볼 수 있다
  jv seen filter [--file <json>]       목록(표준 입력)에서 이미 본 공고를 걸러 {fresh, known, counts}를 낸다
                                       이미 본 공고: jobvault에 있는 것, 같은 찾는 조건에서 30일 안에 보고 뺀 것
  jv seen add [--file <json>]          보고 뺀 공고를 남긴다. [{url, skill, title, reason: mismatch|closed, note}]

  공통: --by <user|agent:이름> 누가 바꿨는지(기본: 환경에서 추정)
  데이터 폴더는 JOBVAULT_DATA 환경 변수로 바꿀 수 있다(기본: ./data)
`

const STRING_OPT_NAMES = ['file', 'by', 'task', 'agent', 'mode', 'skills', 'skill', 'status', 'added', 'updated', 'note', 'name', 'url', 'company', 'checked', 'phase', 'run', 'suggest', 'ids'] as const
type StringOpt = (typeof STRING_OPT_NAMES)[number]
const STRING_OPTIONS = Object.fromEntries(STRING_OPT_NAMES.map((k) => [k, { type: 'string' as const }])) as Record<StringOpt, { type: 'string' }>

function actor(flag: string | undefined): string {
  if (flag) return flag
  if (process.env.JOBVAULT_ACTOR) return process.env.JOBVAULT_ACTOR
  if (process.env.CLAUDECODE) return 'agent:claude-code'
  if (process.env.CODEX_SANDBOX || process.env.CODEX_HOME || process.env.CODEX_THREAD_ID) return 'agent:codex'
  return 'user'
}

function readInput(file: string | undefined): unknown {
  const text = file ? readFileSync(file, 'utf8') : readFileSync(0, 'utf8')
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch (e) {
    fail(`입력이 JSON이 아닙니다: ${(e as Error).message}`)
  }
}

function fail(msg: string, issues: { path: string; message: string }[] = []): never {
  console.error(`오류: ${msg}`)
  for (const i of issues) console.error(`  ${i.path || '(전체)'}: ${i.message}`)
  process.exit(1)
}

function out(value: unknown) {
  console.log(JSON.stringify(value))
}

function printIssues(issues: Issue[]) {
  for (const i of issues) {
    const where = i.path ? `${i.file} ${i.path}` : i.file || '(data)'
    console.log(`${i.level === 'error' ? '오류' : '경고'}  ${where}: ${i.message}${i.hint ? ` (${i.hint})` : ''}`)
  }
}

function runCheck(root: string, args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { json: { type: 'boolean' }, fix: { type: 'boolean' }, changed: { type: 'string', multiple: true }, quiet: { type: 'boolean' } },
    allowPositionals: false,
  })
  // --changed: data 밖 파일이면 검사할 것이 없다
  let only: string[] | undefined
  if (values.changed) {
    only = values.changed
      .map((p) => relative(root, resolve(p)).split(sep).join('/'))
      .filter((p) => !p.startsWith('..') && p !== '')
    if (only.length === 0) return 0
  }
  const result = check(root, { onlyFiles: only })
  if (values.fix) {
    for (const f of result.formatDrift) writeJsonAtomic(resolve(root, f), readJson(resolve(root, f)))
  }
  const errors = result.issues.filter((i) => i.level === 'error')
  if (values.json) {
    out({ ok: errors.length === 0, checkedFiles: result.checkedFiles, issues: result.issues, formatDrift: values.fix ? [] : result.formatDrift })
  } else {
    printIssues(result.issues)
    if (!values.quiet || result.issues.length > 0) {
      console.log(errors.length === 0
        ? `검사 통과: 파일 ${result.checkedFiles}개${result.issues.length > 0 ? `, 경고 ${result.issues.length}개` : ''}`
        : `검사 실패: 오류 ${errors.length}개, 경고 ${result.issues.length - errors.length}개`)
    }
  }
  return errors.length === 0 ? 0 : 1
}

function main() {
  const [cmd, sub, ...rest] = process.argv.slice(2)
  const root = dataRoot()

  const opts = (args: string[]) => {
    const { values, positionals } = parseArgs({ args, options: STRING_OPTIONS, allowPositionals: true })
    return { values: values as Partial<Record<StringOpt, string>>, positionals }
  }

  try {
    switch (cmd) {
      case undefined:
      case 'help':
      case '--help':
        console.log(HELP)
        return
      case 'init': {
        const r = ops.initVault(root)
        console.log(r.created ? `data 폴더를 만들었습니다: ${root}` : `이미 있습니다: ${root}`)
        return
      }
      case 'check':
        process.exit(runCheck(root, [sub, ...rest].filter((x): x is string => x !== undefined)))
      case 'job': {
        if (sub === 'add') {
          const { values } = opts(rest)
          out(ops.addJob(root, readInput(values.file), actor(values.by)))
          return
        }
        if (sub === 'set') {
          const { values, positionals } = opts(rest)
          const id = positionals[0] ?? fail('공고 id를 주세요')
          ops.setJob(root, id, readInput(values.file), actor(values.by))
          out({ action: 'updated', id })
          return
        }
        if (sub === 'reread') {
          const [id, ...more] = rest
          const { values } = opts(more)
          if (!id) fail('공고 id가 필요합니다')
          ops.rereadJob(root, id!, values.file || !process.stdin.isTTY ? readInput(values.file) : {}, actor(values.by))
          out({ action: 'reread', id })
          return
        }
        if (sub === 'merge') {
          const { values, positionals } = opts(rest)
          const [keep, absorb] = positionals
          if (!keep || !absorb) fail('남길 공고 id와 합칠 공고 id를 주세요')
          ops.mergeJobs(root, keep, absorb, actor(values.by))
          out({ action: 'merged', keep, absorb })
          return
        }
        break
      }
      case 'company':
        // jv company research <회사 id> --skill company-blind --status ok --note "평점 3.4, …"
        if (sub === 'research') {
          const [id, ...more] = rest
          const { values } = opts(more)
          if (!id || !values.skill || !values.status) fail('회사 id, --skill, --status(ok|not-found|login-required|failed)가 필요합니다')
          ops.setCompanyResearch(root, id!, values.skill!, { status: values.status as 'ok', note: values.note ?? '' }, actor(values.by))
          out({ action: 'updated', id, skill: values.skill })
          return
        }
        if (sub === 'upsert') {
          const { values } = opts(rest)
          out(ops.upsertCompany(root, readInput(values.file), actor(values.by)))
          return
        }
        break
      case 'app': {
        if (sub === 'add') {
          const { values } = opts(rest)
          out(ops.addApplication(root, readInput(values.file), actor(values.by)))
          return
        }
        if (sub === 'set') {
          const { values, positionals } = opts(rest)
          const id = positionals[0] ?? fail('지원 id를 주세요')
          ops.setApplication(root, id, readInput(values.file), actor(values.by))
          out({ action: 'updated', id })
          return
        }
        break
      }
      case 'run': {
        if (sub === 'start') {
          const { values } = opts(rest)
          out(ops.startRun(root, {
            task: values.task ?? 'other',
            agent: values.agent ?? 'other',
            mode: values.mode ?? 'interactive',
            skills: (values.skills ?? '').split(',').map((x: string) => x.trim()).filter(Boolean),
          }, actor(values.by)))
          return
        }
        if (sub === 'step') {
          const { values, positionals } = opts(rest)
          const id = positionals[0] ?? fail('실행 id를 주세요')
          if (!values.skill || !values.status) fail('--skill 과 --status 가 필요합니다')
          ops.stepRun(root, id, {
            phase: (values.phase as ops.Phase | undefined) ?? null,
            skill: values.skill,
            status: values.status,
            added: values.added !== undefined ? Number(values.added) : undefined,
            updated: values.updated !== undefined ? Number(values.updated) : undefined,
            note: values.note,
          }, actor(values.by))
          out({ action: 'updated', id })
          return
        }
        if (sub === 'finish') {
          const { values, positionals } = opts(rest)
          const id = positionals[0] ?? fail('실행 id를 주세요')
          const result = check(root)
          const errors = result.issues.filter((i) => i.level === 'error')
          const wanted = (values.status ?? 'done') as 'done' | 'failed' | 'stopped'
          if (errors.length > 0) {
            ops.finishRun(root, id, 'check-failed', errors.slice(0, 50).map((e) => `${e.file} ${e.path}: ${e.message}`), actor(values.by))
            printIssues(errors)
            console.error(`실행을 검사 실패로 닫았습니다. 위 오류를 고친 뒤 pnpm check 를 통과시켜 주세요.`)
            process.exit(1)
          }
          ops.finishRun(root, id, wanted, [], actor(values.by))
          out({ action: 'finished', id, status: wanted })
          return
        }
        break
      }
      case 'profile':
        if (sub === 'set' || sub === 'patch') {
          const { values, positionals } = opts(rest)
          const name = positionals[0] ?? fail('me, career, preferences, settings 중 하나를 주세요')
          if (!['me', 'career', 'preferences', 'settings'].includes(name)) fail(`모르는 이름입니다: ${name}`)
          const input = readInput(values.file)
          if (sub === 'patch') ops.patchSingle(root, name as ops.SingleName, input, actor(values.by))
          else ops.setSingle(root, name as ops.SingleName, input, actor(values.by))
          out({ action: 'updated', name })
          return
        }
        break
      case 'watch':
        if (sub === 'add') {
          const { values } = opts(rest)
          if (!values.name) fail('--name 이 필요합니다')
          out(ops.addWatch(root, { name: values.name, careersUrl: values.url ?? null, companyId: values.company ?? null }, actor(values.by)))
          return
        }
        if (sub === 'set') {
          const { values } = opts(rest)
          if (!values.name) fail('--name 이 필요합니다')
          ops.updateWatch(root, values.name, { ...(values.url !== undefined ? { careersUrl: values.url || null } : {}), ...(values.suggest !== undefined ? { suggestedUrl: values.suggest || null } : {}), ...(values.company !== undefined ? { companyId: values.company || null } : {}), checked: values.checked === 'yes' }, actor(values.by))
          out({ action: 'updated', name: values.name })
          return
        }
        break
      case 'source': {
        // jv source query <스킬> --file args.json   (args.json: 목록 스크립트 인자 배열)
        if (sub === 'query') {
          const [skill, ...more] = rest
          const { values } = opts(more)
          if (!skill) fail('스킬 이름이 필요합니다(예: source-wanted)')
          const key = currentPrefsKey(root)
          if (!key) fail('찾는 조건(data/profile/preferences.json)이 없습니다')
          ops.setSourceQuery(root, skill!, readInput(values.file), key!, actor(values.by))
          out({ action: 'updated', skill, prefsKey: key })
          return
        }
        break
      }
      case 'todo': {
        // jv todo <find-jobs|update-jobs|rescore-jobs> [--run RUN-…] [--ids J-0001,J-0002]  남은 에이전트 일
        const task = sub
        const { values } = opts(rest)
        if (task === 'rescore-jobs') {
          const ids = values.ids ? values.ids.split(',').map((x) => x.trim()).filter(Boolean) : null
          out(rescoreTargets(root, ids))
          return
        }
        if (task !== 'find-jobs' && task !== 'update-jobs') fail('jv todo find-jobs, jv todo update-jobs 또는 jv todo rescore-jobs')
        out(computeTodo(root, process.cwd(), task as 'find-jobs', { runId: values.run ?? null }))
        return
      }
      case 'seen': {
        if (sub === 'filter') {
          const { values } = opts(rest)
          const input = readInput(values.file)
          const items = Array.isArray(input) ? input : (input as { items?: unknown }).items
          if (!Array.isArray(items)) fail('목록(JSON 배열, 또는 items 배열이 든 객체)이 필요합니다')
          const r = filterSeen(root, items as { url: string }[])
          out({ fresh: r.fresh, known: r.known, counts: { listed: items.length, fresh: r.fresh.length, known: r.known.length } })
          return
        }
        if (sub === 'add') {
          const { values } = opts(rest)
          const input = readInput(values.file)
          out(addSeen(root, Array.isArray(input) ? input : [input], actor(values.by)))
          return
        }
        break
      }
    }
    fail(`모르는 명령입니다: ${[cmd, sub].filter(Boolean).join(' ')}. pnpm jv help 로 목록을 보세요`)
  } catch (e) {
    if (e instanceof ops.ValidationError) fail(e.message, e.issues)
    if (e instanceof ops.RunBusyError) fail(e.message)
    fail((e as Error).message)
  }
}

if (!existsSync(dataRoot()) && !['init', 'help', '--help', undefined].includes(process.argv[2])) {
  console.error('data 폴더가 없습니다. 먼저 pnpm jv init 을 실행해 주세요.')
  process.exit(1)
}
main()
