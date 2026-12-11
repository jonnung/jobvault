// 적합도가 지금 이력보다 먼저 매겨졌는지(낡았는지) 계산한다. 화면과 서버가 같은 규칙을 쓰도록 여기 한 곳에 둔다.
// 규격(zod)을 가져오지 않고 필요한 칸만 구조로 받아, 화면 번들에 zod가 들어가지 않게 한다(jobState.ts 와 같은 방식)

type Stamp = { updatedAt: string }

// 이력 기준 시각: me, career, preferences 세 파일의 updatedAt 중 가장 늦은 것. 없으면 null.
// 시각은 문자열이 아니라 Date로 비교한다(오프셋이 섞여 있어도 된다)
export function profileBasisAt(profiles: (Stamp | null | undefined)[]): string | null {
  let best: Date | null = null
  for (const p of profiles) {
    const d = p ? new Date(p.updatedAt) : null
    if (d && !Number.isNaN(d.getTime()) && (!best || d > best)) best = d
  }
  return best ? best.toISOString() : null
}

// fit이 있고 기준 시각이 있고 scoredAt이 기준 시각보다 앞서면 낡았다. fit이 없으면(null) 낡음이 아니라 「없는 것」이므로 false
export function isFitStale(fit: { scoredAt: string } | null, basisAt: string | null): boolean {
  if (!fit || !basisAt) return false
  const scored = new Date(fit.scoredAt)
  const basis = new Date(basisAt)
  if (Number.isNaN(scored.getTime()) || Number.isNaN(basis.getTime())) return false
  return scored < basis
}

// 지원 준비(prep.at)의 낡음. 화면 표시용이다(다시 만드는 실행은 없다)
export function isPrepStale(prep: { at: string } | null, basisAt: string | null): boolean {
  if (!prep || !basisAt) return false
  const at = new Date(prep.at)
  const basis = new Date(basisAt)
  if (Number.isNaN(at.getTime()) || Number.isNaN(basis.getTime())) return false
  return at < basis
}

// 기본 이력서가 이력(career)보다 나중이거나 이력이 없으면 true. 기본 판의 updatedAt이 바뀌면 다시 채울지 물어보게 한다.
// 시각은 Date로 비교한다(오프셋이 섞여 있어도 된다)
export function isHistoryStale(resume: { updatedAt: string } | null, career: { updatedAt: string } | null): boolean {
  if (!resume) return false
  if (!career) return true
  const r = new Date(resume.updatedAt)
  const c = new Date(career.updatedAt)
  if (Number.isNaN(r.getTime()) || Number.isNaN(c.getTime())) return false
  return r > c
}
