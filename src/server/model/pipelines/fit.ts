// 적합도 파이프라인(docs/model-mode.md §3.7). 공고 하나에 대해 모델이 점수와 근거를 매기고 jobs/<id>.json에 저장한다.
import { existsSync } from 'node:fs'
import { z } from 'zod'
import * as ops from '../../../core/ops.ts'
import { abs, readJson } from '../../../core/store.ts'
import { COMMON_RULES, clip, skillSection } from '../prompts.ts'
import { type StageCtx } from '../stages.ts'

export const fitOutput = z
  .strictObject({
    score: z.int().min(0).max(100).nullable(),
    reasons: z.array(z.string()),
    gaps: z.array(z.string()),
  })
  .refine((o) => o.score === null || o.reasons.length > 0, '점수가 있으면 근거가 하나 이상 있어야 합니다')

// 공고 파일에서 뺄 기록용(meta) 칸
const META_KEYS: Record<string, true> = { schemaVersion: true, createdAt: true, updatedAt: true, updatedBy: true, runId: true, id: true }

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
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(job)) if (META_KEYS[k] === undefined) rest[k] = v
  parts.push(`### 공고\n${clip(JSON.stringify(rest, null, 2), LIMITS.job)}`)
  return parts.join('\n\n')
}

export async function scoreFit(ctx: StageCtx, jobId: string): Promise<'scored' | 'skipped'> {
  const system = [
    COMMON_RULES,
    skillSection(ctx.repoRoot, 'job-fit', '읽는 것'),
    skillSection(ctx.repoRoot, 'job-fit', '점수 기준'),
    skillSection(ctx.repoRoot, 'job-fit', '쓰는 법'),
  ].join('\n\n')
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
  if (out.score === null) return 'skipped'
  const reasons = out.reasons.map((s) => s.trim()).filter((s) => s !== '')
  const gaps = out.gaps.map((s) => s.trim()).filter((s) => s !== '')
  ops.setJob(ctx.root, jobId, { fit: { score: out.score, reasons, gaps, scoredAt: new Date().toISOString() } }, ctx.actor)
  return 'scored'
}
