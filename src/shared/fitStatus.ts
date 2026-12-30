import type { Job } from './schema/index.ts'
import { isFitStale } from './fitFreshness.ts'

// 학력, 병역, 연차처럼 하는 일을 알려 주지 않는 줄
const FORMAL = /학력|졸|학사|병역|군필|결격|신입|^경력/
const saysWork = (line: string) => /[A-Za-z]/.test(line) || !FORMAL.test(line)

// 견줄 내용이 있는 공고인가. 업무, 기술, 요건, 우대가 모두 비었으면 모델에 묻지 않는다(깎을 것이 없어 100점이 나온다)
export function hasSubstance(j: Pick<Job, 'duties' | 'stack' | 'requirements' | 'preferred' | 'summary'>): boolean {
  return (j.duties?.length ?? 0) > 0 || j.stack.length > 0 || [...j.requirements, ...j.preferred].some(saysWork) || j.summary.trim().length >= 120
}

// 저장된 평가가 없을 때만 현재 공고로 평가할 수 있는지 구별한다. 과거 실행 결과를 추정하지 않는다.
export function fitStatus(job: Job, basis: string | null): 'current' | 'stale' | 'no-info' | 'unscored' {
  if (job.fit) return isFitStale(job.fit, basis) ? 'stale' : 'current'
  return hasSubstance(job) ? 'unscored' : 'no-info'
}
