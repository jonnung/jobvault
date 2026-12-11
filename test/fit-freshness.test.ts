import { describe, expect, it } from 'vitest'
import { isFitStale, isPrepStale, profileBasisAt } from '../src/shared/fitFreshness.ts'

describe('profileBasisAt', () => {
  it('me, career, preferences 중 가장 늦은 updatedAt을 고른다', () => {
    expect(profileBasisAt([
      { updatedAt: '2026-12-10T09:00:00+09:00' }, // 2026-12-10T00:00:00Z
      { updatedAt: '2026-12-09T20:00:00Z' },
      null,
    ])).toBe('2026-12-10T00:00:00.000Z')
  })

  it('없거나 읽을 수 없는 시각은 건너뛴다', () => {
    expect(profileBasisAt([null, undefined, { updatedAt: '어제' }])).toBeNull()
  })
})

describe('isFitStale', () => {
  // 기준 2026-12-10T00:00:00Z
  it('기준보다 먼저 매긴 적합도는 낡았다(시간대가 달라도 된다)', () => {
    expect(isFitStale({ scoredAt: '2026-12-09T23:59:59+00:00' }, '2026-12-10T09:00:00+09:00')).toBe(true)
  })

  it('같은 시각이거나 뒤에 매긴 적합도는 낡지 않았다', () => {
    expect(isFitStale({ scoredAt: '2026-12-10T00:00:00Z' }, '2026-12-10T00:00:00Z')).toBe(false)
    expect(isFitStale({ scoredAt: '2026-12-10T00:00:01Z' }, '2026-12-10T00:00:00Z')).toBe(false)
  })

  it('적합도가 없거나 기준 시각이 없으면 낡음이 아니다(「없음」과 구분한다)', () => {
    expect(isFitStale(null, '2026-12-10T00:00:00Z')).toBe(false)
    expect(isFitStale({ scoredAt: '2026-12-09T00:00:00Z' }, null)).toBe(false)
  })
})

describe('isPrepStale', () => {
  it('지원 준비도 같은 기준으로 낡음을 계산한다', () => {
    expect(isPrepStale({ at: '2026-12-09T12:00:00+09:00' }, '2026-12-10T00:00:00Z')).toBe(true)
    expect(isPrepStale({ at: '2026-12-10T00:00:00Z' }, '2026-12-10T00:00:00Z')).toBe(false)
    expect(isPrepStale(null, '2026-12-10T00:00:00Z')).toBe(false)
  })
})
