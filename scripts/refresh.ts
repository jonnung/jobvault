// 공고 최신화: 내 공고의 열린 출처마다 사이트 상세 스크립트를 다시 돌려 마감, 마감일, 바뀐 칸을 남긴다. 에이전트 없이 ego lite로 돈다.
//
//   node scripts/refresh.ts --run RUN-… [--ids J-0001,J-0002] [--delay 3]
//
// 대상(--ids 가 없을 때): 합쳐지지 않았고, 제외하지 않았고, 열린 출처가 하나라도 있는 공고. 관심, 지원 중, 마감 임박, 확인한 지 오래된 순으로 설정한 한도(updateLimit)까지
// 처음 읽는 출처는 지문만 남긴다(바뀜 표시 없음). 다음부터 지문이 다르면 공고의 change에 바뀐 칸이 쌓이고 화면에 UP이 붙는다.
//
// 결과(표준 출력 한 줄 JSON):
//   {"ok":true,"checked":12,"changed":[{"id":"J-0003","fields":["마감일"]}],"closed":["J-0007"],"first":5,"failed":[{"id":"J-0002","url":"…","message":"…"}]}
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { dataRoot } from '../src/core/store.ts'
import { applyCheck, fillCompanyAddress, stepRun, recordCheckFailure } from '../src/core/ops.ts'
import { refreshTargets } from '../src/core/refreshTargets.ts'
import { addressOf, fingerprint, deadlineOf, isClosed } from '../src/core/refresh.ts'
import { recordFailure } from '../src/core/heal.ts'
import { skillScript } from '../src/server/healApproval.ts'

const ROOT = process.cwd()
const { values } = parseArgs({ options: { run: { type: 'string' }, ids: { type: 'string' }, delay: { type: 'string', default: '3' } } })
const fail = (message: string): never => {
  console.log(JSON.stringify({ ok: false, message }))
  process.exit(1)
}
const say = (line: string) => process.stderr.write(`refresh  ${line}\n`)

const runId = values.run ?? null
const delayMs = Math.max(Number(values.delay) || 3, 1) * 1000
const root = dataRoot()
const STEP = 'jobs'
const progress = (note: string, status = 'running') => {
  if (!runId) return
  try { stepRun(root, runId, { phase: 'refresh', skill: STEP, status, note }, 'system') } catch { /* 실행 기록이 없어도 최신화는 한다 */ }
}

// 사람이 승인한 고친 판이 있으면 그쪽, 아니면 원본(src/server/healApproval.ts)
function script(skill: string): string | null {
  return skillScript(ROOT, skill, 'scripts/detail.ts')
}

const attempted = new Map<string, number>()
const ids = values.ids ? values.ids.split(',').map((x) => x.trim()).filter(Boolean) : null
const { targets } = refreshTargets(root, ids)
const jobs = [...new Set(targets.map((t) => t.job.id))]
if (targets.length === 0) {
  progress('다시 읽을 공고가 없습니다', 'done')
  console.log(JSON.stringify({ ok: true, checked: 0, changed: [], closed: [], first: 0, failed: [] }))
  process.exit(0)
}

say(`공고 ${jobs.length}건, 출처 ${targets.length}곳을 다시 읽습니다`)
const changed: { id: string; fields: string[] }[] = []
const closed: string[] = []
const failed: { id: string; url: string; message: string; skill?: string }[] = []
let first = 0
for (const [i, { job, src }] of targets.entries()) {
  progress(`${targets.length}곳 중 ${i + 1}번째: ${job.title}`)
  say(`[${i + 1}/${targets.length}] ${job.title} (${src.site})`)
  const file = script(src.skill)
  attempted.set(src.skill, (attempted.get(src.skill) ?? 0) + 1)
  if (!file) {
    failed.push({ id: job.id, url: src.url, message: `${src.skill}에 상세 스크립트가 없습니다` })
    continue
  }
  const r = spawnSync(process.execPath, [file, '--url', src.url], { cwd: ROOT, encoding: 'utf8', timeout: 3 * 60_000, maxBuffer: 32 * 1024 * 1024 })
  const last = `${r.stdout ?? ''}`.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? ''
  let detail: Record<string, unknown> | null = null
  try { detail = JSON.parse(last) as Record<string, unknown> } catch { /* 아래에서 실패로 */ }
  if (!detail || detail.ok === false) {
    // 한 번 못 읽은 것은 마감으로 보지 않는다(사이트가 늦거나 화면이 바뀐 것일 수 있다). 두 번 연달아면 내려간 공고로 본다
    failed.push({ id: job.id, url: src.url, skill: src.skill, message: String(detail?.message ?? (r.stderr || '결과를 읽지 못했습니다')).slice(0, 300) })
    if (recordCheckFailure(root, job.id, src.url, 'system').closedNow) closed.push(job.id)
  } else {
    const res = applyCheck(root, job.id, { url: src.url, fingerprint: fingerprint(detail), open: !isClosed(detail), deadline: deadlineOf(detail) }, 'system')
    // 회사 주소가 비어 있으면 공고의 근무지로 채운다. 이어서 도는 출퇴근 재기가 이 주소를 쓴다
    fillCompanyAddress(root, job.companyId, addressOf(detail), 'system')
    if (res.first) first++
    if (res.closedNow) closed.push(job.id)
    if (res.changed.length > 0) changed.push({ id: job.id, fields: res.changed })
  }
  if (i < targets.length - 1) await new Promise((r2) => setTimeout(r2, delayMs))
}

// 오토힐링에 넘길 고장 신호: 한 사이트에서 다시 읽기가 여럿(30% 이상) 실패. 공고 하나가 내려간 것은 고장이 아니다
for (const [skill, n] of attempted) {
  const fs = failed.filter((f) => f.skill === skill)
  if (fs.length >= 2 && fs.length / n >= 0.3) recordFailure(ROOT, { skill, script: 'detail.ts', kind: 'failed', step: 'refresh', message: `${n}건 중 ${fs.length}건 실패: ${fs[0]!.message}`, input: fs[0]!.url, runId, scriptPath: script(skill) ?? '' })
}
const summary = `${targets.length - failed.length}곳 다시 읽음, 바뀐 공고 ${changed.length}건, 마감 ${closed.length}건${failed.length ? `, 못 읽음 ${failed.length}곳` : ''}`
progress(summary, failed.length === targets.length ? 'failed' : 'done')
say(summary)
console.log(JSON.stringify({ ok: true, checked: targets.length - failed.length, changed, closed, first, failed }))
