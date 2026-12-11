import { describe, expect, it } from 'vitest'
import { basisAt, fitIsStale, prepIsStale, staleFitJobs } from '../src/web/lib/freshness.ts'
import type { Application, Job, VaultState } from '../src/web/lib/types.ts'

// 경계만 보는 object. Job·Application·VaultState 전체가 아니라 계산이 읽는 칸만 채운다
type Partial_ = Partial<Pick<Job, 'mergedInto' | 'sources' | 'fit' | 'id'>> & { id?: string }

const src = (open: boolean) => ({ open, skill: 'source-fake', site: '가짜 사이트', url: 'https://example.invalid/j/1', postingId: null, foundAt: '2026-12-08T00:00:00Z', lastSeenAt: '2026-12-08T00:00:00Z', checkedAt: null, fingerprint: null, failures: 0 })
const job = (over: Partial_ = {}): Job => ({
  id: over.id ?? 'J-0001',
  mergedInto: over.mergedInto ?? null,
  sources: over.sources ?? [src(true)],
  fit: 'fit' in over ? over.fit! : { score: 80, reasons: ['r'], gaps: [], scoredAt: '2026-12-09T00:00:00Z' },
} as unknown as Job)

const state = (over: { jobs?: Record<string, Job>; me?: unknown; career?: unknown; preferences?: unknown } = {}): VaultState => ({
  root: '/fake',
  jobs: over.jobs ?? {},
  companies: {},
  applications: {},
  runs: {},
  resumes: {},
  singles: { me: over.me ?? null, career: over.career ?? null, preferences: over.preferences ?? null },
  issues: [],
} as unknown as VaultState)

describe('basisAt', () => {
  it('me, career, preferences 중 가장 늦은 updatedAt을 고른다', () => {
    const s = state({
      me: { updatedAt: '2026-12-09T00:00:00Z' },
      career: { updatedAt: '2026-12-10T09:00:00+09:00' },
      preferences: { updatedAt: '2026-12-08T00:00:00Z' },
    })
    expect(basisAt(s)).toBe('2026-12-10T00:00:00.000Z')
  })

  it('세 파일이 없으면 null', () => {
    expect(basisAt(state())).toBeNull()
  })
})

describe('staleFitJobs', () => {
  // 기준: career updatedAt 2026-12-10T00:00:00Z
  const base = state({ career: { updatedAt: '2026-12-10T00:00:00Z' } })

  it('fit이 있고 기준보다 먼저 매긴 열린 공고가 낡다(시간대가 달라도 된다)', () => {
    const j = job({ id: 'J-0001', fit: { score: 80, reasons: ['r'], gaps: [], scoredAt: '2026-12-09T23:59:59+00:00' } })
    expect(staleFitJobs(state({ jobs: { 'J-0001': j }, career: { updatedAt: '2026-12-10T00:00:00Z' } }))).toHaveLength(1)
  })

  it('같은 시각이거나 뒤에 매긴 적합도는 낡지 않다', () => {
    const j = job({ fit: { score: 80, reasons: ['r'], gaps: [], scoredAt: '2026-12-10T09:00:00+09:00' } }) // = 2026-12-10T00:00:00Z
    expect(staleFitJobs(state({ jobs: { 'J-0001': j }, career: { updatedAt: '2026-12-10T00:00:00Z' } }))).toHaveLength(0)
  })

  it('닫힌 공고는 대상이 아니다', () => {
    const j = job({ sources: [src(false)] })
    expect(staleFitJobs(state({ jobs: { 'J-0001': j }, career: { updatedAt: '2026-12-10T00:00:00Z' } }))).toHaveLength(0)
  })

  it('합쳐진 공고는 대상이 아니다', () => {
    const j = job({ mergedInto: 'J-0002' })
    expect(staleFitJobs(state({ jobs: { 'J-0001': j }, career: { updatedAt: '2026-12-10T00:00:00Z' } }))).toHaveLength(0)
  })

  it('fit이 없는 공고는 낡음이 아니라 「없는 것」이다', () => {
    const j = job({ fit: null })
    expect(staleFitJobs(state({ jobs: { 'J-0001': j }, career: { updatedAt: '2026-12-10T00:00:00Z' } }))).toHaveLength(0)
  })

  it('이력이 없으면(기준 시각이 없으면) 낡음이 아니다', () => {
    const j = job()
    expect(staleFitJobs(state({ jobs: { 'J-0001': j } }))).toHaveLength(0)
  })
})

describe('fitIsStale / prepIsStale', () => {
  it('한 건짜리 판정도 같은 규칙이다', () => {
    const basis = '2026-12-10T00:00:00Z'
    expect(fitIsStale(job({ fit: { score: 80, reasons: ['r'], gaps: [], scoredAt: '2026-12-09T00:00:00Z' } }), basis)).toBe(true)
    expect(fitIsStale(job({ fit: null }), basis)).toBe(false)
    expect(fitIsStale(job(), null)).toBe(false)
  })

  it('지원 준비(prep.at)도 같은 기준으로 낡음을 계산한다', () => {
    const app = (at: string | null) => ({ prep: at === null ? null : { at, strengths: [], weaknesses: [], questions: [] } }) as unknown as Application
    expect(prepIsStale(app('2026-12-09T12:00:00+09:00'), '2026-12-10T00:00:00Z')).toBe(true)
    expect(prepIsStale(app('2026-12-10T00:00:00Z'), '2026-12-10T00:00:00Z')).toBe(false)
    expect(prepIsStale(app(null), '2026-12-10T00:00:00Z')).toBe(false)
    expect(prepIsStale(app('2026-12-09T12:00:00+09:00'), null)).toBe(false)
  })
})
