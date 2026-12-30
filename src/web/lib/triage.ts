// 공고 분류(관심, 보류, 제외)를 돕는 순수 계산. 화면 상태나 저장은 여기서 하지 않는다
import type { Job } from './types.ts'
import { FIT_LOW, isLowScore } from '../../shared/fit.ts'
import { isNew } from '../../shared/jobState.ts'

export type Triage = Job['triage']
export type TriageFilter = 'new' | 'interested' | 'later' | 'skipped' | 'all'

// 적합도가 이 점수보다 낮으면 목록 끝에 한 줄로 모은다. 배지의 「낮음」과 같은 기준이다
export const LOW_FIT_BELOW = FIT_LOW
// 들어온 지 이 일수가 넘도록 분류도 열람도 안 한 공고는 보류로 옮기자고 권한다
export const STALE_DAYS = 14
// 같은 이유로 제외한 공고가 이만큼 쌓이면 찾는 조건에 반영하자고 권한다
export const STACK_SKIPS_MIN = 3
export const STACK_TECH_MIN = 2
export const CUSTOM_REASON_MIN = 2
export const SUGGEST_TECH_MAX = 4

export const SKIP_REASONS = ['기술 스택', '거리', '경력 조건', '회사', '직무 내용', '연봉'] as const
export const STACK_REASON = SKIP_REASONS[0]
// 공고의 상태를 적은 이유. 찾는 조건이 아니므로 「피할 것」으로 권하지 않는다
const STATE_REASON = /^(마감|삭제|종료|채용\s*(마감|종료))(됨|된 공고)?$/

// 제외한 이유는 여러 개를 쉼표로 이어 한 칸에 둔다(「거리, 연봉」). 하나만 적힌 예전 값도 그대로 읽힌다
export function splitReasons(text: string | null): string[] {
  return [...new Set((text ?? '').split(',').map((r) => r.trim()).filter(Boolean))]
}
export function joinReasons(reasons: readonly string[]): string | null {
  return splitReasons(reasons.join(',')).join(', ') || null
}

// 고른 분류를 다시 고르면 분류 전으로 돌린다. 제외가 아니게 되면 이유도 비운다
export function triagePatch(current: Triage, picked: Triage): { triage: Triage; skipReason: null } {
  return { triage: current === picked ? 'new' : picked, skipReason: null }
}

export function passesFilter(filter: TriageFilter, triage: Triage): boolean {
  return filter === 'all' ? triage !== 'skipped' : triage === filter
}

// 선택을 한 칸 옮긴다. 선택이 없으면 첫 공고
export function stepId(ids: readonly string[], id: string | null, delta: 1 | -1): string | null {
  if (ids.length === 0) return null
  const i = id === null ? -1 : ids.indexOf(id)
  if (i < 0) return ids[delta === 1 ? 0 : ids.length - 1]!
  return ids[Math.min(ids.length - 1, Math.max(0, i + delta))]!
}

export function isLowFit(job: Pick<Job, 'fit'>): boolean {
  return job.fit !== null && isLowScore(job.fit.score)
}

// 분류도 열람도 안 한 채 STALE_DAYS를 넘긴 공고
export function staleJobs<T extends Pick<Job, 'triage' | 'viewedAt' | 'createdAt'>>(jobs: readonly T[], now: number): T[] {
  const limit = now - STALE_DAYS * 24 * 60 * 60 * 1000
  return jobs.filter((j) => isNew(j) && Date.parse(j.createdAt) < limit)
}

export type AvoidSuggestion = { items: { key: string; text: string; label: string }[] }

type SuggestInput = {
  jobs: readonly Pick<Job, 'triage' | 'skipReason' | 'stack'>[]
  skills: readonly string[]
  avoid: readonly string[]
  dismissed: ReadonlySet<string>
}

const norm = (s: string) => s.trim().toLowerCase()

// 「<기술> 위주 공고」 꼴의 피할 것에서 기술 이름만 뗀다. 다른 꼴이면 글 전체를 쓴다
const STACK_SUFFIX = ' 위주 공고'
const avoidedTech = (a: string) => (a.endsWith(STACK_SUFFIX) ? a.slice(0, -STACK_SUFFIX.length).trim() : a)

// 제외 이유가 쌓이면 「피할 것」에 넣자는 제안을 만든다.
// stack: 「기술 스택」으로 뺀 공고가 STACK_SKIPS_MIN건 이상일 때, 내 기술에 없고 STACK_TECH_MIN건 이상에 나온 기술
// custom: 「직접 적기」로 같은 글이 CUSTOM_REASON_MIN번 이상
export function suggestAvoid({ jobs, skills, avoid, dismissed }: SuggestInput): { stack: AvoidSuggestion['items']; custom: AvoidSuggestion['items'] } {
  const mine = new Set(skills.map(norm))
  const avoided = avoid.map(norm)
  const skipped = jobs.filter((j) => j.triage === 'skipped' && j.skipReason)

  const byStack = skipped.filter((j) => splitReasons(j.skipReason).includes(STACK_REASON))
  const stack: AvoidSuggestion['items'] = []
  if (byStack.length >= STACK_SKIPS_MIN) {
    const seen = new Map<string, { label: string; n: number }>()
    for (const j of byStack) {
      for (const t of new Set(j.stack.map(norm))) {
        const label = j.stack.find((x) => norm(x) === t)!.trim()
        seen.set(t, { label, n: (seen.get(t)?.n ?? 0) + 1 })
      }
    }
    const picked = [...seen.entries()]
      .filter(([t, v]) => v.n >= STACK_TECH_MIN && !mine.has(t) && !avoided.some((a) => avoidedTech(a) === t) && !dismissed.has(`stack:${t}`))
      .sort((a, b) => b[1].n - a[1].n || a[1].label.localeCompare(b[1].label))
      .slice(0, SUGGEST_TECH_MAX)
    for (const [t, v] of picked) stack.push({ key: `stack:${t}`, text: `${v.label}${STACK_SUFFIX}`, label: v.label })
  }

  const presets = new Set<string>(SKIP_REASONS)
  const counts = new Map<string, { label: string; n: number }>()
  for (const r of skipped.flatMap((j) => splitReasons(j.skipReason))) {
    if (presets.has(r) || STATE_REASON.test(r)) continue
    counts.set(norm(r), { label: r, n: (counts.get(norm(r))?.n ?? 0) + 1 })
  }
  const custom: AvoidSuggestion['items'] = [...counts.entries()]
    .filter(([t, v]) => v.n >= CUSTOM_REASON_MIN && !avoided.includes(t) && !dismissed.has(`custom:${t}`))
    .sort((a, b) => b[1].n - a[1].n || a[1].label.localeCompare(b[1].label))
    .map(([t, v]) => ({ key: `custom:${t}`, text: v.label, label: v.label }))

  return { stack, custom }
}
