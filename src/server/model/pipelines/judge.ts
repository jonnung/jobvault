// 공고 고르기 파이프라인(docs/model-mode.md §3.7). 대기열(inbox)의 공고 하나를 모델이 판단해 공고로 더하거나 seen으로 뺀다.
import { existsSync } from 'node:fs'
import { z } from 'zod'
import { isoDate } from '../../../shared/schema/common.ts'
import * as ops from '../../../core/ops.ts'
import { addSeen } from '../../../core/seen.ts'
import { type InboxItem } from '../../../core/inbox.ts'
import { addressOf } from '../../../core/refresh.ts'
import { abs, readJson } from '../../../core/store.ts'
import { COMMON_RULES, clip, skillSection } from '../prompts.ts'
import { findCompanyByName, newCompanyId } from '../companies.ts'
import { redact } from '../../cliUsage.ts'
import { type StageCtx, step, forEachItem } from '../stages.ts'

// 모델이 뽑는 공고 정보. id, url, 출처, postingId, runId, 좌표는 서버가 채우므로 묻지 않는다
export const judgeJob = z.strictObject({
  title: z.string().min(1),
  companyName: z.string().min(1),
  companyIdSuggestion: z.string().nullable(),
  companyAddress: z.string().nullable(),
  employmentType: z.enum(['full-time', 'contract', 'intern', 'part-time', 'freelance', 'unknown']),
  experience: z.strictObject({ min: z.int().min(0).nullable(), max: z.int().min(0).nullable(), any: z.boolean(), newGradOk: z.boolean() }),
  location: z.strictObject({ text: z.string() }),
  remote: z.enum(['none', 'hybrid', 'remote', 'unknown']),
  salaryText: z.string().nullable(),
  stack: z.array(z.string()),
  summary: z.string(),
  duties: z.array(z.string()),
  hiring: z.strictObject({ steps: z.array(z.string()), notes: z.array(z.string()) }).nullable(),
  requirements: z.array(z.string()),
  preferred: z.array(z.string()),
  deadline: z.strictObject({ date: isoDate.nullable(), rolling: z.boolean() }),
})

export const judgeOutput = z
  .strictObject({
    decision: z.enum(['add', 'mismatch', 'closed']),
    note: z.string(),
    job: judgeJob.nullable(),
  })
  .refine((o) => o.decision !== 'add' || o.job !== null, { message: 'decision이 add이면 job이 있어야 합니다', path: ['job'] })

// judgeItem의 결과. 'failed'는 없다: 항목 실패는 forEachItem이 로그에 남기고 다음 항목으로 넘어간다
export type JudgeResult = { action: 'created' | 'source-added' | 'seen' | 'created-possible-duplicate' | 'skipped'; id: string }

// 배열에서 빈 글자를 뺀다(규격이 nonEmpty인 칸들)
const cleanList = (list: string[]): string[] => list.map((s) => s.trim()).filter((s) => s !== '')

export async function judgeItem(ctx: StageCtx, item: InboxItem): Promise<JudgeResult> {
  const system = [
    COMMON_RULES,
    skillSection(ctx.repoRoot, 'find-jobs', '1. 공고 고르기'),
    skillSection(ctx.repoRoot, item.skill, 'jv로 더하기'),
  ].join('\n\n')
  const prefsPath = abs(ctx.root, 'profile/preferences.json')
  const prefs = existsSync(prefsPath) ? clip(JSON.stringify(readJson(prefsPath), null, 2), 12_000) : '(없음)'
  const inbox = clip(JSON.stringify(readJson(abs(ctx.root, item.file)), null, 2), 30_000)
  const user = `### 찾는 조건\n${prefs}\n\n### 대기열 파일\n${inbox}`
  const out = await ctx.client.callJson({
    label: `공고 고르기 ${item.skill}`,
    system,
    user,
    schema: judgeOutput,
    schemaName: 'judge_output',
    maxTokens: 2000,
    signal: ctx.signal,
  })

  if (out.decision !== 'add') {
    // 뺀 공고: seen에 남기고 'skipped'(대기열 파일은 addSeen이 지운다)
    addSeen(ctx.root, [{ url: item.url, skill: item.skill, title: item.title, reason: out.decision, note: out.note }], ctx.actor)
    return { action: 'skipped', id: '' }
  }
  const job = out.job
  if (job === null) throw new ops.ValidationError('공고 고르기', [{ path: 'job', message: 'decision이 add인데 job이 없습니다' }])

  // 출처: skill/site/url은 대기열 항목에서, postingId는 대기열 파일의 상세(없으면 목록 카드)에서. 모델 출력이 아니다
  const file = readJson(abs(ctx.root, item.file)) as { detail?: Record<string, unknown> | null; listItem?: Record<string, unknown> | null }
  const rawPostingId = (file.detail as Record<string, unknown> | null | undefined)?.postingId ?? (file.listItem as Record<string, unknown> | null | undefined)?.postingId
  const postingId = typeof rawPostingId === 'string' && rawPostingId !== '' ? rawPostingId : null

  // 회사 이름: 대기열 상세에 소스별 회사 칸(company, companyName)이 있으면 그 값을 쓴다(사이트 구조화 데이터라 확실하다).
  // 모델이 빈 이름이나 'REDACTED' 같은 지어낸 이름을 내는 것을 막는다
  const rawCompanyName = file.detail?.company ?? file.detail?.companyName
  const inboxCompanyName = typeof rawCompanyName === 'string' ? rawCompanyName.trim() : ''
  const companyName = inboxCompanyName !== '' ? inboxCompanyName : job.companyName

  const foundByName = findCompanyByName(ctx.root, companyName)
  const companyId = foundByName ?? newCompanyId(ctx.root, job.companyIdSuggestion, companyName)
  const isNewCompany = foundByName === null && !existsSync(abs(ctx.root, `companies/${companyId}.json`))

  const result = ops.addJob(
    ctx.root,
    {
      title: job.title,
      companyId,
      companyName,
      source: { skill: item.skill, site: item.site, url: item.url, postingId },
      employmentType: job.employmentType,
      experience: job.experience,
      location: { text: job.location.text, coords: null },
      remote: job.remote,
      salaryText: job.salaryText,
      stack: cleanList(job.stack),
      summary: job.summary,
      duties: cleanList(job.duties),
      hiring: job.hiring === null ? null : { steps: cleanList(job.hiring.steps), notes: cleanList(job.hiring.notes) },
      requirements: cleanList(job.requirements),
      preferred: cleanList(job.preferred),
      deadline: { date: job.deadline.date, rolling: job.deadline.rolling },
      runId: ctx.runId,
    },
    ctx.actor,
  )
  // 회사 주소: 사이트 상세에 실린 근무지를 먼저 쓴다. 모델이 옮겨 적지 않아도 남고, 이미 있던 회사도 비어 있으면 채운다
  const filled = ops.fillCompanyAddress(ctx.root, companyId, file.detail ? addressOf(file.detail) : null, ctx.actor)
    || ops.fillCompanyAddress(ctx.root, companyId, job.companyAddress, ctx.actor)
  // 새 회사면 자세하지 않은 주소라도 적어 둔다
  if (!filled && isNewCompany && job.companyAddress !== null && job.companyAddress.trim() !== '') {
    ops.upsertCompany(ctx.root, { id: companyId, name: companyName, address: { text: job.companyAddress, coords: null } }, ctx.actor)
  }
  return { action: result.action, id: result.id }
}

// 대기열 전체를 소스(스킬)별로 묶어 판단한다. 소스마다 step(phase 'judge')을 남긴다.
// 한 항목의 실패(ModelError/ValidationError)는 건너뛴다(forEachItem). created는 이번에 새로 만든 공고 id(적합도 단계의 입력).
// created-possible-duplicate도 이번에 새로 만든 공고라(created-possible-duplicate 포함) created에 넣는다.
export async function judgeAll(ctx: StageCtx, items: InboxItem[]): Promise<{ created: string[] }> {
  const bySkill = new Map<string, InboxItem[]>()
  for (const it of items) {
    const list = bySkill.get(it.skill)
    if (list) list.push(it)
    else bySkill.set(it.skill, [it])
  }
  const created: string[] = []
  for (const [skill, list] of bySkill) {
    step(ctx, { skill, phase: 'judge', status: 'running' })
    let added = 0
    let updated = 0
    let note = ''
    const r = await forEachItem(ctx, `공고 고르기 ${skill}`, list, async (item) => {
      const { action, id } = await judgeItem(ctx, item).catch((e: unknown) => {
        const reason = e instanceof ops.ValidationError ? e.issues.map(i => i.path).join(', ') : e instanceof Error ? e.message : '판단 실패'
        if (!note) note = redact(`${item.file}: ${reason}`).slice(0, 250)
        throw e
      })
      if (action === 'created' || action === 'created-possible-duplicate') {
        added++
        created.push(id)
      } else {
        updated++
      }
    })
    step(ctx, { skill, phase: 'judge', status: r.failed > 0 || r.stopped !== null ? 'failed' : 'done', added, updated, note })
  }
  return { created }
}
