import { describe, expect, it } from 'vitest'
import { joinReasons, passesFilter, splitReasons, staleJobs, stepId, suggestAvoid, triagePatch } from '../src/web/lib/triage.ts'

const skipped = (reason: string | null, stack: string[]) => ({ triage: 'skipped' as const, skipReason: reason, stack })
const base = { skills: ['React', 'TypeScript'], avoid: [] as string[], dismissed: new Set<string>() }

describe('suggestAvoid: 피할 것과 기술 이름 견주기', () => {
  const three = (stack: string[]) => [skipped('기술 스택', stack), skipped('기술 스택', stack), skipped('기술 스택', stack)]

  it('JavaScript가 피할 것에 있어도 Java 제안은 나온다', () => {
    const out = suggestAvoid({ ...base, jobs: three(['Java', 'Spring']), avoid: ['JavaScript 위주 공고'] }).stack
    expect(out.map((i) => i.label)).toEqual(['Java', 'Spring'])
  })

  it('MongoDB가 피할 것에 있어도 go 제안은 나온다', () => {
    const out = suggestAvoid({ ...base, jobs: three(['go']), avoid: ['MongoDB 위주 공고'] }).stack
    expect(out.map((i) => i.label)).toEqual(['go'])
  })

  it('같은 기술이 피할 것에 있으면 대소문자와 「위주 공고」 유무와 상관없이 뺀다', () => {
    expect(suggestAvoid({ ...base, jobs: three(['Java']), avoid: ['java 위주 공고'] }).stack).toEqual([])
    expect(suggestAvoid({ ...base, jobs: three(['Java']), avoid: ['Java'] }).stack).toEqual([])
  })
})

describe('suggestAvoid: 기술 스택', () => {
  it('기술 스택으로 뺀 공고가 3건 미만이면 제안하지 않는다', () => {
    const jobs = [skipped('기술 스택', ['Java', 'Spring']), skipped('기술 스택', ['Java', 'Spring'])]
    expect(suggestAvoid({ ...base, jobs }).stack).toEqual([])
  })

  it('내 기술에 없고 2건 이상에 나온 기술만 모은다(많이 나온 순)', () => {
    const jobs = [
      skipped('기술 스택', ['Java', 'Spring', 'React']),
      skipped('기술 스택', ['java', 'Spring', 'Oracle']),
      skipped('기술 스택', ['Java', 'Kotlin']),
    ]
    const out = suggestAvoid({ ...base, jobs }).stack
    expect(out.map((i) => i.text)).toEqual(['Java 위주 공고', 'Spring 위주 공고'])
  })

  it('한 공고에 같은 기술이 두 번 적혀도 한 번으로 센다', () => {
    const jobs = [skipped('기술 스택', ['Go', 'go']), skipped('기술 스택', ['Rust']), skipped('기술 스택', ['Rust'])]
    expect(suggestAvoid({ ...base, jobs }).stack.map((i) => i.label)).toEqual(['Rust'])
  })

  it('이미 피할 것에 있거나 넣지 않기로 닫은 기술은 뺀다', () => {
    const jobs = [skipped('기술 스택', ['Java', 'PHP']), skipped('기술 스택', ['Java', 'PHP']), skipped('기술 스택', ['Java', 'PHP'])]
    const out = suggestAvoid({ ...base, jobs, avoid: ['Java 위주 공고'], dismissed: new Set(['stack:php']) })
    expect(out.stack).toEqual([])
  })

  it('제외가 아닌 공고나 다른 이유의 공고는 세지 않는다', () => {
    const jobs = [
      skipped('거리', ['Java']), skipped('거리', ['Java']), skipped('거리', ['Java']),
      { triage: 'later' as const, skipReason: '기술 스택', stack: ['Java'] },
    ]
    expect(suggestAvoid({ ...base, jobs }).stack).toEqual([])
  })

  it('최대 4개까지만 제안한다', () => {
    const stack = ['A', 'B', 'C', 'D', 'E', 'F']
    const jobs = [skipped('기술 스택', stack), skipped('기술 스택', stack), skipped('기술 스택', stack)]
    expect(suggestAvoid({ ...base, jobs }).stack).toHaveLength(4)
  })
})

describe('suggestAvoid: 직접 적기', () => {
  it('같은 글이 2번 이상이면 그 글을 제안한다(대소문자와 앞뒤 공백 무시)', () => {
    const jobs = [skipped('재택 불가', []), skipped(' 재택 불가 ', []), skipped('야근 많음', [])]
    expect(suggestAvoid({ ...base, jobs }).custom.map((i) => i.text)).toEqual(['재택 불가'])
  })

  it('마감이나 삭제처럼 공고의 상태를 적은 이유는 조건이 아니므로 제안하지 않는다', () => {
    const jobs = ['마감', '마감', '삭제됨', '삭제됨', '채용 마감', '채용 마감'].map((r) => skipped(r, []))
    expect(suggestAvoid({ ...base, jobs }).custom).toEqual([])
  })

  it('고르기 목록의 이유는 직접 적은 글로 보지 않는다', () => {
    const jobs = [skipped('거리', []), skipped('거리', [])]
    expect(suggestAvoid({ ...base, jobs }).custom).toEqual([])
  })

  it('이미 피할 것에 있거나 닫은 글은 다시 제안하지 않는다', () => {
    const jobs = [skipped('재택 불가', []), skipped('재택 불가', [])]
    expect(suggestAvoid({ ...base, jobs, avoid: ['재택 불가'] }).custom).toEqual([])
    expect(suggestAvoid({ ...base, jobs, dismissed: new Set(['custom:재택 불가']) }).custom).toEqual([])
  })
})

describe('분류 계산', () => {
  it('같은 분류를 다시 고르면 분류 전으로 돌리고 이유를 비운다', () => {
    expect(triagePatch('skipped', 'skipped')).toEqual({ triage: 'new', skipReason: null })
    expect(triagePatch('skipped', 'later')).toEqual({ triage: 'later', skipReason: null })
  })

  it('거르기에 남는지: 「제외 빼고」는 제외만 빠진다', () => {
    expect(passesFilter('all', 'skipped')).toBe(false)
    expect(passesFilter('all', 'interested')).toBe(true)
    expect(passesFilter('new', 'later')).toBe(false)
  })

  it('제외한 이유를 여러 개 한 칸에 넣고 다시 읽는다', () => {
    expect(joinReasons(['거리', '연봉', ' 재택 불가 ', '거리', ''])).toBe('거리, 연봉, 재택 불가')
    expect(joinReasons(['', ' '])).toBeNull()
    expect(splitReasons('거리, 연봉')).toEqual(['거리', '연봉'])
    expect(splitReasons('거리')).toEqual(['거리'])
    expect(splitReasons(null)).toEqual([])
  })

  it('이유가 여럿이어도 하나씩 세어 제안한다', () => {
    const jobs = [skipped('거리, 기술 스택', ['Java']), skipped('기술 스택, 재택 불가', ['Java']), skipped('재택 불가, 기술 스택', ['Go'])]
    const out = suggestAvoid({ ...base, jobs })
    expect(out.stack.map((i) => i.label)).toEqual(['Java'])
    expect(out.custom.map((i) => i.text)).toEqual(['재택 불가'])
  })

  it('선택 이동은 끝에서 멈추고, 선택이 없으면 j는 처음 k는 끝', () => {
    expect(stepId(['a', 'b'], 'b', 1)).toBe('b')
    expect(stepId(['a', 'b'], 'a', -1)).toBe('a')
    expect(stepId(['a', 'b'], null, 1)).toBe('a')
    expect(stepId(['a', 'b'], null, -1)).toBe('b')
    expect(stepId([], null, 1)).toBeNull()
  })
})

describe('staleJobs', () => {
  const now = Date.parse('2026-12-20T00:00:00Z')
  const j = (triage: 'new' | 'later', viewedAt: string | null, createdAt: string) => ({ triage, viewedAt, createdAt })
  it('14일을 넘기고 분류 전이며 열어 보지 않은 공고만 고른다', () => {
    const list = [
      j('new', null, '2026-12-05T00:00:00Z'), // 15일
      j('new', null, '2026-12-06T00:00:00Z'), // 정확히 14일은 아직
      j('new', '2026-12-10T00:00:00Z', '2026-11-01T00:00:00Z'), // 열어 봄
      j('later', null, '2026-11-01T00:00:00Z'), // 분류함
    ]
    expect(staleJobs(list, now)).toEqual([list[0]])
  })
})
