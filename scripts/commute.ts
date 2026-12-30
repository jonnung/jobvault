// 출퇴근 재기의 기계 단계. 에이전트 없이 ego lite로 네이버 지도 길찾기를 읽고(.agents/skills/commute/scripts/naver-route.ts),
// 실제 선로와 걷는 길 모양까지 붙여(route-shape.ts) 회사 파일에 쓴다.
//
//   node scripts/commute.ts --run RUN-… [--ids 회사id,회사id] [--detail] [--reshape]
//   node scripts/commute.ts --apply   재지 않고, 이미 잰 시간만 모든 공고의 적합도에 반영한다
//   세 곳씩 함께 잰다. 잰 시간이 찾는 조건의 한도를 넘으면 그 회사 공고의 적합도에 출퇴근 감점을 한 번 넣는다
//
// 기본은 시간만 빠르게 잰다(공고 업데이트). --detail 은 실제 선로와 걷는 길까지 그린다(회사 화면의 「경로 그리기」 버튼).
// --detail 인데 그 회사에 저장된 구간이 있고 아직 안 그렸으면 네이버를 건너뛰고 저장된 구간으로 모양만 그린다(--reshape 와 같은 길)
//
// 대상(--ids 가 없을 때): 공고 업데이트의 할 일 목록(jv todo update-jobs)의 commute. 주소는 있는데 시간이 없거나 출발지가 바뀐 회사
// 결과(표준 출력 한 줄 JSON): {"ok":true,"measured":[{"id":"…","minutes":52}],"failed":[{"id":"…","message":"…"}]}
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { dataRoot, abs } from '../src/core/store.ts'
import { stepRun, upsertCompany, patchSingle, loadJobs, applyCommute } from '../src/core/ops.ts'
import { computeTodo } from '../src/core/todo.ts'
import { commuteAddress } from '../src/shared/commute.ts'
import { recordFailure } from '../src/core/heal.ts'
import { skillScript } from '../src/server/healApproval.ts'

const ROOT = process.cwd()
const { values } = parseArgs({ options: { run: { type: 'string' }, ids: { type: 'string' }, reshape: { type: 'boolean' }, detail: { type: 'boolean' }, apply: { type: 'boolean' } } })
const root = dataRoot()
const runId = values.run ?? null
const say = (line: string) => process.stderr.write(`commute  ${line}\n`)
const progress = (note: string, status = 'running') => {
  if (!runId) return
  try { stepRun(root, runId, { phase: 'commute', skill: 'commute', status, note }, 'system') } catch { /* 실행 기록이 없어도 잰다 */ }
}

const prefsPath = abs(root, 'profile/preferences.json')
const prefs = existsSync(prefsPath) ? (JSON.parse(readFileSync(prefsPath, 'utf8')) as { commute?: { from: string; fromCoords: unknown; mode: 'transit' | 'car' } }) : null
if (!prefs?.commute?.from) {
  console.log(JSON.stringify({ ok: true, measured: [], failed: [], message: '찾는 조건에 출발지가 없습니다' }))
  process.exit(0)
}
const pc = prefs.commute
const from = pc.from
const mode = prefs.commute.mode ?? 'transit'

type Company = { id: string; name: string; address: { text: string | null; coords: { lat: number; lng: number } | null }; commute: { legs: Leg[]; minutes: number; from: string } | null }
const readCompany = (id: string): Company | null => {
  const p = abs(root, `companies/${id}.json`)
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as Company) : null
}
type Leg = Parameters<typeof import('../.agents/skills/commute/scripts/route-shape.ts').shapeLegs>[0][number]
const drawnAlready = (c: Company) => Boolean(c.commute?.legs.some((l) => (l.path?.length ?? 0) > 1))
// 저장된 구간으로 모양만 그릴 수 있나: 구간이 있고, 버스처럼 역 데이터로 못 찾는 정류장은 좌표가 이미 있어야 한다
const canReshape = (c: Company) => c.commute?.from === from && Boolean(c.commute.legs.length) && c.commute.legs.every((l) => l.mode === 'walk' || l.mode === 'subway' || (l.board?.coords && l.alight?.coords))

// 길찾기는 다시 하지 않고, 저장된 구간으로 선로와 걷는 길 모양만 다시 그린다(좌표가 빈 역도 다시 찾는다)
async function reshapeCompany(c: Company): Promise<void> {
  const { shapeLegs } = await import('../.agents/skills/commute/scripts/route-shape.ts')
  const fromCoords = (pc.fromCoords as { lat: number; lng: number } | null) ?? null
  const legs = await shapeLegs(c.commute!.legs, fromCoords, c.address.coords)
  upsertCompany(root, { id: c.id, name: c.name, commute: { ...c.commute!, legs } } as Parameters<typeof upsertCompany>[1], 'system')
}

// --reshape: 위 길만 모든 회사(또는 --ids)에 돌린다
if (values.reshape) {
  const { readdirSync } = await import('node:fs')
  const files = readdirSync(abs(root, 'companies')).filter((f) => f.endsWith('.json'))
  let n = 0
  for (const f of files) {
    const c = readCompany(f.replace(/\.json$/, ''))
    if (!c || (values.ids && !values.ids.split(',').includes(c.id))) continue
    if (!c.commute?.legs.length) continue
    say(`${c.name} 모양 다시 그리기`)
    await reshapeCompany(c)
    n++
  }
  console.log(JSON.stringify({ ok: true, reshaped: n }))
  process.exit(0)
}

if (values.apply) {
  const applied = [...new Set(loadJobs(root).map((j) => j.companyId))].flatMap((id) => applyCommute(root, id, 'system'))
  console.log(JSON.stringify({ ok: true, applied }))
  process.exit(0)
}

// 출발지 좌표는 출발지 이름과 짝이 맞을 때만 쓴다(출발지를 바꾸고 좌표는 그대로인 경우를 막는다). 짝은 .cache/commute-origin.json 에 남긴다
const originFile = join(ROOT, '.cache', 'commute-origin.json')
const readOrigin = (): { root: string; from: string; coords: { lat: number; lng: number } } | null => {
  try { return existsSync(originFile) ? JSON.parse(readFileSync(originFile, 'utf8')) : null } catch { return null }
}
const origin = readOrigin()
let originSaved = false
const knownFrom = origin && origin.root === root && origin.from === from ? origin.coords : null

const ids = values.ids ? values.ids.split(',').map((x) => x.trim()).filter(Boolean) : null
const targets = ids
  ? ids.map((id) => JSON.parse(readFileSync(abs(root, `companies/${id}.json`), 'utf8')) as { id: string; name: string; address: { text: string | null } })
    .flatMap((c) => {
      const address = commuteAddress(c.address.text, loadJobs(root).filter((j) => j.companyId === c.id && j.mergedInto === null).map((j) => j.location.text))
      return address ? [{ id: c.id, name: c.name, address }] : []
    })
  : computeTodo(root, ROOT, 'update-jobs').commute

if (targets.length === 0) {
  progress('잴 회사가 없습니다', 'done')
  console.log(JSON.stringify({ ok: true, measured: [], failed: [] }))
  process.exit(0)
}

function script(): string {
  return skillScript(ROOT, 'commute', 'scripts/naver-route.ts') ?? join(ROOT, '.agents', 'skills', 'commute', 'scripts', 'naver-route.ts')
}

say(`회사 ${targets.length}곳의 출퇴근을 잽니다(${from}에서, 세 곳씩 함께)`)
const measured: { id: string; minutes: number }[] = []
const failed: { id: string; message: string }[] = []
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' })
const { spawn } = await import('node:child_process')
const route = (t: { id: string; address: string }) => new Promise<Record<string, unknown> | null>((resolve) => {
  const known = readCompany(t.id)?.address
  const toCoords = known?.text === t.address ? known.coords : null // 공고의 근무지로 재면 회사 좌표를 쓰지 않는다
  const coordArgs = [...(knownFrom ? ['--from-coords', `${knownFrom.lat},${knownFrom.lng}`] : []), ...(toCoords ? ['--to-coords', `${toCoords.lat},${toCoords.lng}`] : [])]
  const child = spawn(process.execPath, [script(), '--from', from, '--to', t.address, '--mode', mode, ...(values.detail ? ['--detail'] : []), ...coordArgs], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] })
  let out = ''
  const kill = setTimeout(() => child.kill(), 8 * 60_000)
  child.stdout.on('data', (d: Buffer) => { out += d.toString() })
  child.on('close', () => {
    clearTimeout(kill)
    const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop() ?? ''
    try { resolve(JSON.parse(last) as Record<string, unknown>) } catch { resolve(null) }
  })
  child.on('error', () => { clearTimeout(kill); resolve(null) })
})
let done = 0
const one = async (t: (typeof targets)[number]) => {
  // 「경로 그리기」: 저장된 구간이 있고 아직 안 그렸으면 네이버를 건너뛰고 모양만 그린다
  const saved = values.detail ? readCompany(t.id) : null
  if (saved && canReshape(saved) && !drawnAlready(saved)) {
    try {
      await reshapeCompany(saved)
      measured.push({ id: t.id, minutes: saved.commute!.minutes })
      done++
      progress(`${targets.length}곳 중 ${done}곳: ${t.name}`)
      say(`[${done}/${targets.length}] ${t.name} 저장된 구간으로 모양만 그림`)
      return
    } catch (e) { say(`${t.name} 모양만 그리기 실패, 처음부터 잽니다: ${(e as Error).message}`) }
  }
  const res = await route(t)
  done++
  progress(`${targets.length}곳 중 ${done}곳: ${t.name}`)
  say(`[${done}/${targets.length}] ${t.name}${res?.ok === true ? ` ${res.minutes}분` : ' 실패'}`)
  if (!res || res.ok !== true) {
    failed.push({ id: t.id, message: String(res?.message ?? '결과를 읽지 못했습니다').slice(0, 200) })
    return
  }
  try {
    upsertCompany(root, {
      id: t.id, name: t.name,
      address: { text: t.address, coords: res.toCoords ?? null },
      commute: { minutes: res.minutes, route: res.route, via: 'naver', mode, from, basis: '검색한 시각 출발', measuredAt: today, legs: res.legs ?? [], url: res.url ?? null },
    }, 'system')
    if (res.fromCoords && !knownFrom && !originSaved) {
      originSaved = true
      // 출발지를 새로 찾았다. 설정에 저장된 좌표가 다른 출발지의 것일 수 있으니 이번 것으로 바꾼다
      patchSingle(root, 'preferences', { commute: { ...pc, fromCoords: res.fromCoords } }, 'system')
      pc.fromCoords = res.fromCoords
      mkdirSync(join(ROOT, '.cache'), { recursive: true })
      writeFileSync(originFile, JSON.stringify({ root, from, coords: res.fromCoords }))
    }
    measured.push({ id: t.id, minutes: Number(res.minutes) })
    applyCommute(root, t.id, 'system') // 한도를 넘으면 그 회사 공고의 적합도를 깎는다(src/shared/commute.ts)
  } catch (e) {
    failed.push({ id: t.id, message: (e as Error).message.slice(0, 200) })
  }
}

// 세 곳씩 함께 잰다. 브라우저 작업 공간이 한꺼번에 열리며 엉키지 않게 시작을 2초씩 벌리고,
// 함께 재다 실패한 곳은 끝에 한 곳씩 한 번 더 잰다
const queue = [...targets]
await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async (_, w) => {
  await new Promise((r) => setTimeout(r, w * 2000))
  for (let t = queue.shift(); t; t = queue.shift()) await one(t)
}))
const retry = targets.filter((t) => failed.some((f) => f.id === t.id))
for (const t of retry) {
  failed.splice(failed.findIndex((f) => f.id === t.id), 1)
  done--
  await one(t)
}
if (failed.length >= 2 && failed.length / targets.length >= 0.3) {
  const t = targets.find((x) => x.id === failed[0]!.id)
  recordFailure(ROOT, { skill: 'commute', script: 'naver-route.ts', kind: 'failed', step: 'route', message: `${targets.length}곳 중 ${failed.length}곳 실패: ${failed[0]!.message}`, input: t ? JSON.stringify({ from, to: t.address, mode }) : null, runId, scriptPath: script() })
}
const summary = `${measured.length}곳 잼${failed.length ? `, 못 잰 곳 ${failed.length}곳` : ''}`
progress(summary, measured.length === 0 && failed.length > 0 ? 'failed' : 'done')
say(summary)
console.log(JSON.stringify({ ok: true, measured, failed }))
