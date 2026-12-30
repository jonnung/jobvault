// 조사 단계 조립(docs/model-mode.md §3.7): prepare/find-jobs work, update-jobs work.
// 파이프라인들(pipelines/)이 stages.ts 를 쓰므로, 조립은 stages.ts 가 아니라 여기에 둔다(순환 피하기).
// 스크립트 실행·로그인 확인은 deps 로 바꿀 수 있다(시험에서 가짜로 바꾼다).
import * as ops from '../../core/ops.ts'
import { prefilterInbox } from '../../core/prefilter.ts'
import * as s from '../../shared/schema/index.ts'
import { abs, readJson } from '../../core/store.ts'
import { LIMITS, computeTodo, type CompanyTodo, type Todo } from '../../core/todo.ts'
import { ModelError } from './client.ts'
import { readManualSources } from './pipelines/manual.ts'
import { judgeAll } from './pipelines/judge.ts'
import { scoreFit } from './pipelines/fit.ts'
import { importResume, prepApplication, updateApplication } from './pipelines/single.ts'
import { rereadAll } from './pipelines/reread.ts'
import { mergeCompany, researchCompany, researchCompanies, type ResearchDeps } from './pipelines/company.ts'
import { prepareQuery } from './pipelines/prepare.ts'
import { type ScriptRunner } from './scripts.ts'
import { type StageCtx, forEachItem, step } from './stages.ts'

export type ResearchStageDeps = { run?: ScriptRunner; research?: ResearchDeps; onBatch?: (files: string[]) => void }
export type SingleTaskDeps = ResearchStageDeps & {
  extractText?: (file: string) => Promise<string | null>
  commute?: (ids: string[] | null) => Promise<void>
  rescore?: { ids: string[] }
}

// heal_policy(docs/model-mode.md §1): 모델 실행은 스크립트를 고치지 않는다.
// 고장 신호마다 failed step 을 남기고 안내만 한다. 나머지 단계는 계속한다.
export function markHealFailed(ctx: StageCtx, heal: Todo['heal']): void {
  for (const h of heal) {
    step(ctx, {
      skill: h.skill,
      phase: null,
      status: 'failed',
      note: `스크립트 고장(${h.script}): 모델 실행은 고치지 않습니다. 하네스(Claude Code·Codex)로 실행해 고쳐 주세요`,
    })
    ctx.log(`${h.skill}/${h.script} 스크립트 고장 신호 ${h.count}건: 모델 실행은 고치지 않고 하네스로 고쳐야 합니다`)
  }
}

// 한 단계의 예외는 ModelError/ValidationError 만 로그로 남기고 넘어간다(파이프라인 대부분은 안 던진다).
// ModelError kind 'aborted' 는 멈추고(return), 그 밖의 예외(프로그램 오류)는 그대로 던진다
async function guard(ctx: StageCtx, label: string, fn: () => Promise<void>): Promise<'ok' | 'abort' | 'failed'> {
  try {
    await fn()
    return 'ok'
  } catch (e) {
    if (e instanceof ModelError) {
      if (e.kind === 'aborted') return 'abort'
      ctx.log(`${label} 실패: ${e.message}`)
      return 'failed'
    }
    if (e instanceof ops.ValidationError) {
      ctx.log(`${label} 실패: ${e.message}`)
      return 'failed'
    }
    throw e
  }
}

export async function runResearchStage(
  ctx: StageCtx,
  task: 'find-jobs' | 'update-jobs',
  phase: 'prepare' | 'work',
  o: { skip: string[]; ids: string[] | null },
  deps?: ResearchStageDeps,
): Promise<void> {
  ctx.log(`모델 실행: ${task} ${phase}`)
  let todo = computeTodo(ctx.root, ctx.repoRoot, task, { runId: ctx.runId, skip: o.skip, ids: o.ids })

  if (phase === 'prepare') {
    // prepareQuery 가 소스마다 step(phase 'prepare') running → done/failed 를 남긴다
    await forEachItem(ctx, '검색 인자 정하기', todo.queryNeeded, (skill) => prepareQuery(ctx, skill))
    return
  }

  if (task === 'find-jobs') {
    markHealFailed(ctx, todo.heal)
    if (ctx.signal.aborted) return
    // 1. 스크립트 없는 소스 읽기 → 대기열에 넣은 공고도 judge 되게 todo 를 다시 구한다
    const r = await guard(ctx, '수동 소스 읽기', () => readManualSources(ctx, todo.manualSources, deps?.run ? { run: deps.run } : undefined).then(() => {}))
    if (r === 'abort') return
    // 자동 수집에서 이미 읽은 상세가 수동 예산으로 돌아가지 않도록 수동 수집 뒤에 거른다.
    if (todo.manualSources.length) {
      const pre = prefilterInbox(ctx.root, 'system')
      if (pre.removed.length) ctx.log(`collect  조건에 안 맞는 공고 ${pre.removed.length}건을 뺐습니다(${[...new Set(pre.removed.map((r) => r.note))].join(', ')}). 남은 것 ${pre.left}건`)
    }
    todo = computeTodo(ctx.root, ctx.repoRoot, task, { runId: ctx.runId, skip: o.skip, ids: o.ids })
    if (ctx.signal.aborted) return
    // 2. 공고 고르기
    const judged = await guard(ctx, '공고 고르기', async () => {
      deps?.onBatch?.(todo.judge.map(item => item.file))
      const { created } = await judgeAll(ctx, todo.judge)
      // 3. 이번에 만든 공고의 적합도(job-fit 스킬, phase 없음)
      if (created.length > 0) {
        let scored = 0
        const fits = await forEachItem(ctx, '적합도 매기기', created, async (jobId) => {
          if (await scoreFit(ctx, jobId) === 'scored') scored++
        })
        const missing = created.length - fits.ok
        step(ctx, { skill: 'job-fit', phase: null, status: missing ? 'failed' : scored ? 'done' : 'skipped', updated: scored,
          note: missing ? `적합도 미완료 ${missing}건` : '' })
      }
    })
    if (judged === 'abort') return
    if (ctx.signal.aborted) return
    // 4. 회사 조사 대상은 fit 이 끝난 뒤 다시 구한 todo 의 companies(§3.7 4~5단계)
    todo = computeTodo(ctx.root, ctx.repoRoot, task, { runId: ctx.runId, skip: o.skip, ids: o.ids })
    if (ctx.signal.aborted) return
    await guard(ctx, '회사 조사', () => researchCompanies(ctx, todo.companies, deps?.research))
    return
  }

  // update-jobs work
  markHealFailed(ctx, todo.heal)
  if (ctx.signal.aborted) return
  await guard(ctx, '다시 읽기', () => rereadAll(ctx, todo.reread, deps?.run ? { run: deps.run } : undefined))
  if (ctx.signal.aborted) return
  // rereadAll 뒤 todo 를 다시 구할 필요가 없다: update-jobs 의 companies 는 이번 실행의 runId 와 상관없이
  //(data 의 회사 파일과 열린 공고) 계산되는데, reread 는 회사 목록을 바꾸지 않는다(공고 칸만 고친다).
  // fit 은 update-jobs 에 없고, 새 공고도 생기지 않는다. 그래서 같은 todo 의 companies 를 그대로 쓴다
  await guard(ctx, '회사 조사', () => researchCompanies(ctx, todo.companies, deps?.research))
}

// 단일 작업 조립(docs/model-mode.md §3.7): runner 의 startAgentRun 이 부른다(task 값은 runner 의 Task 와 같다).
// commute 는 모델을 쓰지 않고 deps.commute(기계가 scripts/commute.ts 를 돌린다)만 부른다.
export async function runSingleTask(
  ctx: StageCtx,
  task: 'import-job' | 'rescore-jobs' | 'research-company' | 'import-resume' | 'commute' | 'update-application' | 'prep-application',
  o: { target: string | null; note: string | null; skills: string[] },
  deps?: SingleTaskDeps,
): Promise<void> {
  switch (task) {
    case 'import-job': {
      const id = s.jobId.parse(o.target)
      const job = s.job.parse(readJson(abs(ctx.root, `jobs/${id}.json`)))
      const company = s.company.parse(readJson(abs(ctx.root, `companies/${job.companyId}.json`)))
      // 독립된 작업 하나가 실패해도 다른 소스의 결과는 보존한다.
      const attempt = async (skill: string, work: () => Promise<void>) => {
        if (ctx.signal.aborted) return
        step(ctx, { skill, phase: null, status: 'running' })
        try {
          await work()
          step(ctx, { skill, phase: null, status: 'done', updated: 1 })
        } catch (error) {
          const note = error instanceof Error ? error.message : '작업 실패'
          ctx.log(skill + ' 실패: ' + note)
          step(ctx, { skill, phase: null, status: 'failed', note })
        }
      }
      let merge = o.skills.includes('company-merge')
      for (const skill of o.skills) {
        if (skill === 'company-merge') continue
        await attempt(skill, async () => {
          if (skill === 'job-fit') {
            if (await scoreFit(ctx, id) !== 'scored') throw new Error('적합도 근거가 부족합니다.')
            return
          }
          const status = await researchCompany(ctx, { id: company.id, name: company.name, skill, reason: 'missing' }, deps?.research)
          if (status === 'ok') merge = true
          if (status === 'failed' || status === 'login-required') throw new Error(status === 'failed' ? '회사 조사 실패' : '로그인이 필요합니다.')
        })
      }
      if (merge) await attempt('company-merge', () => mergeCompany(ctx, company.id))
      return
    }
    case 'rescore-jobs': {
      const ids = deps?.rescore?.ids ?? []
      const pending = new Set(ids)
      const progress = () => step(ctx, { skill: 'job-fit', phase: null, status: 'running', updated: ids.length - pending.size, note: `다시 매길 공고 ${ids.length}건` })
      progress()
      for (let offset = 0; offset < ids.length; offset += LIMITS.rescore) {
        const batch = ids.slice(offset, offset + LIMITS.rescore)
        const result = await forEachItem(ctx, '적합도 다시 매기기', batch, async id => {
          if (await scoreFit(ctx, id) !== 'skipped') pending.delete(id)
          progress()
        })
        if (result.stopped) break
      }
      const failed = pending.size > 0
      step(ctx, { skill: 'job-fit', phase: null, status: failed ? 'failed' : 'done', updated: ids.length - pending.size,
        note: failed ? `미완료 ${pending.size}건: ${[...pending].slice(0, 10).join(', ')}` : `다시 매길 공고 ${ids.length}건` })
      return
    }
    case 'import-resume':
      await importResume(ctx, o.target, deps?.extractText === undefined ? undefined : { extractText: deps.extractText })
      return
    case 'update-application': {
      if (o.target === null) throw new ops.ValidationError('지원 기록', [{ path: 'target', message: '대상 지원을 정해 주세요' }])
      if (o.note === null) throw new ops.ValidationError('지원 기록', [{ path: 'note', message: '사용자가 적은 내용이 없습니다' }])
      await updateApplication(ctx, o.target, o.note)
      return
    }
    case 'prep-application': {
      if (o.target === null) throw new ops.ValidationError('지원 기록', [{ path: 'target', message: '대상 지원을 정해 주세요' }])
      await prepApplication(ctx, o.target)
      return
    }
    case 'research-company': {
      if (o.target === null) throw new ops.ValidationError('회사', [{ path: 'target', message: '조사할 회사를 정해 주세요' }])
      // todo 는 runResearchStage 의 computeTodo 와 같은 모양: 회사 파일에서 이름을 읽어 소스마다 하나
      const company = s.company.parse(readJson(abs(ctx.root, `companies/${o.target}.json`)))
      const todos: CompanyTodo[] = o.skills.map((skill) => ({ id: company.id, name: company.name, skill, reason: 'missing' }))
      await researchCompanies(ctx, todos, deps?.research)
      return
    }
    case 'commute': {
      // 모델 없이 기계 단계만(docs/model-mode.md §3.7). runner 가 scripts/commute.ts 를 돌리는 함수를 넘긴다
      if (!deps?.commute) throw new Error('출퇴근 기계 단계를 넘기지 않았습니다')
      await deps.commute(o.target === null ? null : [o.target])
      return
    }
  }
}