// jv가 데이터를 바꾸는 모든 길. 쓰기 전에 규격으로 검사하고, 틀리면 쓰지 않는다.
import { migrateLegacySeen } from './seenStore.ts'
import { existsSync, readdirSync, mkdirSync, writeFileSync, copyFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import * as s from '../shared/schema/index.ts'
import { abs, readJson, writeJsonAtomic, withLock, nowIso } from './store.ts'
import { normalizeUrl, sameTitle as sameJobTitle, similarTitles } from './normalize.ts'
import { changedLabels, fingerprint } from './refresh.ts'
import { removeFromInbox, inboxDetail } from './inbox.ts'
import { listArgsProblem } from './listArgs.ts'
import { isNew, isUp } from '../shared/jobState.ts'
import { fitWithCommute, isRegionOnly, isStreetAddress } from '../shared/commute.ts'

export class ValidationError extends Error {
  readonly issues: { path: string; message: string }[]
  constructor(what: string, issues: { path: string; message: string }[]) {
    super(`${what}: 규격에 맞지 않아 쓰지 않았습니다`)
    this.issues = issues
  }
}

function validate<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value)
  if (!r.success) {
    throw new ValidationError(what, r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })))
  }
  return r.data
}

function nextNumber(root: string, dir: string, re: RegExp): number {
  const p = join(root, dir)
  if (!existsSync(p)) return 1
  const nums = readdirSync(p).map((f) => re.exec(f)?.[1]).filter((x): x is string => x !== undefined).map(Number)
  return nums.length === 0 ? 1 : Math.max(...nums) + 1
}

const pad4 = (n: number) => String(n).padStart(4, '0')

function stamp(by: string) {
  const t = nowIso()
  return { schemaVersion: s.SCHEMA_VERSION, createdAt: t, updatedAt: t, updatedBy: by }
}

function touch<T extends { updatedAt: string; updatedBy: string }>(value: T, by: string): T {
  return { ...value, updatedAt: nowIso(), updatedBy: by }
}

// fit의 scoredAt은 서버가 찍는다(에이전트가 준 값은 무시한다). fit을 저장할 때마다 지금 시각으로 덮는다.
// 점수가 같아도 다시 매긴 것이므로 시각은 새로 찍어야 한다(그래야 다시 매기기 뒤에 「낡음」이 사라진다)
function restampFit<T extends { fit: s.Job['fit'] }>(next: T, t: string): T {
  const f = next.fit
  return f ? { ...next, fit: { ...f, scoredAt: t } } : next
}

// 적합도에 출퇴근을 반영한다. 누가 매겼든(모델, 하네스, 대화) 저장할 때 여기서 한 번 깎는다.
// 출발지를 정하지 않았거나 원격 공고면 그대로 둔다
function commuteFit<T extends { fit: s.Job['fit']; companyId: string; remote: s.Job['remote'] }>(root: string, next: T): T {
  if (!next.fit || next.remote === 'remote') return next
  const prefsPath = abs(root, 'profile/preferences.json')
  const prefs = existsSync(prefsPath) ? s.preferences.safeParse(readJson(prefsPath)) : null
  const conf = prefs?.success ? prefs.data.commute : null
  if (!conf?.from) return next
  const companyPath = abs(root, `companies/${next.companyId}.json`)
  const company = existsSync(companyPath) ? s.company.safeParse(readJson(companyPath)) : null
  const known = company?.success ? company.data.commute : null
  return { ...next, fit: fitWithCommute(next.fit, known && known.from === conf.from ? known.minutes : null, conf.maxMinutes) }
}

// 패치는 맨 위 필드 단위로 덮는다. 메타와 id는 바꿀 수 없다
const LOCKED = new Set(['schemaVersion', 'createdAt', 'updatedAt', 'updatedBy', 'id'])
function applyPatch<T extends object>(current: T, patch: Record<string, unknown>): T {
  const bad = Object.keys(patch).filter((k) => LOCKED.has(k))
  if (bad.length > 0) throw new ValidationError('패치', bad.map((k) => ({ path: k, message: '이 필드는 바꿀 수 없습니다' })))
  return { ...current, ...patch }
}

const patchSchema = z.record(z.string(), z.unknown())

// ---------------------------------------------------------------- 회사

export const companyInput = z.object({
  id: s.companyId,
  name: s.nonEmpty,
}).catchall(z.unknown())

const emptyVerdict = { value: 'unknown' as const, why: '', sourceUrls: [] as string[] }

export function upsertCompany(root: string, input: unknown, by: string): { action: 'created' | 'updated'; id: string } {
  const head = validate(companyInput, input, '회사 입력')
  if ('research' in head) {
    throw new ValidationError('회사 입력', [{ path: 'research', message: '소스별 조사 기록은 jv company research 로 하나씩 씁니다(통째로 덮지 않게)' }])
  }
  return withLock(root, () => {
    const path = abs(root, `companies/${head.id}.json`)
    if (existsSync(path)) {
      const current = validate(s.company, readJson(path), `companies/${head.id}.json`)
      const { id: _id, ...rest } = head
      const next = touch(applyPatch(current, rest), by)
      writeJsonAtomic(path, validate(s.company, next, '회사'))
      return { action: 'updated' as const, id: head.id }
    }
    const fresh = {
      ...stamp(by),
      aliases: [], homepage: null, industry: [], size: { employees: null, asOf: null }, funding: null, founded: null,
      address: { text: null, coords: null }, summary: '',
      verdicts: { growth: emptyVerdict, reputation: emptyVerdict, benefits: emptyVerdict },
      benefits: [], pros: [], cons: [], askInInterview: [], commute: null, sources: [], researchedAt: null, research: {},
      ...head,
    }
    writeJsonAtomic(path, validate(s.company, fresh, '회사'))
    return { action: 'created' as const, id: head.id }
  })
}

// 공고에서 읽은 자세한 주소로 회사의 빈 주소를 채운다. 이미 자세한 주소가 있으면 건드리지 않는다
export function fillCompanyAddress(root: string, id: string, text: string | null, by: string): boolean {
  if (!isStreetAddress(text)) return false
  return withLock(root, () => {
    const path = abs(root, `companies/${validate(s.companyId, id, '회사 id')}.json`)
    if (!existsSync(path)) return false
    const current = validate(s.company, readJson(path), `companies/${id}.json`)
    const had = current.address.text?.trim() ?? ''
    if (had !== '' && !isRegionOnly(had)) return false
    writeJsonAtomic(path, validate(s.company, touch({ ...current, address: { text: text!.trim(), coords: null }, commute: null }, by), '회사'))
    return true
  })
}

// 출퇴근을 잰 뒤 그 회사 공고의 적합도에 반영한다. 다시 매긴 것이 아니므로 scoredAt은 그대로 둔다
export function applyCommute(root: string, companyId: string, by: string): string[] {
  return withLock(root, () => {
    const done: string[] = []
    for (const job of loadJobs(root)) {
      if (job.companyId !== companyId || !job.fit || job.mergedInto !== null) continue
      const next = commuteFit(root, job)
      if (isDeepStrictEqual(next.fit, job.fit)) continue
      writeJsonAtomic(abs(root, `jobs/${job.id}.json`), validate(s.job, touch(next, by), '공고'))
      done.push(job.id)
    }
    return done
  })
}

// ---------------------------------------------------------------- 공고

export const jobInput = z.strictObject({
  title: s.nonEmpty,
  companyId: s.companyId,
  companyName: z.string().optional(), // 회사 파일이 없으면 이 이름으로 만든다
  source: z.strictObject({
    skill: s.skillName,
    site: s.nonEmpty,
    url: s.webUrl,
    postingId: z.preprocess(s.blankToNull, z.string().nullable().default(null)),
  }),
  employmentType: s.job.shape.employmentType.default('unknown'),
  experience: s.job.shape.experience.default({ min: null, max: null, any: false, newGradOk: false }),
  location: s.job.shape.location.default({ text: '', coords: null }),
  remote: s.job.shape.remote.default('unknown'),
  salaryText: z.string().nullable().default(null),
  stack: z.array(s.nonEmpty).default([]),
  summary: z.string().default(''),
  duties: z.array(s.nonEmpty).default([]),
  hiring: s.job.shape.hiring,
  requirements: z.array(s.nonEmpty).default([]),
  preferred: z.array(s.nonEmpty).default([]),
  deadline: s.job.shape.deadline.default({ date: null, rolling: false }),
  fit: s.fit.nullable().default(null),
  runId: s.runId.nullable().default(null),
})

export type AddJobResult = {
  action: 'created' | 'source-added' | 'seen' | 'created-possible-duplicate'
  id: string
  duplicates?: string[]
}

export function loadJobs(root: string): s.Job[] {
  const dir = join(root, 'jobs')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => /^J-\d{4,}\.json$/.test(f))
    .map((f) => validate(s.job, readJson(join(dir, f)), `jobs/${f}`))
}

export function addJob(root: string, input: unknown, by: string): AddJobResult {
  const result = addJobInner(root, input, by)
  // 대기열에 있던 공고면 판단이 끝났으니 지운다
  removeFromInbox(root, (input as { source: { url: string } }).source.url)
  return result
}

function addJobInner(root: string, input: unknown, by: string): AddJobResult {
  const inp = validate(jobInput, input, '공고 입력')
  if (!existsSync(abs(root, `companies/${inp.companyId}.json`))) {
    if (!inp.companyName) {
      throw new ValidationError('공고 입력', [{ path: 'companyId', message: `회사 ${inp.companyId}가 없습니다. companyName을 함께 주거나 jv company upsert로 먼저 만드세요` }])
    }
    upsertCompany(root, { id: inp.companyId, name: inp.companyName }, by)
  }

  return withLock(root, () => {
    const t = nowIso()
    const jobs = loadJobs(root).filter((j) => j.mergedInto === null)
    const key = normalizeUrl(inp.source.url)
    const pid = inp.source.postingId
    // 같은 원문: 주소가 같거나, 같은 회사에서 같은 스킬이 준 공고 번호가 같다.
    // 회사 채용 사이트처럼 한 스킬이 여러 회사를 읽으면 공고 번호가 회사끼리 겹칠 수 있다
    const sameSource = (j: s.Job, src: s.JobSource) =>
      normalizeUrl(src.url) === key ||
      (pid !== null && j.companyId === inp.companyId && src.skill === inp.source.skill && src.postingId === pid)

    // 1. 같은 원문 → 이미 있는 공고. 마지막 확인 시각만 고친다
    const seen = jobs.find((j) => j.sources.some((src) => sameSource(j, src)))
    if (seen) {
      const next = touch({ ...seen, sources: seen.sources.map((src) => (sameSource(seen, src) ? { ...src, lastSeenAt: t, open: true } : src)) }, by)
      writeJsonAtomic(abs(root, `jobs/${seen.id}.json`), validate(s.job, next, '공고'))
      return { action: 'seen' as const, id: seen.id }
    }

    // 수집기가 읽어 둔 상세가 있으면 그 내용의 지문을 첫 기준으로 남긴다. 그래야 첫 공고 업데이트부터 바뀐 곳을 알아본다
    const read = inboxDetail(root, inp.source.url)
    const newSource: s.JobSource = { ...inp.source, foundAt: t, lastSeenAt: t, open: true, checkedAt: read ? (read.collectedAt || t) : null, fingerprint: read ? fingerprint(read.detail) : null, failures: 0 }
    const sameCompany = jobs.filter((j) => j.companyId === inp.companyId)
    const companyName = (readJson(abs(root, `companies/${inp.companyId}.json`)) as { name?: string }).name ?? ''

    // 2. 같은 회사, 같은 직무명 → 출처만 더한다
    const sameTitle = sameCompany.find((j) => sameJobTitle(j.title, inp.title, companyName))
    if (sameTitle) {
      const merged = {
        ...sameTitle,
        sources: [...sameTitle.sources, newSource],
        // 비어 있던 칸만 새 출처의 내용으로 채운다
        summary: sameTitle.summary || inp.summary,
        duties: sameTitle.duties && sameTitle.duties.length > 0 ? sameTitle.duties : inp.duties,
        hiring: sameTitle.hiring && sameTitle.hiring.steps.length + sameTitle.hiring.notes.length > 0 ? sameTitle.hiring : inp.hiring ?? sameTitle.hiring,
        salaryText: sameTitle.salaryText ?? inp.salaryText,
        stack: sameTitle.stack.length > 0 ? sameTitle.stack : inp.stack,
        requirements: sameTitle.requirements.length > 0 ? sameTitle.requirements : inp.requirements,
        preferred: sameTitle.preferred.length > 0 ? sameTitle.preferred : inp.preferred,
        deadline: earlierDeadline(sameTitle.deadline, inp.deadline),
      }
      writeJsonAtomic(abs(root, `jobs/${sameTitle.id}.json`), validate(s.job, touch(merged, by), '공고'))
      return { action: 'source-added' as const, id: sameTitle.id }
    }

    // 3. 같은 회사, 비슷한 직무명 → 새로 만들되 중복 후보로 표시한다. 합칠지는 사람이 정한다
    const similar = sameCompany.filter((j) => similarTitles(j.title, inp.title, companyName)).map((j) => j.id)
    const id = `J-${pad4(nextNumber(root, 'jobs', /^J-(\d{4,})\.json$/))}`
    const { companyName: _n, source: _s, ...fields } = inp
    const fresh = commuteFit(root, restampFit({
      ...stamp(by),
      id,
      ...fields,
      sources: [newSource],
      triage: 'new' as const,
      note: '',
      possibleDuplicateOf: similar,
      mergedInto: null,
      viewedAt: null,
      change: null,
    }, t))
    writeJsonAtomic(abs(root, `jobs/${id}.json`), validate(s.job, fresh, '공고'))
    return similar.length > 0
      ? { action: 'created-possible-duplicate' as const, id, duplicates: similar }
      : { action: 'created' as const, id }
  })
}

function earlierDeadline(a: s.Job['deadline'], b: s.Job['deadline']): s.Job['deadline'] {
  if (a.date && b.date) return { date: a.date < b.date ? a.date : b.date, rolling: false }
  if (a.date) return a
  if (b.date) return b
  return { date: null, rolling: a.rolling || b.rolling }
}

export function setJob(root: string, id: string, patch: unknown, by: string): void {
  const p = validate(patchSchema, patch, '공고 패치')
  withLock(root, () => {
    const path = abs(root, `jobs/${validate(s.jobId, id, '공고 id')}.json`)
    if (!existsSync(path)) throw new ValidationError('공고', [{ path: 'id', message: `공고 ${id}가 없습니다` }])
    const current = validate(s.job, readJson(path), `jobs/${id}.json`)
    const patched = applyPatch(current, p)
    const next = validate(s.job, touch(Object.hasOwn(p, 'fit') ? commuteFit(root, restampFit(patched, nowIso())) : patched, by), '공고')
    if (next.mergedInto !== null && next.mergedInto !== current.mergedInto) assertMergeTarget(root, id, next.mergedInto)
    writeJsonAtomic(path, next)
  })
}

// id를 target에 합쳐진 공고로 둘 수 있는가. 합치기 사슬(합쳐진 공고를 가리키는 mergedInto)과 자기 참조를 막는다
function assertMergeTarget(root: string, id: string, target: string): void {
  const fail = (message: string) => { throw new ValidationError('합치기', [{ path: 'mergedInto', message }]) }
  if (target === id) fail('공고를 자기 자신에게 합칠 수 없습니다')
  const tp = abs(root, `jobs/${validate(s.jobId, target, '공고 id')}.json`)
  if (!existsSync(tp)) fail(`합칠 대상 공고 ${target}가 없습니다`)
  const t = validate(s.job, readJson(tp), `jobs/${target}.json`)
  if (t.mergedInto !== null) fail(`${target}는 이미 ${t.mergedInto}에 합쳐졌습니다. ${t.mergedInto}에 합쳐 주세요`)
  const children = loadJobs(root).filter((j) => j.mergedInto === id).map((j) => j.id)
  if (children.length > 0) fail(`${id}에 합쳐진 공고(${children.join(', ')})가 있습니다. jv job merge ${target} ${id} 로 합치면 함께 옮겨집니다`)
}

const TRIAGE_RANK = { new: 0, skipped: 1, later: 2, interested: 3 } as const

// 같은 주소(정규화)의 출처는 처음 것 하나만 남긴다
function uniqueSources(list: s.JobSource[]): s.JobSource[] {
  const seen = new Set<string>()
  return list.filter((x) => {
    const k = normalizeUrl(x.url)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

// absorb를 keep에 합친다. absorb 파일은 mergedInto만 남기고 그대로 둔다(지원 기록의 공고 id가 깨지지 않게).
// 다른 공고의 중복 후보와 mergedInto가 absorb를 가리키면 keep으로 옮긴다
export function mergeJobs(root: string, keepId: string, absorbId: string, by: string): void {
  if (keepId === absorbId) throw new ValidationError('합치기', [{ path: '', message: '같은 공고끼리는 합칠 수 없습니다' }])
  withLock(root, () => {
    const kp = abs(root, `jobs/${validate(s.jobId, keepId, '공고 id')}.json`)
    const ap = abs(root, `jobs/${validate(s.jobId, absorbId, '공고 id')}.json`)
    if (!existsSync(kp) || !existsSync(ap)) throw new ValidationError('합치기', [{ path: '', message: '두 공고 중 없는 것이 있습니다' }])
    const keep = validate(s.job, readJson(kp), keepId)
    const absorb = validate(s.job, readJson(ap), absorbId)
    if (keep.mergedInto !== null) throw new ValidationError('합치기', [{ path: 'mergedInto', message: `남길 공고 ${keepId}는 이미 ${keep.mergedInto}에 합쳐졌습니다. ${keep.mergedInto}에 합쳐 주세요` }])
    if (absorb.mergedInto !== null) throw new ValidationError('합치기', [{ path: 'mergedInto', message: `${absorbId}는 이미 ${absorb.mergedInto}에 합쳐졌습니다` }])
    const sources = uniqueSources([...keep.sources, ...absorb.sources])
    const triage = TRIAGE_RANK[absorb.triage] > TRIAGE_RANK[keep.triage] ? absorb.triage : keep.triage
    const note = [keep.note, absorb.note].filter((n) => n.trim().length > 0).join('\n')
    const fit = keep.fit && absorb.fit ? (keep.fit.score >= absorb.fit.score ? keep.fit : absorb.fit) : (keep.fit ?? absorb.fit)
    // 흡수된 id를 남길 id로 바꾼다. 자기 자신을 가리키게 되면 빼고, 겹치면 하나만 남긴다
    const repoint = (selfId: string, list: string[]) =>
      [...new Set(list.map((x) => (x === absorbId ? keepId : x)))].filter((x) => x !== selfId && x !== absorbId)
    const nextKeep = touch({
      ...keep, sources, triage, note, fit,
      deadline: earlierDeadline(keep.deadline, absorb.deadline),
      possibleDuplicateOf: repoint(keepId, [...keep.possibleDuplicateOf, ...absorb.possibleDuplicateOf]),
    }, by)
    const nextAbsorb = touch({ ...absorb, mergedInto: keepId, possibleDuplicateOf: [] }, by)
    writeJsonAtomic(kp, validate(s.job, nextKeep, '공고'))
    writeJsonAtomic(ap, validate(s.job, nextAbsorb, '공고'))

    for (const other of loadJobs(root)) {
      if (other.id === keepId || other.id === absorbId) continue
      const mergedInto = other.mergedInto === absorbId ? keepId : other.mergedInto
      const possibleDuplicateOf = repoint(other.id, other.possibleDuplicateOf)
      const same = mergedInto === other.mergedInto && possibleDuplicateOf.length === other.possibleDuplicateOf.length && possibleDuplicateOf.every((x, i) => x === other.possibleDuplicateOf[i])
      if (same) continue
      writeJsonAtomic(abs(root, `jobs/${other.id}.json`), validate(s.job, touch({ ...other, mergedInto, possibleDuplicateOf }, by), '공고'))
    }

    // 흡수된 공고를 가리키던 지원 기록은 남은 공고로 옮긴다
    const adir = join(root, 'applications')
    if (existsSync(adir)) {
      for (const f of readdirSync(adir).filter((x) => /^A-\d{4,}\.json$/.test(x))) {
        const p = join(adir, f)
        const app = validate(s.application, readJson(p), `applications/${f}`)
        if (app.jobId === absorbId) writeJsonAtomic(p, validate(s.application, touch({ ...app, jobId: keepId }, by), '지원'))
      }
    }
  })
}

// ---------------------------------------------------------------- 지원

export const applicationInput = z.object({
  companyId: s.companyId,
  title: s.nonEmpty,
  // 회사가 아직 없을 때(추천, 리크루터 제안처럼 공고 없이 들어간 지원) 이 이름으로 회사를 만든다. 기록에는 남기지 않는다
  companyName: z.string().optional(),
}).catchall(z.unknown())

export type AddApplicationResult = { id: string; action: 'created' | 'existing' }

// 같은 공고에 끝나지 않은(결과가 없는) 지원 기록이 이미 있으면 새로 만들지 않고 그 기록을 돌려준다.
// 지원하기 버튼을 두 번 눌러도, 에이전트가 같은 공고로 다시 불러도 기록이 하나다
export function addApplication(root: string, input: unknown, by: string): AddApplicationResult {
  const { companyName, ...head } = validate(applicationInput, input, '지원 입력')
  const jobId = typeof head.jobId === 'string' ? head.jobId : null
  if (!existsSync(abs(root, `companies/${head.companyId}.json`))) {
    if (!companyName?.trim()) {
      throw new ValidationError('지원 입력', [{ path: 'companyId', message: `회사 ${head.companyId}가 없습니다. companyName을 함께 주거나 jv company upsert로 먼저 만드세요` }])
    }
    upsertCompany(root, { id: head.companyId, name: companyName.trim() }, by)
  }
  return withLock(root, () => {
    if (jobId !== null) {
      const open = loadApplications(root).find((a) => a.jobId === jobId && a.result === null && a.stage !== 'closed')
      if (open) return { id: open.id, action: 'existing' as const }
    }
    const id = `A-${pad4(nextNumber(root, 'applications', /^A-(\d{4,})\.json$/))}`
    const fresh = {
      ...stamp(by),
      id,
      jobId: null, stage: 'preparing', stageNote: '', appliedAt: null, channel: null, contact: null, expectedSalary: null,
      documents: [], events: [], next: null, result: null, retro: null,
      ...head,
    }
    writeJsonAtomic(abs(root, `applications/${id}.json`), validate(s.application, fresh, '지원'))
    return { id, action: 'created' as const }
  })
}

function loadApplications(root: string): s.Application[] {
  const dir = join(root, 'applications')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => /^A-\d{4,}\.json$/.test(f))
    .map((f) => validate(s.application, readJson(join(dir, f)), `applications/${f}`))
}

export function setApplication(root: string, id: string, patch: unknown, by: string): void {
  const p = validate(patchSchema, patch, '지원 패치')
  const changed = withLock(root, () => {
    const path = abs(root, `applications/${validate(s.applicationId, id, '지원 id')}.json`)
    if (!existsSync(path)) throw new ValidationError('지원', [{ path: 'id', message: `지원 ${id}가 없습니다` }])
    const current = validate(s.application, readJson(path), `applications/${id}.json`)
    const next = validate(s.application, touch(applyPatch(current, p), by), '지원')
    writeJsonAtomic(path, next)
    return { current, next }
  })
  // 처음 지원함으로 바뀌었는데 낸 이력서가 없고, 올린 판이 하나뿐이면 그 판을 붙인다(고를 것이 없다).
  // 판이 여럿이면 짐작하지 않는다. 이력서 화면의 「이력서를 안 붙인 지원」에서 고른다
  const { current, next } = changed
  if (!current.appliedAt && next.appliedAt && !next.documents.some((d) => d.kind === 'resume')) {
    const ids = existsSync(abs(root, 'resumes')) ? readdirSync(abs(root, 'resumes')).filter((d) => /^CV-\d{4,}$/.test(d) && existsSync(abs(root, `resumes/${d}/resume.json`))) : []
    if (ids.length === 1) attachResume(root, id, ids[0]!, next.appliedAt, by)
  }
}

// ---------------------------------------------------------------- 실행 기록

function runIdNow(root: string): string {
  const t = nowIso()
  const base = `RUN-${t.slice(0, 10).replaceAll('-', '')}-${t.slice(11, 19).replaceAll(':', '')}`
  let id = base
  for (let n = 2; existsSync(join(root, 'runs', `${id}.json`)); n++) id = `${base}-${n}`
  return id
}

// 한 번에 실행 하나. 진행 중인 실행이 30분 안에 움직였으면 거절하고, 더 오래 멈춰 있으면 멈춤으로 닫는다
export const RUN_STALE_MS = 30 * 60_000
export class RunBusyError extends Error {
  readonly runId: string
  constructor(runId: string) {
    super(`이미 진행 중인 실행이 있습니다(${runId}). 끝나거나 멈춘 뒤 다시 해 주세요.`)
    this.runId = runId
  }
}

export function startRun(root: string, opts: { importJobId?: string; partial?: true; execution?: s.Run['execution']; mode: string; agent: string; task: string; skills: string[] }, by: string): { id: string } {
  return withLock(root, () => {
    const dir = abs(root, 'runs')
    if (existsSync(dir)) {
      for (const f of readdirSync(dir).filter((x) => /^RUN-.*\.json$/.test(x))) {
        const r = s.run.safeParse(readJson(join(dir, f)))
        if (!r.success || r.data.status !== 'running') continue
        if (Date.now() - Date.parse(r.data.updatedAt) < RUN_STALE_MS) throw new RunBusyError(r.data.id)
        writeJsonAtomic(join(dir, f), validate(s.run, touch({ ...r.data, status: 'stopped', finishedAt: nowIso(), errors: [...r.data.errors, '30분 넘게 움직임이 없어 멈춤으로 닫았습니다'] }, 'system'), '실행'))
      }
    }
    const id = runIdNow(root)
    const fresh = {
      ...stamp(by),
      id,
      mode: opts.mode,
      execution: opts.execution,
      agent: opts.agent,
      task: opts.task,
      importJobId: opts.importJobId,
      partial: opts.partial,
      skills: opts.skills,
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      steps: opts.skills.map((skill) => ({ phase: null, skill, status: 'pending', added: 0, updated: 0, note: '' })),
      errors: [],
    }
    writeJsonAtomic(abs(root, `runs/${id}.json`), validate(s.run, fresh, '실행'))
    return { id }
  })
}

export type Phase = NonNullable<s.Run['steps'][number]['phase']>
export function stepRun(root: string, id: string, step: { skill: string; status: string; phase?: Phase | null; added?: number; updated?: number; note?: string }, by: string): void {
  withLock(root, () => {
    const path = abs(root, `runs/${validate(s.runId, id, '실행 id')}.json`)
    if (!existsSync(path)) throw new ValidationError('실행', [{ path: 'id', message: `실행 ${id}가 없습니다` }])
    const run = validate(s.run, readJson(path), `runs/${id}.json`)
    const phase = step.phase ?? null
    const same = (x: s.Run['steps'][number]) => x.skill === step.skill && (x.phase ?? null) === phase
    const prev = run.steps.find(same)
    const merged = {
      phase,
      skill: step.skill,
      status: step.status,
      added: step.added ?? prev?.added ?? 0,
      updated: step.updated ?? prev?.updated ?? 0,
      note: step.note ?? prev?.note ?? '',
    }
    const steps = prev ? run.steps.map((x) => (same(x) ? merged : x)) : [...run.steps, merged]
    writeJsonAtomic(path, validate(s.run, touch({ ...run, steps }, by), '실행'))
  })
}

// 진행 중인 실행의 updatedAt만 새로 한다(단계와 오류는 그대로). 서버가 띄운 실행이 조용해도 30분 멈춤으로 닫히지 않게 한다.
// 실행이 없거나 이미 끝났으면 false
export function touchRun(root: string, id: string, by: string): boolean {
  return withLock(root, () => {
    const path = abs(root, `runs/${validate(s.runId, id, '실행 id')}.json`)
    if (!existsSync(path)) return false
    const run = validate(s.run, readJson(path), `runs/${id}.json`)
    if (run.status !== 'running') return false
    writeJsonAtomic(path, validate(s.run, touch(run, by), '실행'))
    return true
  })
}

// 에이전트가 먼저 run finish 를 호출했더라도 마지막 사용량은 보존한다.
export function recordExecution(root: string, id: string, execution: NonNullable<s.Run['execution']>) {
  withLock(root, () => {
    const path = abs(root, `runs/${validate(s.runId, id, '실행 id')}.json`)
    const run = validate(s.run, readJson(path), '실행')
    writeJsonAtomic(path, validate(s.run, touch({ ...run, execution }, 'system'), '실행'))
  })
}

export function finishRun(root: string, id: string, status: s.Run['status'], errors: string[], by: string): void {
  withLock(root, () => {
    const path = abs(root, `runs/${validate(s.runId, id, '실행 id')}.json`)
    if (!existsSync(path)) throw new ValidationError('실행', [{ path: 'id', message: `실행 ${id}가 없습니다` }])
    const run = validate(s.run, readJson(path), `runs/${id}.json`)
    let final = status
    let extra = errors
    if (run.task === 'import-job' && status === 'done') {
      const incomplete = run.steps.filter(x => x.status !== 'done')
      if (incomplete.length) {
        final = 'failed'
        extra = [...errors, '미완료 작업: ' + incomplete.map(x => x.skill).join(', ')]
      }
    }
    // 이력서 가져오기(import-resume)를 done으로 닫으려면 실제로 이력이 저장됐어야 한다.
    // career.json 또는 me.json 중 하나라도 이번 실행 시작 시각 이상으로 갱신됐으면 성공이다(같은 초 동률은 포함)
    if (run.task === 'import-resume' && status === 'done') {
      const changed = ['career', 'me'].some((name) => {
        const p = abs(root, `profile/${name}.json`)
        if (!existsSync(p)) return false
        const doc = readJson(p) as { updatedAt?: string }
        return doc.updatedAt !== undefined && Date.parse(doc.updatedAt) >= Date.parse(run.startedAt)
      })
      if (!changed) {
        final = 'failed'
        extra = [...errors, '이력을 저장하지 못했습니다(career.json이 이번 실행에서 바뀌지 않았습니다)']
      }
    }
    const next = touch({ ...run, status: final, finishedAt: nowIso(), errors: [...run.errors, ...extra] }, by)
    writeJsonAtomic(path, validate(s.run, next, '실행'))
  })
}

// ---------------------------------------------------------------- 회사 채용 사이트(watchlist.json)

export function addWatch(root: string, entry: { name: string; careersUrl: string | null; companyId: string | null }, by: string): { action: 'added' | 'exists' } {
  return withLock(root, () => {
    const path = abs(root, 'watchlist.json')
    const current = existsSync(path)
      ? validate(s.watchlist, readJson(path), 'watchlist.json')
      : { ...stamp(by), companies: [] }
    if (current.companies.some((c) => c.name === entry.name)) return { action: 'exists' as const }
    const kind = guessCareersKind(entry.careersUrl)
    const next = touch({ ...current, companies: [...current.companies, { ...entry, kind, lastCheckedAt: null, enabled: true, openCount: null, checkError: null, suggestedUrl: null }] }, by)
    writeJsonAtomic(path, validate(s.watchlist, next, '회사 채용 사이트'))
    return { action: 'added' as const }
  })
}

export function guessCareersKind(url: string | null): 'greeting' | 'greenhouse' | 'lever' | 'own' | 'unknown' {
  if (!url) return 'unknown'
  if (/greetinghr\.com/.test(url)) return 'greeting'
  if (/greenhouse\.io/.test(url)) return 'greenhouse'
  if (/lever\.co/.test(url)) return 'lever'
  return 'own'
}

// ---------------------------------------------------------------- 처음 만들기

export function initVault(root: string): { created: boolean } {
  const marker = join(root, '.jobvault')
  if (existsSync(marker)) {
    withLock(root, () => migrateLegacySeen(root))
    return { created: false }
  }
  writeJsonAtomic(marker, { schemaVersion: s.SCHEMA_VERSION })
  return { created: true }
}

// ---------------------------------------------------------------- 한 파일짜리(프로필, 설정 등)

const SINGLE_SCHEMAS = {
  me: { path: 'profile/me.json', schema: s.me },
  career: { path: 'profile/career.json', schema: s.career },
  preferences: { path: 'profile/preferences.json', schema: s.preferences },
  settings: { path: 'settings.json', schema: s.settings },
  sources: { path: 'sources.json', schema: s.sources },
  watchlist: { path: 'watchlist.json', schema: s.watchlist },
} as const
export type SingleName = keyof typeof SINGLE_SCHEMAS
export const singleNames = Object.keys(SINGLE_SCHEMAS) as SingleName[]

// 메타(만든 때, 고친 때, 누가)는 여기서 붙인다. value에는 내용만 준다
export function setSingle(root: string, name: SingleName, value: unknown, by: string): void {
  const body = validate(patchSchema, value, name)
  withLock(root, () => writeSingle(root, name, body, by))
}

// 잠금을 쥔 쪽에서만 부른다
function writeSingle(root: string, name: SingleName, body: Record<string, unknown>, by: string): void {
  const def = SINGLE_SCHEMAS[name]
  const path = abs(root, def.path)
  const prev = existsSync(path) ? (readJson(path) as { createdAt?: string }) : null
  const { schemaVersion: _v, createdAt: _c, updatedAt: _u, updatedBy: _b, ...content } = body
  const next = { ...stamp(by), ...(prev?.createdAt ? { createdAt: prev.createdAt } : {}), ...content }
  const checked = validate(def.schema as z.ZodType, next, name)
  // 세 프로필의 updatedAt은 평가 기준 시각이다. 좌표 캐시와 메타만 달라지면 이전 시각을 유지한다.
  if (prev && (name === 'me' || name === 'career' || name === 'preferences')) {
    const prior = def.schema.safeParse(prev)
    if (prior.success) {
      const material = (doc: Record<string, unknown>) => {
        const { schemaVersion, createdAt, updatedAt, updatedBy, ...fields } = doc
        if (name === 'preferences') fields.commute = { ...(fields.commute as object), fromCoords: null }
        return fields
      }
      if (isDeepStrictEqual(material(prior.data), material(next))) {
        writeJsonAtomic(path, { ...next, updatedAt: prior.data.updatedAt })
        return
      }
    }
  }
  writeJsonAtomic(path, checked)
}

export function setSourceEnabled(root: string, skill: string, enabled: boolean, by: string): void {
  validate(s.skillName, skill, '스킬 이름')
  withLock(root, () => {
    const path = abs(root, 'sources.json')
    const cur = existsSync(path) ? validate(s.sources, readJson(path), 'sources.json') : { ...stamp(by), skills: {} as s.Sources['skills'] }
    const prev = cur.skills[skill] ?? { enabled: false, lastRunAt: null, login: { status: 'unknown' as const, checkedAt: null }, query: null }
    const next = touch({ ...cur, skills: { ...cur.skills, [skill]: { ...prev, enabled } } }, by)
    writeJsonAtomic(path, validate(s.sources, next, '조사 소스'))
  })
}

export function setLoginStatus(root: string, skill: string, status: 'ok' | 'login_required' | 'unknown', by: string): void {
  withLock(root, () => {
    const path = abs(root, 'sources.json')
    const cur = existsSync(path) ? validate(s.sources, readJson(path), 'sources.json') : { ...stamp(by), skills: {} as s.Sources['skills'] }
    const prev = cur.skills[skill] ?? { enabled: false, lastRunAt: null, login: { status: 'unknown' as const, checkedAt: null }, query: null }
    const next = touch({ ...cur, skills: { ...cur.skills, [skill]: { ...prev, login: { status, checkedAt: nowIso() } } } }, by)
    writeJsonAtomic(path, validate(s.sources, next, '조사 소스'))
  })
}

export function removeWatch(root: string, name: string, by: string): void {
  withLock(root, () => {
    const path = abs(root, 'watchlist.json')
    if (!existsSync(path)) return
    const cur = validate(s.watchlist, readJson(path), 'watchlist.json')
    writeJsonAtomic(path, validate(s.watchlist, touch({ ...cur, companies: cur.companies.filter((c) => c.name !== name) }, by), '회사 채용 사이트'))
  })
}

// ---------------------------------------------------------------- 중복 후보

export function dismissDuplicate(root: string, a: string, b: string, by: string): void {
  withLock(root, () => {
    for (const [x, y] of [[a, b], [b, a]] as const) {
      const path = abs(root, `jobs/${validate(s.jobId, x, '공고 id')}.json`)
      if (!existsSync(path)) continue
      const job = validate(s.job, readJson(path), x)
      if (!job.possibleDuplicateOf.includes(y)) continue
      writeJsonAtomic(path, validate(s.job, touch({ ...job, possibleDuplicateOf: job.possibleDuplicateOf.filter((d) => d !== y) }, by), '공고'))
    }
  })
}

// ---------------------------------------------------------------- 이력서와 낸 서류

const safeFileName = (name: string) => {
  const base = name.split(/[\\/]/).pop() ?? 'file'
  const cleaned = base.replace(/[^\p{L}\p{N}._ -]+/gu, '_').trim()
  return cleaned.length > 0 && cleaned !== 'resume.json' ? cleaned : 'file'
}

// 이력서 판 하나를 기본(isSource)으로 정한다. 기본 판은 최대 하나: 한 번의 잠금 안에서 다른 판은 모두 false로 바꾼다.
// 바뀐 판만 다시 쓴다. 없는 id면 ValidationError
export function setDefaultResume(root: string, id: string, by: string): void {
  withLock(root, () => {
    const dir = abs(root, `resumes/${validate(s.resumeId, id, '이력서 id')}`)
    const path = join(dir, 'resume.json')
    if (!existsSync(path)) throw new ValidationError('기본 이력서', [{ path: 'id', message: '이력서를 찾지 못했습니다' }])
    const doc = validate(s.resume, readJson(path), id)
    // 이미 기본이어도 다른 판에 기본이 남아 있으면 정리한다(그 판 자체는 다시 쓰지 않는다)
    const others = () => {
      for (const d of readdirSync(abs(root, 'resumes'))) {
        const other = join(abs(root, `resumes/${d}`), 'resume.json')
        if (d === id || !existsSync(other)) continue
        const otherDoc = validate(s.resume, readJson(other), d)
        if (!otherDoc.isSource) continue
        writeJsonAtomic(other, validate(s.resume, touch({ ...otherDoc, isSource: false }, by), '이력서'))
      }
    }
    if (!doc.isSource) writeJsonAtomic(path, validate(s.resume, touch({ ...doc, isSource: true }, by), '이력서'))
    others()
  })
}

export function addResume(root: string, input: { label: string; date: string; isSource: boolean; note: string }, file: { name: string; bytes: Uint8Array } | null, by: string): { id: string } {
  return withLock(root, () => {
    const id = `CV-${pad4(nextNumber(root, 'resumes', /^CV-(\d{4,})$/))}`
    const dir = abs(root, `resumes/${id}`)
    mkdirSync(dir, { recursive: true })
    let fileName: string | null = null
    if (file) {
      fileName = safeFileName(file.name)
      writeFileSync(join(dir, fileName), file.bytes)
    }
    // 기본은 최대 하나. 이미 판이 하나도 없으면 고르지 않았어도 기본이 된다
    const existing = existsSync(abs(root, 'resumes'))
      ? readdirSync(abs(root, 'resumes')).filter((d) => existsSync(join(abs(root, `resumes/${d}`), 'resume.json'))).map((d) => validate(s.resume, readJson(join(abs(root, `resumes/${d}`), 'resume.json')), d))
      : []
    const isSource = input.isSource || existing.length === 0
    if (isSource) {
      for (const doc of existing) {
        if (!doc.isSource) continue
        const p = join(abs(root, `resumes/${doc.id}`), 'resume.json')
        writeJsonAtomic(p, validate(s.resume, touch({ ...doc, isSource: false }, by), '이력서'))
      }
    }
    const doc = { ...stamp(by), id, ...input, isSource, file: fileName }
    writeJsonAtomic(join(dir, 'resume.json'), validate(s.resume, doc, '이력서'))
    return { id }
  })
}

// 지원 기록에 이력서 판을 붙인다. 파일이 있으면 지원 폴더로 사본을 만든다(나중에 이력서를 고쳐도 그때 낸 것이 남는다)
export function attachResume(root: string, appId: string, resumeId: string, submittedAt: string, by: string): void {
  withLock(root, () => {
    const appPath = abs(root, `applications/${validate(s.applicationId, appId, '지원 id')}.json`)
    const resPath = abs(root, `resumes/${validate(s.resumeId, resumeId, '이력서 id')}/resume.json`)
    if (!existsSync(appPath) || !existsSync(resPath)) throw new ValidationError('이력서 붙이기', [{ path: '', message: '지원 기록이나 이력서가 없습니다' }])
    const app = validate(s.application, readJson(appPath), appId)
    const cv = validate(s.resume, readJson(resPath), resumeId)
    let copied: string | null = null
    if (cv.file) {
      const dir = abs(root, `applications/${appId}`)
      mkdirSync(dir, { recursive: true })
      copied = safeFileName(`${resumeId}-${cv.file}`)
      copyFileSync(join(abs(root, `resumes/${resumeId}`), cv.file), join(dir, copied))
    }
    const doc = { kind: 'resume' as const, label: cv.label, resumeId, file: copied, submittedAt }
    const documents = [...app.documents.filter((d) => !(d.kind === 'resume' && d.resumeId === resumeId)), doc]
    writeJsonAtomic(appPath, validate(s.application, touch({ ...app, documents }, by), '지원'))
  })
}

// 낸 서류 하나를 뺀다(잘못 붙였을 때). 사본 파일은 지우지 않고 지원 폴더의 _removed/ 로 옮겨 둔다
export function removeAppDocument(root: string, appId: string, index: number, by: string): void {
  withLock(root, () => {
    const appPath = abs(root, `applications/${validate(s.applicationId, appId, '지원 id')}.json`)
    if (!existsSync(appPath)) throw new ValidationError('서류 빼기', [{ path: '', message: '지원 기록이 없습니다' }])
    const app = validate(s.application, readJson(appPath), appId)
    const doc = app.documents[index]
    if (!Number.isInteger(index) || !doc) throw new ValidationError('서류 빼기', [{ path: 'index', message: '그 서류가 없습니다' }])
    if (doc.file) {
      const dir = abs(root, `applications/${appId}`)
      const from = join(dir, doc.file)
      if (existsSync(from)) {
        mkdirSync(join(dir, '_removed'), { recursive: true })
        renameSync(from, join(dir, '_removed', `${Date.now()}-${doc.file}`))
      }
    }
    const documents = app.documents.filter((_, i) => i !== index)
    const events = [...app.events, { at: nowIso(), title: `낸 서류에서 뺐다: ${doc.label}`, note: '', tone: 'neutral' as const }]
    writeJsonAtomic(appPath, validate(s.application, touch({ ...app, documents, events }, by), '지원'))
  })
}

export function addAppDocument(root: string, appId: string, input: { kind: 'portfolio' | 'cover-letter' | 'answer' | 'other' | 'resume'; label: string; submittedAt: string }, file: { name: string; bytes: Uint8Array } | null, by: string): void {
  withLock(root, () => {
    const appPath = abs(root, `applications/${validate(s.applicationId, appId, '지원 id')}.json`)
    if (!existsSync(appPath)) throw new ValidationError('서류 붙이기', [{ path: '', message: `지원 ${appId}가 없습니다` }])
    const app = validate(s.application, readJson(appPath), appId)
    let fileName: string | null = null
    if (file) {
      const dir = abs(root, `applications/${appId}`)
      mkdirSync(dir, { recursive: true })
      fileName = safeFileName(file.name)
      writeFileSync(join(dir, fileName), file.bytes)
    }
    const documents = [...app.documents, { ...input, resumeId: null, file: fileName }]
    writeJsonAtomic(appPath, validate(s.application, touch({ ...app, documents }, by), '지원'))
  })
}

export function updateWatch(root: string, name: string, patch: { careersUrl?: string | null; companyId?: string | null; checked?: boolean; enabled?: boolean; openCount?: number | null; checkError?: string | null; suggestedUrl?: string | null; confirmSuggested?: boolean }, by: string): void {
  withLock(root, () => {
    const path = abs(root, 'watchlist.json')
    if (!existsSync(path)) throw new ValidationError('회사 채용 사이트', [{ path: 'name', message: '회사 채용 사이트 목록이 없습니다' }])
    const cur = validate(s.watchlist, readJson(path), 'watchlist.json')
    if (!cur.companies.some((c) => c.name === name)) throw new ValidationError('회사 채용 사이트', [{ path: 'name', message: `${name}이 목록에 없습니다` }])
    const companies = cur.companies.map((c) => c.name !== name ? c : {
      ...c,
      ...(patch.careersUrl !== undefined ? { careersUrl: patch.careersUrl, kind: guessCareersKind(patch.careersUrl) } : {}),
      ...(patch.companyId !== undefined ? { companyId: patch.companyId } : {}),
      ...(patch.checked ? { lastCheckedAt: nowIso() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.openCount !== undefined ? { openCount: patch.openCount } : {}),
      ...(patch.checkError !== undefined ? { checkError: patch.checkError } : {}),
      ...(patch.suggestedUrl !== undefined ? { suggestedUrl: patch.suggestedUrl } : {}),
      // 에이전트가 찾은 주소를 사람이 확인했다
      ...(patch.confirmSuggested && c.suggestedUrl ? { careersUrl: c.suggestedUrl, kind: guessCareersKind(c.suggestedUrl), suggestedUrl: null, enabled: true } : {}),
    })
    writeJsonAtomic(path, validate(s.watchlist, touch({ ...cur, companies }, by), '회사 채용 사이트'))
  })
}

// 있는 내용에 준 필드만 덮는다(맨 위 필드 단위). 읽기부터 쓰기까지 잠금 안에서 해, 그 사이 다른 쓰기를 지우지 않는다
export function patchSingle(root: string, name: SingleName, patch: unknown, by: string): void {
  const def = SINGLE_SCHEMAS[name]
  const p = validate(patchSchema, patch, name)
  withLock(root, () => {
    const path = abs(root, def.path)
    if (name === 'settings' && !existsSync(path)) {
      const defaults = { defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system' }
      return writeSingle(root, name, applyPatch(defaults, p), by)
    }
    if (!existsSync(path)) throw new ValidationError(name, [{ path: '', message: `${def.path}이 아직 없습니다. 처음 설정을 먼저 해 주세요` }])
    const current = validate(patchSchema, readJson(path), def.path)
    writeSingle(root, name, applyPatch(current, p), by)
  })
}

// ---------------------------------------------------------------- 공고 최신화

export type CheckResult = { id: string; changed: string[]; closedNow: boolean; first: boolean }

// 공고 출처 하나를 다시 읽은 결과를 남긴다. 지문이 바뀌면 change에 바뀐 칸을 쌓는다(아직 안 본 변경이면 합친다)
export function applyCheck(root: string, id: string, check: { url: string; fingerprint: string; open: boolean; deadline: s.Job['deadline'] | null }, by: string): CheckResult {
  return withLock(root, () => {
    const path = abs(root, `jobs/${validate(s.jobId, id, '공고 id')}.json`)
    if (!existsSync(path)) throw new ValidationError('공고', [{ path: 'id', message: `공고 ${id}가 없습니다` }])
    const job = validate(s.job, readJson(path), `jobs/${id}.json`)
    const key = normalizeUrl(check.url)
    const src = job.sources.find((x) => normalizeUrl(x.url) === key)
    if (!src) throw new ValidationError('공고', [{ path: 'sources', message: `${check.url}는 이 공고의 출처가 아닙니다` }])
    const t = nowIso()
    const first = src.fingerprint === null
    const changed = first ? [] : changedLabels(src.fingerprint!, check.fingerprint)
    const closedNow = src.open && !check.open
    if (closedNow && !changed.includes('마감 여부')) changed.push('마감 여부')
    const sources = job.sources.map((x) => (x === src ? { ...x, checkedAt: t, fingerprint: check.fingerprint, open: check.open, lastSeenAt: check.open ? t : x.lastSeenAt, failures: 0 } : x))
    const deadline = check.deadline && (check.deadline.date !== job.deadline.date || check.deadline.rolling !== job.deadline.rolling) ? check.deadline : job.deadline
    const unseen = isUp(job)
    const change = changed.length === 0 ? job.change : { at: t, fields: unseen ? [...new Set([...job.change!.fields, ...changed])] : changed, rereadAt: null }
    writeJsonAtomic(path, validate(s.job, touch({ ...job, sources, deadline, change }, by), '공고'))
    return { id, changed, closedNow, first }
  })
}

// 화면에서 공고를 열었을 때. NEW와 UP 표시를 끈다
export function markViewed(root: string, id: string, by: string): void {
  withLock(root, () => {
    const path = abs(root, `jobs/${validate(s.jobId, id, '공고 id')}.json`)
    if (!existsSync(path)) return
    const job = validate(s.job, readJson(path), `jobs/${id}.json`)
    writeJsonAtomic(path, validate(s.job, touch({ ...job, viewedAt: nowIso() }, by), '공고'))
  })
}

// 공고 소스의 검색 인자를 저장한다. 지금 찾는 조건의 지문을 같이 남긴다. 목록 스크립트가 받지 못할 인자는 저장하지 않는다
export function setSourceQuery(root: string, skill: string, args: unknown, prefsKey: string, by: string): void {
  validate(s.skillName, skill, '스킬 이름')
  const list = validate(z.array(z.string()), args, '검색 인자')
  const problem = listArgsProblem(skill, list)
  if (problem !== null) throw new ValidationError('검색 인자', [{ path: skill, message: problem }])
  withLock(root, () => {
    const path = abs(root, 'sources.json')
    const cur = existsSync(path) ? validate(s.sources, readJson(path), 'sources.json') : { ...stamp(by), skills: {} as s.Sources['skills'] }
    const prev = cur.skills[skill] ?? { enabled: false, lastRunAt: null, login: { status: 'unknown' as const, checkedAt: null }, query: null }
    const next = touch({ ...cur, skills: { ...cur.skills, [skill]: { ...prev, query: { args: list, prefsKey, at: nowIso() } } } }, by)
    writeJsonAtomic(path, validate(s.sources, next, '조사 소스'))
  })
}

// 회사 소스 하나의 조사 기록을 남긴다. 다른 소스의 기록은 그대로 둔다. 실패가 이어지면 failures가 는다
export function setCompanyResearch(root: string, id: string, skill: string, entry: { status: s.ResearchEntry['status']; note: string }, by: string): void {
  validate(s.companyId, id, '회사 id')
  validate(s.skillName, skill, '스킬 이름')
  const e = validate(z.strictObject({ status: s.researchEntry.shape.status, note: z.string().default('') }), entry, '조사 기록')
  withLock(root, () => {
    const path = abs(root, `companies/${id}.json`)
    if (!existsSync(path)) throw new ValidationError('회사', [{ path: 'id', message: `회사 ${id}가 없습니다` }])
    const cur = validate(s.company, readJson(path), `companies/${id}.json`)
    const prev = cur.research[skill]
    const failures = e.status === 'failed' ? (prev?.status === 'failed' ? prev.failures + 1 : 1) : 0
    const next = touch({ ...cur, research: { ...cur.research, [skill]: { at: nowIso(), status: e.status, note: e.note, failures } }, researchedAt: nowIso() }, by)
    writeJsonAtomic(path, validate(s.company, next, '회사'))
  })
}

// 최신화에서 내용이 바뀐 공고를 에이전트가 다시 읽고 칸을 고쳤을 때. 고칠 칸만 주고, 다시 읽은 때를 남긴다
const REREAD_FIELDS = ['title', 'summary', 'duties', 'hiring', 'requirements', 'preferred', 'stack', 'experience', 'employmentType', 'location', 'remote', 'salaryText'] as const
export function rereadJob(root: string, id: string, patch: unknown, by: string): void {
  const p = validate(patchSchema, patch ?? {}, '공고 다시 읽기')
  const bad = Object.keys(p).filter((k) => !(REREAD_FIELDS as readonly string[]).includes(k))
  if (bad.length > 0) throw new ValidationError('공고 다시 읽기', bad.map((k) => ({ path: k, message: `다시 읽기로 고칠 수 있는 칸이 아닙니다(${REREAD_FIELDS.join(', ')})` })))
  withLock(root, () => {
    const path = abs(root, `jobs/${validate(s.jobId, id, '공고 id')}.json`)
    if (!existsSync(path)) throw new ValidationError('공고', [{ path: 'id', message: `공고 ${id}가 없습니다` }])
    const job = validate(s.job, readJson(path), `jobs/${id}.json`)
    const change = job.change ? { ...job.change, rereadAt: nowIso() } : null
    // 다시 읽었으면 주요 업무와 전형도 읽은 것으로 본다(원문에 없으면 빈 목록)
    const duties = (p as { duties?: string[] }).duties ?? job.duties ?? []
    const hiring = (p as { hiring?: s.Job['hiring'] }).hiring ?? job.hiring ?? { steps: [], notes: [] }
    writeJsonAtomic(path, validate(s.job, touch({ ...job, ...p, duties, hiring, change }, by), '공고'))
  })
}

// 다시 읽기에 실패했을 때. 두 번 연달아 실패하면 내려간 공고로 보고 마감 처리한다
export function recordCheckFailure(root: string, id: string, url: string, by: string): { closedNow: boolean } {
  return withLock(root, () => {
    const path = abs(root, `jobs/${validate(s.jobId, id, '공고 id')}.json`)
    if (!existsSync(path)) return { closedNow: false }
    const job = validate(s.job, readJson(path), `jobs/${id}.json`)
    const key = normalizeUrl(url)
    let closedNow = false
    const t = nowIso()
    const sources = job.sources.map((x) => {
      if (normalizeUrl(x.url) !== key) return x
      const failures = x.failures + 1
      const close = x.open && failures >= 2
      if (close) closedNow = true
      return { ...x, failures, checkedAt: t, open: close ? false : x.open }
    })
    const unseen = isUp(job)
    const change = closedNow ? { at: t, fields: unseen ? [...new Set([...job.change!.fields, '마감 여부'])] : ['마감 여부'], rereadAt: null } : job.change
    writeJsonAtomic(path, validate(s.job, touch({ ...job, sources, change }, by), '공고'))
    return { closedNow }
  })
}

// 공고 목록의 「모두 본 것으로」: NEW와 UP을 한 번에 끈다
export function markAllViewed(root: string, by: string): number {
  return withLock(root, () => {
    let n = 0
    const t = nowIso()
    for (const job of loadJobs(root)) {
      if (!isNew(job) && !isUp(job)) continue
      writeJsonAtomic(abs(root, `jobs/${job.id}.json`), validate(s.job, touch({ ...job, viewedAt: t }, by), '공고'))
      n++
    }
    return n
  })
}
