// 공고를 발견한 날 계산. 공고가 사이트에 올라온 날이 아니라 jobvault가 처음 찾은 때다
import type { Job } from './types.ts'
import { daysUntil, todayIso } from './format.ts'

type Found = Pick<Job, 'id' | 'createdAt' | 'sources'>

// 출처 중 가장 먼저 찾은 때. 상세의 「찾음」과 같은 기준이고, 출처에 없으면 기록을 만든 때
export function foundMs(job: Found): number {
  const times = job.sources.map((s) => Date.parse(s.foundAt)).filter(Number.isFinite)
  return times.length > 0 ? Math.min(...times) : Date.parse(job.createdAt)
}

// 이 컴퓨터 시각 기준의 날짜(YYYY-MM-DD)
export function foundDay(job: Found): string {
  return todayIso(new Date(foundMs(job)))
}

export function foundDayLabel(day: string, today = todayIso()): string {
  const left = daysUntil(day, today)
  if (left === 0) return '오늘'
  if (left === -1) return '어제'
  return day.slice(0, 4) === today.slice(0, 4) ? day.slice(5) : day
}

// 최근에 발견한 것이 먼저. 같은 때면 나중에 받은 번호가 먼저
export function byFoundDesc(a: Found, b: Found): number {
  return foundMs(b) - foundMs(a) || b.id.localeCompare(a.id, undefined, { numeric: true })
}

// 이미 발견순으로 놓인 목록을 날짜별로 묶는다
export function groupByFoundDay<T extends Found>(jobs: readonly T[]): { day: string; jobs: T[] }[] {
  const out: { day: string; jobs: T[] }[] = []
  for (const j of jobs) {
    const day = foundDay(j)
    const last = out.at(-1)
    if (last?.day === day) last.jobs.push(j)
    else out.push({ day, jobs: [j] })
  }
  return out
}
