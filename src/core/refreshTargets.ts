// 공고 업데이트 때 다시 읽을 출처 고르기. scripts/refresh.ts 와 화면의 미리 보기(jv todo)가 같은 규칙을 쓴다.
// 순서: 관심 → 지원 중 → 마감 임박(7일) → 나머지. 24시간 안에 확인한 출처는 건너뛴다.
// 순서가 같으면 확인한 지 오래된 것부터 읽어, 한도를 넘어도 같은 공고만 계속 밀리지 않게 한다.
// 분류 전(new)이고 60일 지난 공고는 7일에 한 번만. 한 번에 읽을 출처 수는 설정(updateLimit)을 따른다
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type * as s from '../shared/schema/index.ts'
import { readJson } from './store.ts'
import { loadJobs } from './ops.ts'
import { canReread, updateSources } from '../shared/jobState.ts'
import { settings as settingsSchema } from '../shared/schema/index.ts'

export const UPDATE_LIMIT = 200
const HOUR = 60 * 60 * 1000

export type RefreshTarget = { job: s.Job; src: s.JobSource }

// 설정이 없거나 읽지 못하면 기본값
function updateLimit(root: string): number {
  const path = join(root, 'settings.json')
  if (!existsSync(path)) return UPDATE_LIMIT
  try {
    const r = settingsSchema.safeParse(readJson(path))
    return r.success ? r.data.updateLimit : UPDATE_LIMIT
  } catch { return UPDATE_LIMIT }
}

export function refreshTargets(root: string, ids: string[] | null = null, now = Date.now()): { targets: RefreshTarget[]; left: number } {
  const wanted = ids && ids.length ? new Set(ids) : null
  const appsDir = join(root, 'applications')
  const activeJobs = new Set(existsSync(appsDir)
    ? readdirSync(appsDir).filter((f) => /^A-\d+\.json$/.test(f)).map((f) => readJson(join(appsDir, f)) as { jobId?: string | null; stage?: string }).filter((a) => a.stage !== 'closed' && a.jobId).map((a) => a.jobId!)
    : [])
  const rank = (j: s.Job) => {
    if (j.triage === 'interested') return 0
    if (activeJobs.has(j.id)) return 1
    const d = j.deadline.date ? (Date.parse(j.deadline.date) - now) / (24 * HOUR) : Infinity
    return d <= 7 ? 2 : 3
  }
  const seen = (x: s.JobSource) => (x.checkedAt ? Date.parse(x.checkedAt) : 0)
  const due = (j: s.Job, x: s.JobSource) => {
    const old = j.triage === 'new' && now - Date.parse(j.createdAt) > 60 * 24 * HOUR
    return now - seen(x) > (old ? 7 * 24 * HOUR : 24 * HOUR)
  }
  const all = loadJobs(root)
    .flatMap((job) => (wanted
      ? (wanted.has(job.id) ? job.sources.filter(canReread) : [])
      : updateSources(job).filter((x) => due(job, x))).map((src) => ({ job, src })))
    .sort((a, b) => rank(a.job) - rank(b.job) || seen(a.src) - seen(b.src))
  const limit = updateLimit(root)
  return { targets: all.slice(0, limit), left: Math.max(0, all.length - limit) }
}
