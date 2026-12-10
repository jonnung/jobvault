// 서버 안 예약기: 켜 둔 동안 1분마다 확인해, 정한 시각이 지났고 오늘 아직 안 했으면 새 공고 찾기를 한 번 시작한다.
// 서버가 꺼져 있던 시간은 따라잡지 않는다. 켜졌을 때 오늘 몫이 남아 있으면 그때 한 번 한다
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import * as s from '../shared/schema/index.ts'
import { abs } from '../core/store.ts'
import { decideScheduled, localDate, type RunStamp } from '../core/schedule.ts'
import { detectAgents, runningIds, startResearch, RunError, type AgentId } from './runner.ts'

export const SCHEDULE_TICK_MS = 60_000

function readSettings(root: string): s.Settings | null {
  try {
    const p = abs(root, 'settings.json')
    if (!existsSync(p)) return null
    const r = s.settings.safeParse(JSON.parse(readFileSync(p, 'utf8')))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

function readRunStamps(root: string): RunStamp[] {
  const dir = abs(root, 'runs')
  if (!existsSync(dir)) return []
  const out: RunStamp[] = []
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const r = s.run.safeParse(JSON.parse(readFileSync(join(dir, f), 'utf8')))
      if (r.success) out.push({ task: r.data.task, startedAt: r.data.startedAt })
    } catch { /* 읽지 못한 기록은 건너뛴다 */ }
  }
  return out
}

export function startScheduler(root: string, repoRoot: string): () => void {
  let attemptedDate: string | null = null
  const tick = () => {
    try {
      const settings = readSettings(root)
      if (!settings?.schedule.enabled) return
      const now = new Date()
      const base = { schedule: settings.schedule, now, runs: readRunStamps(root), busy: runningIds().length > 0, attemptedDate }
      // 에이전트 확인은 프로세스를 띄우므로 시각이 되고 다른 조건이 맞을 때만 한다
      const pre = decideScheduled({ ...base, agentReady: true })
      if (!pre.run) return
      const agent: AgentId = settings.defaultAgent ?? 'claude-code'
      const info = detectAgents(false, root).find((a) => a.id === agent)
      if (!decideScheduled({ ...base, agentReady: Boolean(info?.ready) }).run) return
      try {
        startResearch({ root, repoRoot, agent, task: 'find-jobs' })
      } catch (e) {
        if (e instanceof RunError && e.code === 'busy') return // 다음 확인 때 다시 본다
        attemptedDate = localDate(now) // 켜 둔 공고 소스가 없는 것처럼 바로 안 풀리는 문제는 오늘 다시 시도하지 않는다
        console.warn(`jobvault: 예약한 새 공고 찾기를 시작하지 못했습니다: ${(e as Error).message}`)
      }
    } catch (e) {
      console.warn(`jobvault: 예약 확인 중 오류: ${(e as Error).message}`)
    }
  }
  const timer = setInterval(tick, SCHEDULE_TICK_MS)
  timer.unref()
  setTimeout(tick, 5_000).unref() // 켜자마자 오늘 몫이 남았는지 한 번 본다
  return () => clearInterval(timer)
}
