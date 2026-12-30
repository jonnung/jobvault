// 적합도 파이프라인(docs/model-mode.md §3.7). 공고 하나에 대해 모델이 점수와 근거를 매기고 jobs/<id>.json에 저장한다.
import { isDeepStrictEqual } from 'node:util'
import { job } from '../../../shared/schema/index.ts'
import { hasSubstance } from '../../../shared/fitStatus.ts'
export { hasSubstance } from '../../../shared/fitStatus.ts'
import { basisAt } from '../../../core/rescore.ts'
import { isFitStale } from '../../../shared/fitFreshness.ts'
import { existsSync } from 'node:fs'
import { z } from 'zod'
import * as ops from '../../../core/ops.ts'
import { abs, readJson } from '../../../core/store.ts'
import { COMMON_RULES, clip, skillSection, withoutMeta } from '../prompts.ts'
import { type StageCtx } from '../stages.ts'

export const fitOutput = z
  .strictObject({
    score: z.int().min(0).max(100).nullable(),
    reasons: z.array(z.string()),
    gaps: z.array(z.string()),
  })
  .refine((o) => o.score === null || o.reasons.length > 0, '점수가 있으면 근거가 하나 이상 있어야 합니다')

// 부분별 상한(합계 3만 자 안쪽). 한 부분이 길어도 다른 부분이 잘리지 않게 따로 자른다
const LIMITS: Record<'me' | 'career' | 'preferences' | 'job', number> = { me: 3000, career: 12000, preferences: 3000, job: 12000 }

// 프로필·공고 자료를 합쳐 모델에게 줄 글로 만든다. 각 부분은 자기 상한으로 자르므로 공고는 늘 전부 들어간다
function fitMaterial(root: string, jobId: string): string {
  const parts: string[] = []
  const add = (name: 'me' | 'career' | 'preferences', rel: string) => {
    const path = abs(root, rel)
    if (existsSync(path)) parts.push(`### ${name}\n${clip(JSON.stringify(readJson(path), null, 2), LIMITS[name])}`)
  }
  add('me', 'profile/me.json')
  add('career', 'profile/career.json')
  add('preferences', 'profile/preferences.json')
  const job = readJson(abs(root, `jobs/${jobId}.json`)) as Record<string, unknown>
  const { fit: previousFit, ...rest } = withoutMeta(job)
  parts.push(`### 공고\n${clip(JSON.stringify(rest, null, 2), LIMITS.job)}`)
  return parts.join('\n\n')
}

// no-info: 공고에 견줄 내용이 없어 점수를 비워 둔 것. 옛 점수가 있으면 지운다
export async function scoreFit(ctx: StageCtx, jobId: string): Promise<'scored' | 'skipped' | 'no-info'> {
  const target = job.parse(readJson(abs(ctx.root, `jobs/${jobId}.json`)))
  if (!hasSubstance(target)) {
    if (target.fit) ops.setJob(ctx.root, jobId, { fit: null }, ctx.actor)
    return 'no-info'
  }
  const system = [
    COMMON_RULES,
    skillSection(ctx.repoRoot, 'job-fit', '읽는 것'),
    skillSection(ctx.repoRoot, 'job-fit', '점수 기준'),
    skillSection(ctx.repoRoot, 'job-fit', '쓰는 법'),
  ].join('\n\n')
  const basis = basisAt(ctx.root)
  const user = fitMaterial(ctx.root, jobId)
  const out = await ctx.client.callJson({
    label: `적합도 ${jobId}`,
    system,
    user,
    schema: fitOutput,
    schemaName: 'fit_output',
    maxTokens: 2000,
    signal: ctx.signal,
  })
  if (out.score === null || ctx.signal.aborted) return 'skipped'
  if (basis !== basisAt(ctx.root)) throw new ops.ValidationError(jobId, [{ path: 'profile', message: '평가 중 프로필이 바뀌었습니다' }])
  const reasons = out.reasons.map((s) => s.trim()).filter((s) => s !== '')
  const gaps = out.gaps.map((s) => s.trim()).filter((s) => s !== '')
  ops.setJob(ctx.root, jobId, { fit: { score: out.score, reasons, gaps, scoredAt: new Date().toISOString() } }, ctx.actor)
  const saved = job.parse(readJson(abs(ctx.root, `jobs/${jobId}.json`))).fit
  // 저장하면서 출퇴근 감점과 걸리는 점이 더해질 수 있다(ops의 commuteFit)
  if (!saved || isFitStale(saved, basis) || saved.score > out.score || !isDeepStrictEqual(saved.reasons, reasons) || !isDeepStrictEqual(saved.gaps.slice(0, gaps.length), gaps)) {
    throw new ops.ValidationError(jobId, [{ path: 'fit', message: '저장한 적합도 확인 실패' }])
  }
  return 'scored'
}
