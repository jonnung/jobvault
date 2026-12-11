// 적합도 다시 매기기(rescore-jobs)의 대상 고르기. 실행기(서버)와 jv todo(대화)가 같은 규칙을 쓴다.
// ids를 주면 그 공고 중 있는 것만(부분 재평가), 없으면 열린 합쳐지지 않은 공고 중 적합도가 낡은 것(일괄 재평가).
// 적합도가 아예 없는 공고는 일괄 대상이 아니다(정보가 없어 일부러 비워 둔 것일 수 있어, 고른 공고만 부분 재평가한다)
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { z } from 'zod'
import * as s from '../shared/schema/index.ts'
import { readJson } from './store.ts'
import { loadJobs } from './ops.ts'
import { isOpen } from '../shared/jobState.ts'
import { profileBasisAt, isFitStale } from '../shared/fitFreshness.ts'
import { LIMITS } from './todo.ts'

function readOpt<T>(root: string, rel: string, schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }): T | null {
  const path = join(root, rel)
  if (!existsSync(path)) return null
  try {
    const r = schema.safeParse(readJson(path))
    return r.success ? (r.data as T) : null
  } catch {
    return null
  }
}

// 이력 기준 시각(me, career, preferences의 updatedAt 중 가장 늦은 것). 세 파일이 없으면 null
export function basisAt(root: string): string | null {
  return profileBasisAt([
    readOpt<z.infer<typeof s.me>>(root, 'profile/me.json', s.me),
    readOpt<z.infer<typeof s.career>>(root, 'profile/career.json', s.career),
    readOpt<z.infer<typeof s.preferences>>(root, 'profile/preferences.json', s.preferences),
  ])
}

export function rescoreTargets(root: string, ids: string[] | null, limit: number = LIMITS.rescore): { ids: string[]; left: number } {
  const jobs = loadJobs(root)
  let pool: typeof jobs
  if (ids && ids.length) {
    const wanted = new Set(ids)
    // 준 id 중 있는 것만. 합쳐진 공고는 제외
    pool = jobs.filter((j) => wanted.has(j.id) && j.mergedInto === null)
  } else {
    const basis = basisAt(root)
    pool = jobs.filter((j) => j.mergedInto === null && isOpen(j) && j.fit !== null && isFitStale(j.fit, basis))
  }
  const picked = pool.slice(0, limit)
  return { ids: picked.map((j) => j.id), left: Math.max(0, pool.length - limit) }
}