// 모델 실행 단계의 공통부(docs/model-mode.md §3.7): 실행 기록(step)과 항목 돌리기(forEachItem)
import * as ops from '../../core/ops.ts'
import { ModelError, type ModelClient } from './client.ts'

export type StageCtx = {
  root: string
  repoRoot: string
  runId: string | null
  actor: string
  client: Pick<ModelClient, 'callJson' | 'webResearch'>
  log: (text: string) => void
  signal: AbortSignal
}

// 실행 기록에 단계 남김. runId가 없으면 아무것도 안 한다. stepRun 실패는 삼키고 로그만 남긴다(던지지 않는다)
export function step(ctx: StageCtx, s: { skill: string; phase: ops.Phase | null; status: 'running' | 'done' | 'failed' | 'skipped'; added?: number; updated?: number; note?: string }): void {
  if (!ctx.runId) return
  try {
    ops.stepRun(ctx.root, ctx.runId, { skill: s.skill, phase: s.phase, status: s.status, added: s.added, updated: s.updated, note: s.note }, ctx.actor)
  } catch (e) {
    ctx.log(`단계 기록 실패(${s.skill}): ${e instanceof Error ? e.message : String(e)}`)
  }
}

export type ItemRunResult = { ok: number; failed: number; stopped: 'abort' | 'breaker' | null }

const BREAKER_AT = 5

// 항목을 차례로 돈다. ModelError/ValidationError는 로그에 남기고 다음 항목으로 넘어간다.
// 다른 예외(프로그램 오류)는 그대로 던진다. ModelError kind 'aborted'는 실패로 세지 않고 멈춘다.
// 연속 BREAKER_AT번 실패하면 멈추고(breaker), ctx.signal이 abort면 멈춘다(abort).
export async function forEachItem<T>(ctx: StageCtx, label: string, items: T[], fn: (item: T) => Promise<void>): Promise<ItemRunResult> {
  let ok = 0
  let failed = 0
  let consecutive = 0
  for (let idx = 0; idx < items.length; idx++) {
    if (ctx.signal.aborted) return { ok, failed, stopped: 'abort' }
    try {
      await fn(items[idx] as T)
      ok++
      consecutive = 0
    } catch (e) {
      if (e instanceof ModelError && e.kind === 'aborted') return { ok, failed, stopped: 'abort' }
      if (!(e instanceof ModelError) && !(e instanceof ops.ValidationError)) throw e
      failed++
      consecutive++
      ctx.log(`${label} 실패: ${e.message}`)
      if (consecutive >= BREAKER_AT) {
        ctx.log(`연속 ${BREAKER_AT}번 실패해 ${label} 을 멈춥니다. 남은 ${items.length - idx - 1}건은 다음 실행에서 합니다`)
        return { ok, failed, stopped: 'breaker' }
      }
    }
  }
  return { ok, failed, stopped: null }
}
