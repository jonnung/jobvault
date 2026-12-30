import { describe, expect, it } from 'vitest'
import { decideScheduled, localDate, type ScheduleInput } from '../src/core/schedule.ts'
import { GOOD_FIT_SCORE, appleScriptString, notificationText, notifyArgs, summarizeRun } from '../src/core/notify.ts'
import * as s from '../src/shared/schema/index.ts'

const base: ScheduleInput = {
  task: 'find-jobs',
  schedule: { enabled: true, time: '09:00' },
  now: new Date(2026, 11, 6, 9, 30),
  runs: [],
  busy: false,
  agentReady: true,
  attemptedDate: null,
}

describe('decideScheduled', () => {
  it('켜져 있고 시각이 지났고 오늘 실행이 없으면 시작한다', () => {
    expect(decideScheduled(base)).toEqual({ run: true })
  })
  it('꺼져 있거나 시각 전이면 시작하지 않는다', () => {
    expect(decideScheduled({ ...base, schedule: { enabled: false, time: '09:00' } })).toEqual({ run: false, why: 'off' })
    expect(decideScheduled({ ...base, now: new Date(2026, 11, 6, 8, 59) })).toEqual({ run: false, why: 'not-yet' })
    expect(decideScheduled({ ...base, now: new Date(2026, 11, 6, 9, 0) })).toEqual({ run: true })
  })
  it('같은 날 시작한 새 공고 찾기가 있으면 다시 하지 않는다. 다른 날이나 다른 작업은 센다', () => {
    const today = new Date(2026, 11, 6, 7, 0).toISOString()
    const yesterday = new Date(2026, 11, 5, 23, 0).toISOString()
    expect(decideScheduled({ ...base, runs: [{ task: 'find-jobs', startedAt: today }] })).toEqual({ run: false, why: 'done-today' })
    expect(decideScheduled({ ...base, runs: [{ task: 'find-jobs', startedAt: yesterday }, { task: 'update-jobs', startedAt: today }] })).toEqual({ run: true })
  })
  it('실행 중이거나 에이전트가 준비되지 않았으면 건너뛴다', () => {
    expect(decideScheduled({ ...base, busy: true })).toEqual({ run: false, why: 'busy' })
    expect(decideScheduled({ ...base, agentReady: false })).toEqual({ run: false, why: 'agent-not-ready' })
  })
  it('오늘 시작하려다 실패한 날은 다시 시도하지 않고, 다음 날에는 푼다', () => {
    expect(decideScheduled({ ...base, attemptedDate: localDate(base.now) })).toEqual({ run: false, why: 'attempted' })
    expect(decideScheduled({ ...base, attemptedDate: '2026-12-05' })).toEqual({ run: true })
  })
  it('공고 업데이트는 새 공고 찾기와 따로 세고, 정한 시각 뒤에 시작한 것만 오늘 몫으로 본다', () => {
    const night: ScheduleInput = { ...base, task: 'update-jobs', schedule: { enabled: true, time: '22:00' }, now: new Date(2026, 11, 6, 22, 1) }
    const at = (h: number, m = 0) => new Date(2026, 11, 6, h, m).toISOString()
    expect(decideScheduled({ ...night, now: new Date(2026, 11, 6, 21, 59) })).toEqual({ run: false, why: 'not-yet' })
    expect(decideScheduled({ ...night, runs: [{ task: 'find-jobs', startedAt: at(22) }, { task: 'update-jobs', startedAt: at(11) }] })).toEqual({ run: true })
    expect(decideScheduled({ ...night, runs: [{ task: 'update-jobs', startedAt: at(22) }] })).toEqual({ run: false, why: 'done-today' })
    expect(decideScheduled({ ...night, busy: true })).toEqual({ run: false, why: 'busy' })
  })
  it('공고 업데이트는 마지막으로 전체를 다시 읽은 날부터 정한 날수가 지나야 시작한다', () => {
    const on = (d: number, more: object = {}) => ({ task: 'update-jobs', startedAt: new Date(2026, 11, d, 22, 0).toISOString(), refreshed: true, ...more })
    const night = (d: number, runs: ScheduleInput['runs']) => decideScheduled({ ...base, task: 'update-jobs', schedule: { enabled: true, time: '22:00', everyDays: 4 }, now: new Date(2026, 11, d, 22, 1), runs })
    expect(night(6, [])).toEqual({ run: true })
    expect(night(9, [on(6)])).toEqual({ run: false, why: 'not-due' })
    expect(night(10, [on(6)])).toEqual({ run: true })
    // 낮에 직접 누른 전체 업데이트도 주기에 넣고, 고른 공고만 한 것과 끝까지 못 읽은 것은 넣지 않는다
    expect(night(10, [on(6), { ...on(10), startedAt: new Date(2026, 11, 10, 11, 0).toISOString() }])).toEqual({ run: false, why: 'done-today' })
    expect(night(10, [on(6), on(9, { partial: true }), on(9, { refreshed: false })])).toEqual({ run: true })
  })
  it('시각 형식이 잘못되면 시작하지 않는다', () => {
    expect(decideScheduled({ ...base, schedule: { enabled: true, time: '25:00' } })).toEqual({ run: false, why: 'off' })
  })
})

describe('알림 문장', () => {
  const jobs = [
    { runId: 'RUN-1', fit: { score: GOOD_FIT_SCORE } },
    { runId: 'RUN-1', fit: { score: GOOD_FIT_SCORE - 1 } },
    { runId: 'RUN-1', fit: null },
    { runId: 'RUN-2', fit: { score: 99 } },
  ]
  it('이번 실행이 더한 공고와 잘 맞는 것을 센다', () => {
    const sum = summarizeRun(jobs, 'RUN-1', [{ added: 0, updated: 0 }])
    expect(sum).toEqual({ added: 3, good: 1, updated: 0 })
    expect(notificationText('find-jobs', 'done', sum)).toBe('새 공고 3건, 잘 맞는 것 1건')
  })
  it('대기열 수집 수를 신규 등록 수에 더하지 않는다', () => {
    const collected = { phase: 'collect', added: 27, updated: 0 }
    const judged = { phase: 'judge', added: 17, updated: 0 }
    expect(summarizeRun([], 'RUN-1', [collected, judged]).added).toBe(17)
    expect(summarizeRun([], 'RUN-1', [collected]).added).toBe(0)
    expect(summarizeRun([], 'RUN-1', [{ added: 3, updated: 0 }]).added).toBe(3)
  })
  it('실패는 끝나지 못했다고 알린다', () => {
    expect(notificationText('find-jobs', 'failed', { added: 0, good: 0, updated: 0 })).toBe('공고 찾기가 끝나지 못했습니다')
    expect(notificationText('update-jobs', 'failed', { added: 0, good: 0, updated: 0 })).toBe('공고 업데이트가 끝나지 못했습니다')
  })
  it('조사가 아닌 작업은 알리지 않는다', () => {
    expect(notificationText('update-application', 'done', { added: 0, good: 0, updated: 0 })).toBeNull()
  })
  it('따옴표와 역슬래시를 이스케이프하고 줄바꿈은 공백으로 바꾼다', () => {
    expect(appleScriptString('a"b\\c\nd')).toBe('"a\\"b\\\\c d"')
    const args = notifyArgs('x" & (do shell script "id") & "')
    expect(args[0]).toBe('-e')
    expect(args[1]).toBe('display notification "x\\" & (do shell script \\"id\\") & \\"" with title "구직관리"')
  })
})

describe('규격 호환', () => {
  it('예전 settings와 지원 기록이 그대로 통과하고 기본값이 채워진다', () => {
    const meta = { schemaVersion: 1, createdAt: '2026-12-05T11:56:04+09:00', updatedAt: '2026-12-05T11:56:04+09:00', updatedBy: 'user' }
    const st = s.settings.parse({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system' })
    expect(st.schedule).toEqual({ enabled: false, time: '09:00' })
    expect(st.updateSchedule).toEqual({ enabled: false, time: '22:00', everyDays: 4 })
    expect(st.updateLimit).toBe(200)
    expect(s.settings.parse({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', updateSchedule: { enabled: true, time: '22:00' } }).updateSchedule.everyDays).toBe(4)
    expect(st.notify).toBe(true)
    expect(s.settings.safeParse({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', schedule: { enabled: true, time: '9:00' } }).success).toBe(false)
  })
})
