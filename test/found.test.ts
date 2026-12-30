import { describe, expect, it } from 'vitest'
import { byFoundDesc, foundDay, foundDayLabel, foundMs, groupByFoundDay } from '../src/web/lib/found.ts'
import type { Job } from '../src/web/lib/types.ts'

// 오프셋 없는 시각은 이 컴퓨터 시각으로 읽히므로 시간대와 상관없이 같은 날이 된다
const job = (id: string, createdAt: string, ...found: string[]) =>
  ({ id, createdAt, sources: found.map((foundAt) => ({ foundAt })) }) as unknown as Job

describe('발견한 날', () => {
  it('출처 중 가장 먼저 찾은 때를 쓰고, 출처가 없으면 만든 때를 쓴다', () => {
    expect(foundDay(job('J-0001', '2026-12-28T09:00:00', '2026-12-28T09:00:00', '2026-12-27T23:59:00'))).toBe('2026-12-27')
    expect(foundMs(job('J-0001', '2026-12-28T09:00:00'))).toBe(Date.parse('2026-12-28T09:00:00'))
  })

  it('오늘, 어제, 그 밖의 날, 다른 해를 나눠 적는다', () => {
    expect(foundDayLabel('2027-01-01', '2027-01-01')).toBe('오늘')
    expect(foundDayLabel('2026-12-31', '2027-01-01')).toBe('어제')
    expect(foundDayLabel('2026-12-09', '2026-12-28')).toBe('12-09')
    expect(foundDayLabel('2026-12-30', '2027-01-01')).toBe('2026-12-30')
  })

  it('최근 것부터 놓고 날짜별로 묶는다. 같은 때면 나중 번호가 먼저', () => {
    const jobs = [
      job('J-0001', '2026-12-27T09:00:00', '2026-12-27T09:00:00'),
      job('J-0002', '2026-12-28T09:00:00', '2026-12-28T09:00:00'),
      job('J-0003', '2026-12-28T09:00:00', '2026-12-28T09:00:00'),
    ].sort(byFoundDesc)
    expect(groupByFoundDay(jobs).map((g) => [g.day, g.jobs.map((j) => j.id)])).toEqual([
      ['2026-12-28', ['J-0003', 'J-0002']],
      ['2026-12-27', ['J-0001']],
    ])
  })
})
