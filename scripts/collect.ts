// 공고 수집기: 사이트 스킬의 목록 스크립트 → 이미 본 공고 거르기 → 상세 스크립트를 에이전트 없이 차례로 돌린다.
// 읽은 상세는 대기열 data/inbox/<스킬>-<공고 번호>.json 에 쌓는다. 에이전트는 이것을 보고 조건 판단, 요약, 적합도만 한다.
// 대기열은 실행과 묶이지 않아서, 실행이 멈춰도 남았다가 다음 실행이 이어서 판단한다.
// 모든 사이트는 ego lite로 읽는다(각 스킬의 scripts/list.ts, detail.ts).
//
//   node scripts/collect.ts --skill source-wanted [--run RUN-…] [--limit 30] [--sort latest|popular] [-- <목록 스크립트 인자...>]
//   --limit 은 「새로 읽을 공고 수」다. 목록은 최대 50건 읽고, 이미 본 것을 거른 뒤 앞에서부터 이만큼 상세를 연다.
//   목록 스크립트 인자를 주지 않으면 data/sources.json 에 저장된 검색 인자(jv source query)를 쓴다.
//   저장된 인자가 없거나 찾는 조건이 바뀌었으면 {"ok":false,"step":"query"} 로 끝난다(종료 코드 2). 에이전트가 jv source query 로 다시 정한다.
//
// 결과(표준 출력 한 줄 JSON):
//   {"ok":true,"skill":"source-wanted","site":"원티드","sort":"latest","listed":50,"known":{"inJobvault":20,"queued":0,"skipped":2},
//    "read":8,"failed":[{"url":"…","step":"read-detail","message":"…"}],"files":["inbox/source-wanted-401988.json",…]}
//   실패: {"ok":false,"step":"list","message":"…"}  종료 코드 1
// 진행 상황은 표준 오류로 한 줄씩 낸다.
//
// 스크립트를 고친 판이 .agents/skills.local/<스킬>/scripts/ 에 있고 사람이 승인했으면 그쪽을 쓴다.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createHash } from 'node:crypto'
import { dataRoot, nowIso, abs } from '../src/core/store.ts'
import { writeInbox } from '../src/core/inbox.ts'
import { currentPrefsKey } from '../src/core/prefsKey.ts'
import { filterSeen } from '../src/core/seen.ts'
import { interleave, splitSearches } from '../src/core/listArgs.ts'
import { stepRun } from '../src/core/ops.ts'
import { listSkills } from '../src/core/skills.ts'
import { recordFailure } from '../src/core/heal.ts'
import { skillScript } from '../src/server/healApproval.ts'

const ROOT = process.cwd()
const sep = process.argv.indexOf('--')
const own = sep === -1 ? process.argv.slice(2) : process.argv.slice(2, sep)
const listArgs = sep === -1 ? [] : process.argv.slice(sep + 1)
const { values } = parseArgs({
  args: own,
  options: {
    skill: { type: 'string' },
    run: { type: 'string' },
    limit: { type: 'string', default: '30' },
    sort: { type: 'string', default: 'latest' },
    delay: { type: 'string', default: '3' },
  },
})

const fail = (step: string, message: string): never => {
  console.log(JSON.stringify({ ok: false, step, message }))
  process.exit(1)
}
const say = (line: string) => process.stderr.write(`collect  ${line}\n`)

const skillName = values.skill ?? fail('args', '--skill 이 필요합니다')
const runId = values.run ?? null
if (runId && !/^RUN-\d{8}-\d{6}(-\d+)?$/.test(runId)) fail('args', `실행 id 꼴이 아닙니다: ${runId}`)
const limit = Math.min(Math.max(Number(values.limit) || 30, 1), 50)
const sort = values.sort === 'popular' ? 'popular' : 'latest'
const delayMs = Math.max(Number(values.delay) || 3, 1) * 1000

const skill = listSkills(ROOT).find((x) => x.name === skillName) ?? fail('args', `스킬을 찾지 못했습니다: ${skillName}`)
if (skill.kind !== 'source') fail('args', `공고 조사 스킬(source-*)이 아닙니다: ${skillName}`)

// 사람이 승인한 고친 판이 있으면 그쪽, 아니면 원본(src/server/healApproval.ts)
function script(file: string): string {
  return skillScript(ROOT, skillName, `scripts/${file}`) ?? fail('args', `${skillName}에 scripts/${file}가 없습니다`)
}

// 정렬을 고를 수 있는 사이트(실제 화면에서 확인한 것). 나머지는 최신순만 읽는다
const SORTABLE = new Set(['source-wanted', 'source-jumpit'])
const sortUsed = sort === 'popular' && SORTABLE.has(skillName) ? 'popular' : 'latest'

function runNode(file: string, args: string[], timeoutMs: number): { json: unknown; raw: string; code: number | null } {
  const r = spawnSync(process.execPath, [file, ...args], { cwd: ROOT, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
  const raw = `${r.stdout ?? ''}`.trim()
  const last = raw.split('\n').filter((l) => l.trim().startsWith('{') || l.trim().startsWith('[')).pop() ?? ''
  let json: unknown = null
  try { json = JSON.parse(last) } catch { /* 아래에서 실패로 처리한다 */ }
  return { json, raw: raw || `${r.stderr ?? ''}`.trim(), code: r.status }
}

const root = dataRoot()
const progress = (note: string) => {
  if (!runId) return
  try { stepRun(root, runId, { phase: 'collect', skill: skillName, status: 'running', note }, 'system') } catch { /* 실행 기록이 없어도 수집은 한다 */ }
}

// 검색 인자: 명령줄에 주면 그것, 아니면 저장된 것(찾는 조건이 그대로일 때만)
function storedArgs(): string[] {
  const path = abs(root, 'sources.json')
  const conf = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { skills?: Record<string, { query?: { args: string[]; prefsKey: string } | null }> }) : null
  const q = conf?.skills?.[skillName]?.query ?? null
  const key = currentPrefsKey(root)
  if (!q || q.prefsKey !== key) {
    console.log(JSON.stringify({ ok: false, step: 'query', message: q ? '찾는 조건이 바뀌어 검색 인자를 다시 정해야 합니다' : '이 사이트의 검색 인자가 아직 없습니다' }))
    process.exit(2)
  }
  return q.args
}
const searchArgs = sep === -1 ? storedArgs() : listArgs

// 1. 목록
// 목록은 넉넉히(최대 50건) 읽고, 거른 뒤 새 공고를 limit 건까지 고른다
const LIST_MAX = 50
say(`${skill.label} 목록을 읽습니다(${sortUsed === 'popular' ? '인기순' : '최신순'}, 새 공고 ${limit}건까지)`)
progress(`목록 읽는 중`)
type ListItem = { url: string; title?: string; postingId?: string; id?: string }
function readList(args: string[], max: number): { items: ListItem[] } | { error: string; step: string } {
  const listOut = runNode(script('list.ts'), [...args, '--limit', String(max), ...(SORTABLE.has(skillName) ? ['--sort', sortUsed] : [])], 10 * 60_000)
  const lj = listOut.json as { ok?: boolean; step?: string; message?: string; items?: unknown } | unknown[] | null
  if (!lj) return { step: 'list', error: `목록 결과를 읽지 못했습니다: ${listOut.raw.slice(0, 300)}` }
  if (!Array.isArray(lj) && lj.ok === false) return { step: lj.step ?? 'list', error: `${lj.step ?? 'list'}: ${lj.message ?? ''}` }
  const items = Array.isArray(lj) ? lj : lj.items
  if (!Array.isArray(items)) return { step: 'list', error: '목록 결과에 공고 배열이 없습니다' }
  return { items: items.filter((x): x is ListItem => typeof (x as { url?: unknown } | null)?.url === 'string') }
}
// 검색어가 여럿이면 하나씩 차례로 검색하고, 목록 50건을 검색들이 나눠 쓴다
const searches = splitSearches(skillName, searchArgs)
const lists: ListItem[][] = []
const missed: { label: string; error: string }[] = []
for (const [i, q] of searches.entries()) {
  if (i > 0) await new Promise((r) => setTimeout(r, delayMs))
  if (q.label) say(`검색 ${i + 1}/${searches.length}: ${q.label}`)
  const r = readList(q.args, Math.ceil(LIST_MAX / searches.length))
  if ('items' in r) { lists.push(r.items); continue }
  if (r.step === 'blocked') { lists.length = 0; missed.splice(0, missed.length, { label: q.label, error: r.error }); break } // 자동 접근 확인 화면이면 상세도 열지 않고 멈춘다
  missed.push({ label: q.label, error: r.error })
}
if (lists.length === 0) {
  const m = missed[0]!.error
  progress(`목록을 읽지 못함: ${m.slice(0, 120)}`)
  // 검색 인자 문제(query)나 로그인 필요는 스크립트 고장이 아니다
  if (!/로그인|login/i.test(m)) recordFailure(ROOT, { skill: skillName, script: 'list.ts', kind: 'failed', step: 'list', message: m, input: JSON.stringify(searchArgs), runId, scriptPath: script('list.ts') })
  fail('list', m)
}
for (const x of missed) say(`검색 「${x.label}」 실패: ${x.error}`)
// 한 실행의 몫이 검색 수보다 적을 수 있다. 먼저 고를 검색을 날마다 돌려 뒤쪽 검색어도 차례가 오게 한다
const usable = interleave(lists, Math.floor(Date.now() / 86_400_000))

// 2. 이미 본 공고 거르기
const filtered = filterSeen(root, usable)
const known = filtered.known
const fresh = filtered.fresh.slice(0, limit)
const inJobvault = known.filter((k) => k.why === 'in-jobvault').length
const queued = known.filter((k) => k.why === 'queued').length
const skipped = known.length - inJobvault - queued
say(`목록 ${usable.length}건: 이미 있는 것 ${inJobvault}건, 판단 기다리는 것 ${queued}건, 전에 뺀 것 ${skipped}건, 새로 읽을 것 ${fresh.length}건`)

// 3. 상세
const files: string[] = []
const failed: { url: string; step: string; message: string }[] = []
for (const [i, it] of fresh.entries()) {
  progress(`목록 ${usable.length}건 중 이미 본 것 ${known.length}건, 새 공고 ${i + 1}/${fresh.length} 읽는 중`)
  say(`[${i + 1}/${fresh.length}] ${it.title ?? it.url}`)
  const d = runNode(script('detail.ts'), ['--url', it.url], 3 * 60_000)
  const dj = d.json as { ok?: boolean; step?: string; message?: string } | null
  if (!dj || dj.ok === false) {
    failed.push({ url: it.url, step: dj?.step ?? 'detail', message: (dj?.message ?? d.raw).slice(0, 300) })
  } else {
    const idPart = (it.postingId ?? it.id ?? createHash('sha1').update(it.url).digest('hex').slice(0, 10)).replace(/[^\w-]/g, '')
    files.push(writeInbox(root, `${skillName}-${idPart}.json`, { skill: skillName, site: skill.label, collectedAt: nowIso(), listItem: it, detail: dj }))
  }
  if (i < fresh.length - 1) await new Promise((r) => setTimeout(r, delayMs)) // 사람이 보는 속도로
}

// 오토힐링에 넘길 고장 신호: 상세가 여럿 실패했거나(30% 이상), 성공했는데 핵심 칸(본문, 주요 업무, 자격)이 비어 있는 것이 절반 이상
if (failed.length >= 2 && failed.length / Math.max(fresh.length, 1) >= 0.3) {
  recordFailure(ROOT, { skill: skillName, script: 'detail.ts', kind: 'failed', step: failed[0]!.step, message: `${fresh.length}건 중 ${failed.length}건 실패: ${failed[0]!.message}`, input: failed[0]!.url, runId, scriptPath: script('detail.ts') })
}
if (usable.length === 0) recordFailure(ROOT, { skill: skillName, script: 'list.ts', kind: 'degraded', step: 'list', message: '목록이 성공했지만 공고가 0건입니다(조건이 좁거나 화면이 바뀜)', input: JSON.stringify(searchArgs), runId, scriptPath: script('list.ts') })
{
  const thin = files.map((f) => JSON.parse(readFileSync(abs(root, f), 'utf8')) as { detail: Record<string, unknown>; listItem: { url: string } })
    .filter(({ detail: d }) => !d.title || !['mainTasks', 'requirements', 'body', 'sections', 'description'].some((k) => { const v = d[k]; return Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? Object.keys(v).length > 0 : typeof v === 'string' && v.trim().length > 20 }))
  if (files.length >= 3 && thin.length / files.length >= 0.5) {
    recordFailure(ROOT, { skill: skillName, script: 'detail.ts', kind: 'degraded', step: 'read-detail', message: `${files.length}건 중 ${thin.length}건이 제목이나 본문 칸이 비었습니다`, input: thin[0]!.listItem.url, runId, scriptPath: script('detail.ts') })
  }
}

const summary = `${searches.length > 1 ? `검색 ${searches.length}개, ` : ''}목록 ${usable.length}건, 이미 본 것 ${known.length}건, 새로 읽은 것 ${files.length}건${failed.length ? `, 못 읽은 것 ${failed.length}건` : ''}${missed.length ? `, 결과를 못 읽은 검색 ${missed.map((x) => `「${x.label}」`).join(' ')}` : ''}`
if (runId) { try { stepRun(root, runId, { phase: 'collect', skill: skillName, status: failed.length > 0 && files.length === 0 ? 'failed' : 'done', added: files.length, note: summary }, 'system') } catch { /* 없어도 된다 */ } }
say(summary)
console.log(JSON.stringify({
  ok: true, skill: skillName, site: skill.label, sort: sortUsed, listed: usable.length,
  known: { inJobvault, queued, skipped }, read: files.length, failed, files,
}))
