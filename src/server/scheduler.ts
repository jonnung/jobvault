import { startRun, finishRun } from '../core/ops.ts'
// 서버 안 예약기: 켜 둔 동안 1분마다 확인해, 정한 시각이 지났고 오늘 아직 안 했으면 새 공고 찾기나 공고 업데이트를 한 번 시작한다.
// 서버가 꺼져 있던 시간은 따라잡지 않는다. 켜졌을 때 오늘 몫이 남아 있으면 그때 한 번 한다
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import * as s from '../shared/schema/index.ts'
import { abs } from '../core/store.ts'
import { decideScheduled, localDate, type RunStamp, type ScheduledTask } from '../core/schedule.ts'
import { selection, readRunSettings, runningIds, startResearch, RunError } from './runner.ts'

export const SCHEDULE_TICK_MS = 60_000

function readRunStamps(root: string): RunStamp[] {
  const dir = abs(root, 'runs')
  if (!existsSync(dir)) return []
  const out: RunStamp[] = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const r = s.run.safeParse(JSON.parse(readFileSync(join(dir, f), 'utf8')))
      if (r.success) out.push({ task: r.data.task, startedAt: r.data.startedAt, partial: r.data.partial, refreshed: r.data.steps.some((x) => x.phase === 'refresh' && x.status === 'done') })
    } catch { /* 읽지 못한 기록은 건너뛴다 */ }
  }
  return out
}

const LABEL: Record<ScheduledTask, string> = { 'find-jobs': '새 공고 찾기', 'update-jobs': '공고 업데이트' }

export function startScheduler(root: string, repoRoot: string): () => void {
  const attempted: Record<ScheduledTask, string | null> = { 'find-jobs': null, 'update-jobs': null }
  const check = (task: ScheduledTask, settings: s.Settings) => {
    const now = new Date()
    const schedule = task === 'find-jobs' ? settings.schedule : settings.updateSchedule
    // 에이전트 확인은 프로세스를 띄우므로 여기서는 준비된 것으로 보고, 시작할 때 실행기가 확인한다
    const pre = decideScheduled({ task, schedule, now, runs: readRunStamps(root), busy: runningIds().length > 0, agentReady: true, attemptedDate: attempted[task] })
    if (!pre.run) return
    try {
      startResearch({ root, repoRoot, task })
    } catch (e) {
      if (e instanceof RunError && e.code === 'busy') return // 다음 확인 때 다시 본다
      attempted[task] = localDate(now) // 켜 둔 공고 소스가 없는 것처럼 바로 안 풀리는 문제는 오늘 다시 시도하지 않는다
      const { id } = startRun(root, { mode: 'button', ...selection(settings), task, skills: [] }, 'system')
      finishRun(root, id, 'failed', [`예약 실행 실패: ${(e as Error).message}`], 'system')
      console.warn(`jobvault: 예약한 ${LABEL[task]}를 시작하지 못했습니다: ${(e as Error).message}`)
    }
  }
  const tick = () => {
    try {
      const settings = readRunSettings(root)
      if (!settings) return
      check('find-jobs', settings)
      check('update-jobs', settings)
    } catch (e) {
      console.warn(`jobvault: 예약 확인 중 오류: ${(e as Error).message}`)
    }
  }
  const timer = setInterval(tick, SCHEDULE_TICK_MS)
  timer.unref()
  const first = setTimeout(tick, 5_000).unref() // 켜자마자 오늘 몫이 남았는지 한 번 본다
  return () => { clearTimeout(first); clearInterval(timer) }
}
