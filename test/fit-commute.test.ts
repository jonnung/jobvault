// 회사 위치와 출퇴근 감점: 주소 고르기, 적합도에 한 번만 반영하기, 못 잰 회사 다시 잡기
import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { addressOf } from '../src/core/refresh.ts'
import { computeTodo } from '../src/core/todo.ts'
import { commuteAddress, commuteCut, fitWithCommute, isRegionOnly, isStreetAddress } from '../src/shared/commute.ts'
import { scoreFit } from '../src/server/model/pipelines/fit.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'

const by = 'agent:test'
let root: string
let seq = 0

const preferences = {
  roles: ['백엔드 개발'], experienceRange: { min: 5, max: 15, includeAny: true }, skills: [], locations: ['서울'], remote: 'any',
  employmentTypes: ['full-time'], salaryMin: null, avoid: [], commute: { from: '잠실역', fromCoords: null, maxMinutes: 60, mode: 'transit' },
}
const read = (rel: string) => JSON.parse(readFileSync(join(root, rel), 'utf8'))
const add = (companyId: string, over: Record<string, unknown> = {}) => ops.addJob(root, {
  title: `백엔드 개발자 ${++seq}`, companyId, companyName: companyId, requirements: ['Python API 개발'],
  source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${seq}` }, ...over,
}, by).id
const measure = (id: string, minutes: number, from = '잠실역') => ops.upsertCompany(root, { id, name: id, commute: { minutes, route: '', via: 'naver', mode: 'transit', from, basis: '검색한 시각 출발', measuredAt: '2026-12-28', legs: [], url: null } }, by)
const fit = (score = 90) => ({ score, reasons: ['Python 경력이 맞는다'], gaps: [], scoredAt: '2026-12-01T00:00:00+09:00' })

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-fit-commute-')), 'data')
  ops.initVault(root)
  ops.setSingle(root, 'preferences', preferences, by)
})

describe('주소 고르기', () => {
  it('도로명과 지번만 자세한 주소로 본다', () => {
    for (const t of ['서울 강남구 테헤란로518, 4층', '서울 강남구 언주로174길 8', '(07325) 서울 영등포구 의사당대로 83', '서울 서초구 방배동 757-1 한샘빌딩', '서울 성동구 성수동1가 656-75']) expect(isStreetAddress(t), t).toBe(true)
    for (const t of ['서울 강남구', '서울/전체', '서울 압구정', '명동사옥', '분당 최대 1.5만 건의 트래픽을 처리합니다', '유스페이스1 A동 605호', null]) expect(isStreetAddress(t), String(t)).toBe(false)
  })
  it('구까지만 있는 글을 가린다', () => {
    for (const t of ['서울 강남구', '서울/강남구', '서울특별시 전체', '경기 성남시 분당구', '서울']) expect(isRegionOnly(t), t).toBe(true)
    for (const t of ['서울 압구정', '서울 강남구 테헤란로 518', '명동사옥']) expect(isRegionOnly(t), t).toBe(false)
  })
  it('회사 주소, 공고 근무지 순으로 쓰고 구까지만 있으면 재지 않는다', () => {
    expect(commuteAddress('서울 중구 세종대로 1', ['서울 강남구 역삼로 2'])).toBe('서울 중구 세종대로 1')
    expect(commuteAddress('서울 강남구', ['서울 강남구', '서울 강남구 역삼로 2'])).toBe('서울 강남구 역삼로 2')
    expect(commuteAddress(null, ['서울 강남구'])).toBeNull()
    expect(commuteAddress('(07325) 서울 영등포구 의사당대로 83, 4층', [])).toBe('서울 영등포구 의사당대로 83, 4층')
    expect(commuteAddress('서울 강남구', [])).toBeNull()
  })
  it('사이트마다 다른 자리의 주소를 읽는다', () => {
    expect(addressOf({ address: '서울 중구 세종대로 1' })).toBe('서울 중구 세종대로 1')
    expect(addressOf({ posting: { address: '서울 중구 세종대로 1' } })).toBe('서울 중구 세종대로 1')
    expect(addressOf({ address: '', fields: { 근무지역: '서울 중구' } })).toBeNull()
    expect(addressOf({ address: '왕십리로 115, 2층', locationText: '서울 성동구' })).toBe('서울 성동구 왕십리로 115, 2층')
    expect(addressOf({ address: '왕십리로 115, 2층' })).toBeNull()
  })
  it('빈 주소와 구까지만 있는 주소만 채운다', () => {
    ops.upsertCompany(root, { id: 'a', name: 'a' }, by)
    expect(ops.fillCompanyAddress(root, 'a', '서울 중구', by)).toBe(false)
    expect(ops.fillCompanyAddress(root, 'a', '서울 중구 세종대로 1', by)).toBe(true)
    expect(ops.fillCompanyAddress(root, 'a', '서울 강남구 역삼로 2', by)).toBe(false)
    expect(read('companies/a.json').address.text).toBe('서울 중구 세종대로 1')
  })
})

describe('출퇴근 감점', () => {
  it('멀수록 더 깎는다', () => {
    expect([70, 71, 77, 78, 87, 88, 140].map((m) => commuteCut(m, 70))).toEqual([0, 10, 10, 25, 25, 40, 40])
  })
  it('두 번 반영하지 않는다', () => {
    const once = fitWithCommute(fit(), 90, 70)
    expect(once.score).toBe(50)
    expect(fitWithCommute(once, 90, 70)).toEqual(once)
  })
  it('시간과 한도가 달라지면 이전 감점과 문구를 교체한다', () => {
    const base = { ...fit(), gaps: ['경력 확인'] }
    const old = fitWithCommute(base, 90, 60)
    const changed = fitWithCommute(old, 65, 60)
    expect(changed).toEqual({ ...base, score: 80, gaps: ['경력 확인', '출퇴근 65분으로 한도 60분을 넘는다'] })
    expect(fitWithCommute(changed, 65, 70)).toEqual(base)
    expect(fitWithCommute(old, null, 60)).toEqual(fitWithCommute(base, null, 60))
  })
  it('0점으로 잘리면 실제로 깎은 점수만 복원하고 옛 0점은 추측하지 않는다', () => {
    const zero = fitWithCommute(fit(16), 90, 60)
    expect(zero.score).toBe(0)
    expect(fitWithCommute(zero, 90, 60)).toEqual(zero)
    expect(fitWithCommute(zero, 65, 60).score).toBe(6)
    expect(fitWithCommute(zero, 50, 60)).toEqual(fit(16))
    const legacy = { ...fit(0), gaps: ['출퇴근 90분으로 한도 60분을 넘는다'] }
    expect(fitWithCommute(legacy, 50, 60)).toEqual(fit(0))
  })
  it('이미 잰 회사의 새 공고와 다시 매긴 공고에도 들어간다', () => {
    ops.upsertCompany(root, { id: 'a', name: 'a' }, by)
    measure('a', 90)
    const first = add('a', { fit: fit() })
    expect(read(`jobs/${first}.json`).fit).toMatchObject({ score: 50, gaps: ['출퇴근 90분으로 한도 60분을 넘는다'] })
    ops.setJob(root, first, { fit: fit(80) }, by)
    expect(read(`jobs/${first}.json`).fit.score).toBe(40)
  })
  it('시간을 모르면 걸리는 점으로 알리고, 재고 나면 지우며 채점 시각은 그대로 둔다', () => {
    const id = add('a', { fit: fit() })
    expect(read(`jobs/${id}.json`).fit.gaps[0]).toContain('출퇴근 미확인')
    const path = join(root, 'jobs', `${id}.json`)
    const old = read(`jobs/${id}.json`)
    old.fit.scoredAt = '2026-12-01T00:00:00+09:00'
    writeFileSync(path, JSON.stringify(old))
    measure('a', 50)
    expect(ops.applyCommute(root, 'a', by)).toEqual([id])
    expect(read(`jobs/${id}.json`).fit).toMatchObject({ score: 90, gaps: [], scoredAt: '2026-12-01T00:00:00+09:00' })
    expect(ops.applyCommute(root, 'a', by)).toEqual([])
  })
  it('원격 공고와 출발지가 다른 측정은 깎지 않는다', () => {
    ops.upsertCompany(root, { id: 'a', name: 'a' }, by)
    measure('a', 90, '합정역')
    expect(read(`jobs/${add('a', { fit: fit() })}.json`).fit.score).toBe(90)
    measure('a', 90)
    expect(read(`jobs/${add('a', { fit: fit(), remote: 'remote' })}.json`).fit).toMatchObject({ score: 90, gaps: [] })
  })
})

describe('잴 회사 고르기', () => {
  it('구에서 상세 주소로 보완하면 기존 측정을 버리고 같은 출발지에서도 다시 잰다', () => {
    ops.upsertCompany(root, { id: 'a', name: 'a', address: { text: '서울 중구', coords: null } }, by)
    measure('a', 90)
    const id = add('a', { fit: fit() })
    const address = '서울 중구 세종대로 1'
    expect(ops.fillCompanyAddress(root, 'a', address, by)).toBe(true)
    expect(computeTodo(root, process.cwd(), 'find-jobs').commute).toEqual([{ id: 'a', name: 'a', address }])
    expect(read('companies/a.json').commute).toBeNull()
    measure('a', 50)
    expect(ops.applyCommute(root, 'a', by)).toEqual([id])
    expect(read(`jobs/${id}.json`).fit).toMatchObject({ score: 90, gaps: [] })
  })
  it('공고 찾기가 전에 못 잰 회사도 잡고, 제외한 공고와 위치를 모르는 회사는 뺀다', () => {
    add('street', { location: { text: '서울 강남구 역삼로 2', coords: null } })
    add('region', { location: { text: '서울 강남구', coords: null } })
    ops.setJob(root, add('skipped', { location: { text: '서울 중구 세종대로 1', coords: null } }), { triage: 'skipped' }, by)
    expect(computeTodo(root, process.cwd(), 'find-jobs').commute).toEqual([{ id: 'street', name: 'street', address: '서울 강남구 역삼로 2' }])
  })
  it('한 번에 열 곳까지만 다시 잰다', () => {
    for (let i = 0; i < 12; i++) add(`c${i}`, { location: { text: `서울 강남구 역삼로 ${i + 1}`, coords: null } })
    expect(computeTodo(root, process.cwd(), 'find-jobs').commute).toHaveLength(10)
  })
})

describe('내용이 빈 공고', () => {
  const score = (client: FakeModelClient, id: string) => scoreFit({ root, repoRoot: process.cwd(), runId: null, actor: by, client, log: () => {}, signal: new AbortController().signal }, id)
  it('모델에 묻지 않고, 옛 점수가 있으면 지운다', async () => {
    const id = add('a', { requirements: ['해외여행 및 건강상 결격사유가 없는 자', '남성의 경우 병역필 또는 면제자', '대졸(4년제) 이상'], fit: fit(100) })
    const client = new FakeModelClient({ responses: [] })
    expect(await score(client, id)).toBe('no-info')
    expect(client.calls).toHaveLength(0)
    expect(read(`jobs/${id}.json`).fit).toBeNull()
  })
  it('하는 일이 한 줄이라도 있으면 매긴다', async () => {
    const id = add('a', { requirements: ['대졸 이상', '백엔드 개발 경력 5년 이상'] })
    expect(await score(new FakeModelClient({ responses: [{ score: 70, reasons: ['백엔드 경력이 맞는다'], gaps: [] }] }), id)).toBe('scored')
  })
})
