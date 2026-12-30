// 매일 자동 실행: 지금 새 공고 찾기나 공고 업데이트를 시작할지 정하는 순수 함수. 서버의 예약기(src/server/scheduler.ts)가 1분마다 부른다
export type ScheduleSettings = { enabled: boolean; time: string }
export type ScheduledTask = 'find-jobs' | 'update-jobs'
// partial: 고른 공고만 다룬 실행. refreshed: 공고 다시 읽기를 끝까지 한 실행
export type RunStamp = { task: string; startedAt: string; partial?: boolean; refreshed?: boolean }

// 내 컴퓨터 시간대의 날짜(YYYY-MM-DD)
export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function minutesOf(time: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(time)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? h * 60 + min : null
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)
}

export type ScheduleInput = {
  task: ScheduledTask
  schedule: ScheduleSettings & { everyDays?: number } // everyDays: 공고 업데이트를 며칠마다 할지. 없으면 매일
  now: Date
  runs: RunStamp[] // 지금까지의 실행 기록
  busy: boolean // 이미 실행 중인 작업이 있다
  agentReady: boolean
  attemptedDate: string | null // 오늘 시작하려다 실패해 더 시도하지 않기로 한 날짜(서버가 켜져 있는 동안만 기억한다)
}

export type ScheduleVerdict = { run: true } | { run: false; why: 'off' | 'not-yet' | 'done-today' | 'not-due' | 'attempted' | 'busy' | 'agent-not-ready' }

export function decideScheduled(i: ScheduleInput): ScheduleVerdict {
  const at = minutesOf(i.schedule.time)
  if (!i.schedule.enabled || at === null) return { run: false, why: 'off' }
  if (i.now.getHours() * 60 + i.now.getMinutes() < at) return { run: false, why: 'not-yet' }
  const day = localDate(i.now)
  const runs = i.runs.filter((r) => r.task === i.task && !r.partial).map((r) => ({ ...r, day: localDate(new Date(r.startedAt)) }))
  if (i.task === 'update-jobs') {
    // 마지막으로 전체를 끝까지 다시 읽은 날부터 센다. 직접 누른 것도 센다. 실패한 날은 세지 않아 다음 날 다시 한다
    const last = runs.filter((r) => r.refreshed).map((r) => r.day).sort().at(-1)
    if (last && daysBetween(last, day) < (i.schedule.everyDays ?? 1)) return { run: false, why: last === day ? 'done-today' : 'not-due' }
  }
  // 새 공고 찾기는 오늘 한 것이면 언제든, 공고 업데이트는 정한 시각 뒤에 시작한 것이면(실패해도) 오늘은 다시 하지 않는다
  const minute = (d: Date) => d.getHours() * 60 + d.getMinutes()
  if (runs.some((r) => r.day === day && (i.task === 'find-jobs' || minute(new Date(r.startedAt)) >= at))) return { run: false, why: 'done-today' }
  if (i.attemptedDate === day) return { run: false, why: 'attempted' }
  if (i.busy) return { run: false, why: 'busy' }
  if (!i.agentReady) return { run: false, why: 'agent-not-ready' }
  return { run: true }
}
