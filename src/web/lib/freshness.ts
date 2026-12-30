// 적합도·지원 준비의 낡음을 화면에서 계산한다. 규칙은 src/shared/fitFreshness.ts 한 곳에 두고 서버와 같이 쓴다.
// 대상 고르기(열린, 합쳐지지 않은, fit이 있는)는 서버의 rescoreTargets와 같은 조건
import { profileBasisAt, isFitStale, isPrepStale } from '../../shared/fitFreshness.ts'
import { isOpen } from '../../shared/jobState.ts'
import type { Application, Job, VaultState } from './types.ts'

// 이력 기준 시각: me, career, preferences 세 파일의 updatedAt 중 가장 늦은 것. 없으면 null
export function basisAt(state: VaultState): string | null {
  return profileBasisAt([state.singles.me, state.singles.career, state.singles.preferences])
}

// 지금 이력으로 다시 매겨야 하는 공고: 열린(합쳐지지 않은) 공고 중 fit이 있고 기준 시각보다 먼저 매긴 것
export function staleFitJobs(state: VaultState): Job[] {
  const basis = basisAt(state)
  return Object.values(state.jobs).filter((j) => j.mergedInto === null && isOpen(j) && isFitStale(j.fit, basis))
}

export function fitIsStale(job: Job, basis: string | null): boolean {
  return isFitStale(job.fit, basis)
}

export function prepIsStale(app: Application, basis: string | null): boolean {
  return isPrepStale(app.prep, basis)
}
