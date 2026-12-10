// 바뀐 공고 다시 읽기 파이프라인(docs/model-mode.md §3.7). 열린 출처의 상세를 스크립트로 다시 읽고, 모델에게 고칠 칸을 정하게 한다.
// 스크립트 실행은 deps.run 으로 바꿀 수 있다(시험에서 가짜로 바꾼다).
import { z } from 'zod'
import * as ops from '../../../core/ops.ts'
import { abs, readJson } from '../../../core/store.ts'
import { skillScript } from '../../healApproval.ts'
import { ModelError } from '../client.ts'
import { COMMON_RULES, clip, skillSection } from '../prompts.ts'
import { type ScriptRunner, runScript } from '../scripts.ts'
import { type StageCtx, forEachItem, step } from '../stages.ts'

export type RereadItem = { id: string; title: string; fields: string[] }

export const rereadOutput = z.strictObject({
  summary: z.string().nullable(),
  requirements: z.array(z.string()).nullable(),
  preferred: z.array(z.string()).nullable(),
  duties: z.array(z.string()).nullable(),
  hiring: z
    .strictObject({ steps: z.array(z.string()), notes: z.array(z.string()) })
    .nullable(),
  stack: z.array(z.string()).nullable(),
  salaryText: z.string().nullable(),
})

// 모델 출력에서 patch 를 만든다. null 은 「바꾸지 않음」으로 빼고, 배열은 빈 항목을 자른다.
// 주요 업무나 전형은 빈 목록이면 지우지 않는다(원문에 없으면 빈 것으로 기록하라고 스킬이 말하므로 값으로 둔다)
function toPatch(out: z.infer<typeof rereadOutput>): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const key of ['summary', 'requirements', 'preferred', 'stack', 'salaryText'] as const) {
    const v = out[key]
    if (v === null) continue
    if (Array.isArray(v)) patch[key] = v.map((s) => s.trim()).filter((s) => s !== '')
    else if (v.trim() !== '') patch[key] = v
  }
  if (out.duties !== null) patch.duties = out.duties.map((s) => s.trim()).filter((s) => s !== '')
  if (out.hiring !== null) {
    patch.hiring = {
      steps: out.hiring.steps.map((s) => s.trim()).filter((s) => s !== ''),
      notes: out.hiring.notes.map((s) => s.trim()).filter((s) => s !== ''),
    }
  }
  return patch
}

// 공고 파일에서 뺄 기록용(meta) 칸(fit.ts 와 같은 것)
const META_KEYS: Record<string, true> = { schemaVersion: true, createdAt: true, updatedAt: true, updatedBy: true, runId: true, id: true }

// 열린 출처마다 상세를 돌린다. detail.ts 가 있는(skillScript 를 주는) 열린 출처만. 객체로 나온 json 만 모은다.
// 실패해도 넘어간다(하나도 못 읽으면 호출 쪽에서 빈 patch 로 다시 읽음만 표시한다)
async function readDetails(
  ctx: StageCtx,
  job: Record<string, unknown>,
  run: ScriptRunner,
): Promise<{ skill: string; detail: unknown }[]> {
  const out: { skill: string; detail: unknown }[] = []
  const sources = Array.isArray(job.sources) ? job.sources : []
  for (const src of sources) {
    if (typeof src !== 'object' || src === null) continue
    const { skill, url, open } = src as { skill?: unknown; url?: unknown; open?: unknown }
    if (open !== true || typeof url !== 'string' || typeof skill !== 'string') continue
    const file = skillScript(ctx.repoRoot, skill, 'scripts/detail.ts')
    if (file === null) continue
    const r = await run(file, ['--url', url], { cwd: ctx.repoRoot, timeoutMs: 180_000, signal: ctx.signal })
    if (typeof r.json === 'object' && r.json !== null && !Array.isArray(r.json)) out.push({ skill, detail: r.json })
  }
  return out
}

// 바뀐 칸의 한글 이름(refresh.ts LABELS와 같은 것) → 모델 출력의 칸 이름.
// map 에 없는 칸(회사, 경력, 근무지, 고용 형태, 근무 방식, 마감일 등)은 고칠 칸이 아니라 자료로만 준다
const FIELD_MAP: Record<string, keyof z.infer<typeof rereadOutput>> = {
  제목: 'summary',
  본문: 'summary',
  '자격 요건': 'requirements',
  '우대 사항': 'preferred',
  '주요 업무': 'duties',
  전형: 'hiring',
  기술: 'stack',
  연봉: 'salaryText',
}

export async function rereadJob(
  ctx: StageCtx,
  item: RereadItem,
  deps?: { run?: ScriptRunner },
): Promise<'updated' | 'marked'> {
  const run = deps?.run ?? runScript
  const jobPath = abs(ctx.root, `jobs/${item.id}.json`)
  const job = readJson(jobPath) as Record<string, unknown>
  const details = await readDetails(ctx, job, run)
  if (details.length === 0) {
    ops.rereadJob(ctx.root, item.id, {}, ctx.actor)
    return 'marked'
  }

  // system: COMMON_RULES + update-jobs 「1. 바뀐 공고 다시 읽기」 + 첫 출처 스킬의 「jv로 더하기」
  const system = [
    COMMON_RULES,
    skillSection(ctx.repoRoot, 'update-jobs', '1. 바뀐 공고 다시 읽기'),
    skillSection(ctx.repoRoot, details[0]!.skill, 'jv로 더하기'),
  ]
    .filter((s) => s !== '')
    .join('\n\n')

  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(job)) if (META_KEYS[k] === undefined) rest[k] = v

  const wanted = new Set<keyof z.infer<typeof rereadOutput>>()
  for (const f of item.fields) {
    const mapped = FIELD_MAP[f]
    if (mapped !== undefined) wanted.add(mapped)
  }
  const changes = job.change as { fields?: unknown } | null
  const changeFields = Array.isArray(changes?.fields) ? changes.fields.filter((f): f is string => typeof f === 'string') : []
  const fields = item.fields.length > 0 ? item.fields : changeFields
  const user = [
    `### 바뀐 칸\n${fields.join(', ') || '(없음)'}`,
    `### 지금 공고\n${clip(JSON.stringify(rest, null, 2), 12000)}`,
    `### 새 상세\n${clip(JSON.stringify(details.map(({ skill, detail }) => ({ skill, detail })), null, 2), 12000)}`,
    `### 고칠 수 있는 칸\n${[...wanted].join(', ') || '(없음)'}`,
    `「${[...wanted].join('」「') || '없음'}」 칸만 고칠 값으로 주고, 바꾸지 않을 칸은 null 로 둔다.`,
  ].join('\n\n')

  const out = await ctx.client.callJson({
    label: `다시 읽기 ${item.id}`,
    system,
    user,
    schema: rereadOutput,
    schemaName: 'reread_output',
    maxTokens: 3000,
    signal: ctx.signal,
  })
  ops.rereadJob(ctx.root, item.id, toPatch(out), ctx.actor)
  return 'updated'
}

// update-jobs work 의 reread 단계 전체. updated 는 고친 수(updated)다
export async function rereadAll(
  ctx: StageCtx,
  items: RereadItem[],
  deps?: { run?: ScriptRunner },
): Promise<void> {
  step(ctx, { skill: 'update-jobs', phase: 'reread', status: 'running' })
  try {
    let updated = 0
    const result = await forEachItem(ctx, '다시 읽기', items, async (item) => {
      const r = await rereadJob(ctx, item, deps)
      if (r === 'updated') updated++
    })
    const note = result.stopped ? `멈춤: ${result.stopped}` : ''
    step(ctx, {
      skill: 'update-jobs',
      phase: 'reread',
      status: result.failed > 0 ? 'failed' : 'done',
      updated,
      ...(note ? { note } : {}),
    })
  } catch (e) {
    step(ctx, { skill: 'update-jobs', phase: 'reread', status: 'failed' })
    throw e
  }
}