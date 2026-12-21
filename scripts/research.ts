// 조사의 기계 단계. 버튼 실행(서버)과 대화 실행(스킬)이 같은 이 명령을 쓴다. 에이전트 없이 ego lite로 돈다.
//
//   node scripts/research.ts find-jobs --run RUN-…    켠 공고 소스마다 수집기(scripts/collect.ts)를 돌려 대기열(data/inbox)을 채운다
//   node scripts/research.ts update-jobs --run RUN-… [--ids J-0001,J-0002]
//                                                    내 공고를 다시 읽는다(scripts/refresh.ts)
//
// 정렬과 새 공고 수는 data/settings.json 의 search 를 따른다(조사 설정 화면에서 고른다).
// 실행 한 번에 새로 조사하는 공고는 limitPerRun(기본 30)건이다. 대기열에 남은 공고를 먼저 세고, 남은 몫을 켠 사이트가 똑같이 나눈다.
// 사이트들은 동시에 읽는다.
// 검색 인자가 없거나 찾는 조건이 바뀐 소스는 건너뛰고 결과의 queryNeeded 에 적는다. 에이전트가 jv source query 로 정한 뒤 다시 돌린다.
// 수집 스크립트(list.ts)가 없는 소스(리멤버 등)는 manual 에 적는다. 버튼 실행에서는 서버가 read.ts로 읽는다.
//
// 결과(표준 출력 한 줄 JSON):
//   find-jobs:   {"ok":true,"task":"find-jobs","collected":[{"skill":"source-wanted","read":8,"listed":50,"failed":0}],"queryNeeded":[],"manual":["source-remember"],"failed":[…]}
//   update-jobs: {"ok":true,"task":"update-jobs","refresh":{…scripts/refresh.ts 결과…}}
import { spawnSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { dataRoot, abs } from '../src/core/store.ts'
import { listSkills } from '../src/core/skills.ts'
import { currentPrefsKey } from '../src/core/prefsKey.ts'
import { collectionLimits, listInbox } from '../src/core/inbox.ts'
import { prefilterInbox } from '../src/core/prefilter.ts'

const ROOT = process.cwd()
const task = process.argv[2]
const { values } = parseArgs({ args: process.argv.slice(3), options: { run: { type: 'string' }, ids: { type: 'string' }, skip: { type: 'string', multiple: true }, 'defer-prefilter': { type: 'boolean' } } })
const fail = (message: string): never => {
  console.log(JSON.stringify({ ok: false, message }))
  process.exit(1)
}
if (task !== 'find-jobs' && task !== 'update-jobs') fail('node scripts/research.ts find-jobs|update-jobs --run RUN-…')
const runArgs = values.run ? ['--run', values.run] : []
const root = dataRoot()

// 자식 스크립트의 진행 줄(표준 오류)은 그대로 흘려보낸다. 결과(표준 출력 마지막 JSON 줄)만 모은다
function runScript(file: string, args: string[], timeoutMs: number): Record<string, unknown> {
  const r = spawnSync(process.execPath, [file, ...args], { cwd: ROOT, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 * 1024 * 1024 })
  const last = `${r.stdout ?? ''}`.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? ''
  try { return JSON.parse(last) as Record<string, unknown> } catch { return { ok: false, message: `결과를 읽지 못했습니다(종료 코드 ${r.status})` } }
}

if (task === 'update-jobs') {
  const res = runScript(join(ROOT, 'scripts', 'refresh.ts'), [...runArgs, ...(values.ids ? ['--ids', values.ids] : [])], 60 * 60_000)
  // 출퇴근도 에이전트 없이 잰다(길찾기 시간, 선로와 걷는 길 모양)
  const commute = runScript(join(ROOT, 'scripts', 'commute.ts'), runArgs, 120 * 60_000)
  console.log(JSON.stringify({ ok: res.ok !== false, task, refresh: res, commute }))
  process.exit(0)
}

// find-jobs
const read = <T>(rel: string): T | null => (existsSync(abs(root, rel)) ? (JSON.parse(readFileSync(abs(root, rel), 'utf8')) as T) : null)
const sources = read<{ skills?: Record<string, { enabled?: boolean; query?: { prefsKey: string } | null }> }>('sources.json')
const settings = read<{ search?: { sort?: string; limitPerSite?: number; limitPerRun?: number } }>('settings.json')
const sort = settings?.search?.sort === 'popular' ? 'popular' : 'latest'
const perSite = settings?.search?.limitPerSite ?? 30
const perRun = settings?.search?.limitPerRun ?? 30
const key = currentPrefsKey(root)

const enabled = listSkills(ROOT).filter((x) => x.kind === 'source' && !values.skip?.includes(x.name) && sources?.skills?.[x.name]?.enabled)
const collected: { skill: string; read: number; listed: number; failed: number }[] = []
const queryNeeded: string[] = []
const manual: string[] = []
const failed: { skill: string; message: string }[] = []
const runnable = enabled.filter((sk) => {
  if (!existsSync(join(sk.dir, 'scripts', 'list.ts'))) { manual.push(sk.name); return false }
  if (sources?.skills?.[sk.name]?.query?.prefsKey !== key) { queryNeeded.push(sk.name); return false }
  return true
})
// 대기열에 남은 공고도 이번 실행 몫에 든다
const queued = listInbox(root).length
const room = Math.max(0, perRun - queued)
if (room === 0) process.stderr.write(`collect  대기열에 공고 ${queued}건이 남아 있어 이번에는 사이트를 읽지 않고 그것부터 판단합니다\n`)
const limits = collectionLimits(room, perSite, runnable.length, manual.length)

// 진행 줄(표준 오류)은 흘려보내고 결과(표준 출력 마지막 JSON 줄)만 모은다
const runAsync = (file: string, args: string[], timeoutMs: number) => new Promise<Record<string, unknown>>((resolve) => {
  const child = spawn(process.execPath, [file, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  const kill = setTimeout(() => child.kill(), timeoutMs)
  child.stdout.on('data', (d: Buffer) => { out += d.toString() })
  child.on('close', (code) => {
    clearTimeout(kill)
    const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? ''
    try { resolve(JSON.parse(last) as Record<string, unknown>) } catch { resolve({ ok: false, message: `결과를 읽지 못했습니다(종료 코드 ${code})` }) }
  })
})
if (room > 0) {
  const results = await Promise.all(runnable.slice(0, room).map(async (sk, i) => ({ sk, res: await runAsync(join(ROOT, 'scripts', 'collect.ts'), ['--skill', sk.name, ...runArgs, '--limit', String(limits[i]), '--sort', sort], 40 * 60_000) })))
  for (const { sk, res } of results) {
    if (res.ok === false) failed.push({ skill: sk.name, message: String(res.message ?? res.step ?? '수집 실패') })
    else collected.push({ skill: sk.name, read: Number(res.read ?? 0), listed: Number(res.listed ?? 0), failed: Array.isArray(res.failed) ? res.failed.length : 0 })
  }
}
// 조건과 분명히 어긋나는 공고(마감, 계약직, 인턴, 경력 하한 초과)는 에이전트에게 넘기기 전에 뺀다
const pre = values['defer-prefilter'] ? null : prefilterInbox(root, 'system')
if (pre?.removed.length) process.stderr.write(`collect  조건에 안 맞는 공고 ${pre.removed.length}건을 뺐습니다(${[...new Set(pre.removed.map((r) => r.note))].join(', ')}). 남은 것 ${pre.left}건\n`)
console.log(JSON.stringify({ ok: true, task, perRun, queued, collected, prefiltered: pre?.removed.length ?? 0, queryNeeded, manual, failed }))
