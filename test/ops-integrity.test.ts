// 공고 합치기, 지원 기록, 대기열, 한 파일짜리 설정의 결함을 고정하는 시험
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { check } from '../src/core/check.ts'
import { listInbox, writeInbox } from '../src/core/inbox.ts'
import { abs } from '../src/core/store.ts'

let root: string
const by = 'agent:test'
const read = (rel: string) => JSON.parse(readFileSync(join(root, rel), 'utf8'))
const write = (rel: string, v: unknown) => writeFileSync(join(root, rel), JSON.stringify(v, null, 2) + '\n')

// ValidationError의 항목 글을 모은다. 거절했으면 그 이유, 거절하지 않았으면 빈 글
const rejection = (fn: () => unknown): string => {
  try {
    fn()
    return ''
  } catch (e) {
    if (!(e instanceof ops.ValidationError)) throw e
    return e.issues.map((i) => i.message).join(' / ')
  }
}

const job = (n: number, title: string, companyId = 'noeul-labs', extra: Record<string, unknown> = {}) => ({
  title,
  companyId,
  companyName: companyId,
  source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${n}`, ...extra },
})

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-')), 'data')
  ops.initVault(root)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('addJob: 같은 출처 판정', () => {
  it('다른 회사의 같은 공고 번호는 다른 공고로 만든다', () => {
    const a = ops.addJob(root, { title: '백엔드 개발자', companyId: 'a-co', companyName: 'A사', source: { skill: 'source-career-pages', site: 'A사 채용', url: 'https://a-co.com/jobs/12', postingId: '12' } }, by)
    const b = ops.addJob(root, { title: '프론트엔드 개발자', companyId: 'b-co', companyName: 'B사', source: { skill: 'source-career-pages', site: 'B사 채용', url: 'https://b-co.com/careers/12', postingId: '12' } }, by)
    expect(a).toEqual({ action: 'created', id: 'J-0001' })
    expect(b).toEqual({ action: 'created', id: 'J-0002' })
    expect(read('jobs/J-0001.json').sources).toHaveLength(1)
  })

  it('같은 회사, 같은 스킬의 같은 공고 번호는 주소가 달라도 같은 공고다', () => {
    ops.addJob(root, job(1, '백엔드 개발자', 'noeul-labs', { postingId: '1' }), by)
    const r = ops.addJob(root, { ...job(1, '백엔드 개발자', 'noeul-labs', { postingId: '1' }), source: { skill: 'source-wanted', site: '원티드', url: 'https://www.wanted.co.kr/wd/1?lang=en', postingId: '1' } }, by)
    expect(r).toEqual({ action: 'seen', id: 'J-0001' })
  })

  it('빈 공고 번호는 같은 공고의 근거가 아니다', () => {
    ops.addJob(root, { title: '백엔드 개발자', companyId: 'a-co', companyName: 'A사', source: { skill: 'source-career-pages', site: 'A사 채용', url: 'https://a-co.com/jobs/x', postingId: '' } }, by)
    const r = ops.addJob(root, { title: '디자이너', companyId: 'a-co', source: { skill: 'source-career-pages', site: 'A사 채용', url: 'https://a-co.com/jobs/y', postingId: '' } }, by)
    expect(r).toEqual({ action: 'created', id: 'J-0002' })
    expect(read('jobs/J-0001.json').sources[0].postingId).toBeNull()
  })

  it('예전 데이터에 남은 빈 공고 번호("")도 읽기가 깨지지 않는다', () => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
    const j = read('jobs/J-0001.json')
    write('jobs/J-0001.json', { ...j, sources: [{ ...j.sources[0], postingId: '' }] })
    expect(ops.loadJobs(root)[0]!.sources[0]!.postingId).toBeNull()
    expect(check(root).issues.filter((i) => i.level === 'error')).toEqual([])
    const r = ops.addJob(root, { ...job(2, '디자이너'), source: { ...job(2, '디자이너').source, postingId: '' } }, by)
    expect(r.action).toBe('created')
  })

  it('같은 회사의 시니어와 주니어 공고는 합치지 않고 후보로 올린다', () => {
    ops.addJob(root, job(1, '시니어 백엔드 개발자'), by)
    const r = ops.addJob(root, { title: '주니어 백엔드 개발자', companyId: 'noeul-labs', source: { skill: 'source-saramin', site: '사람인', url: 'https://saramin.co.kr/x?rec_idx=2' } }, by)
    expect(r).toEqual({ action: 'created-possible-duplicate', id: 'J-0002', duplicates: ['J-0001'] })
  })
})

describe('mergeJobs: 무결성', () => {
  const three = () => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
    ops.addJob(root, job(2, '디자이너'), by)
    ops.addJob(root, job(3, '데이터 분석가'), by)
  }

  it('자기 자신에게 합치기를 거절한다', () => {
    three()
    expect(() => ops.mergeJobs(root, 'J-0001', 'J-0001', by)).toThrow(ops.ValidationError)
  })

  it('남길 공고가 이미 합쳐진 공고면 거절한다', () => {
    three()
    ops.mergeJobs(root, 'J-0001', 'J-0002', by)
    expect(rejection(() => ops.mergeJobs(root, 'J-0002', 'J-0003', by))).toContain('J-0002는 이미 J-0001에 합쳐졌습니다')
    expect(read('jobs/J-0003.json').mergedInto).toBeNull()
  })

  it('흡수할 공고가 이미 합쳐진 공고면 거절한다', () => {
    three()
    ops.mergeJobs(root, 'J-0001', 'J-0002', by)
    expect(rejection(() => ops.mergeJobs(root, 'J-0003', 'J-0002', by))).toContain('J-0002는 이미 J-0001에 합쳐졌습니다')
    expect(read('jobs/J-0002.json').mergedInto).toBe('J-0001')
  })

  it('다른 공고의 중복 후보에서 흡수된 id를 남길 id로 바꾸고, 자기 자신을 가리키면 뺀다', () => {
    three()
    ops.setJob(root, 'J-0003', { possibleDuplicateOf: ['J-0002'] }, by)
    ops.setJob(root, 'J-0001', { possibleDuplicateOf: ['J-0002'] }, by)
    ops.setJob(root, 'J-0002', { possibleDuplicateOf: ['J-0001', 'J-0003'] }, by)
    ops.mergeJobs(root, 'J-0001', 'J-0002', by)
    expect(read('jobs/J-0003.json').possibleDuplicateOf).toEqual(['J-0001'])
    expect(read('jobs/J-0001.json').possibleDuplicateOf).toEqual(['J-0003'])
    expect(read('jobs/J-0002.json').possibleDuplicateOf).toEqual([])
    expect(check(root).issues.filter((i) => i.level === 'error')).toEqual([])
  })

  it('같은 주소의 출처는 하나만 남긴다(흡수할 공고 안에 겹친 것도)', () => {
    three()
    const j2 = read('jobs/J-0002.json')
    write('jobs/J-0002.json', { ...j2, sources: [j2.sources[0], { ...j2.sources[0], url: 'https://wanted.co.kr/wd/2/?utm_source=x' }, { ...j2.sources[0], url: 'https://wanted.co.kr/wd/1' }] })
    ops.mergeJobs(root, 'J-0001', 'J-0002', by)
    expect(read('jobs/J-0001.json').sources.map((x: { url: string }) => x.url)).toEqual(['https://www.wanted.co.kr/wd/1', 'https://www.wanted.co.kr/wd/2'])
  })

  it('흡수할 공고에 먼저 합쳐져 있던 공고는 남길 공고를 가리키게 옮긴다(사슬을 만들지 않는다)', () => {
    three()
    ops.mergeJobs(root, 'J-0002', 'J-0003', by)
    ops.mergeJobs(root, 'J-0001', 'J-0002', by)
    expect(read('jobs/J-0003.json').mergedInto).toBe('J-0001')
    expect(check(root).issues.filter((i) => i.level === 'error')).toEqual([])
  })
})

describe('setJob: 잠긴 필드와 mergedInto', () => {
  beforeEach(() => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
    ops.addJob(root, job(2, '디자이너'), by)
    ops.addJob(root, job(3, '데이터 분석가'), by)
  })

  it('id, createdAt은 바꿀 수 없다', () => {
    expect(() => ops.setJob(root, 'J-0001', { id: 'J-0009' }, by)).toThrow(ops.ValidationError)
    expect(() => ops.setJob(root, 'J-0001', { createdAt: '2020-01-01T00:00:00+09:00' }, by)).toThrow(ops.ValidationError)
    expect(read('jobs/J-0001.json').id).toBe('J-0001')
  })

  it('mergedInto를 자기 자신, 없는 공고, 이미 합쳐진 공고로 바꾸지 못한다', () => {
    expect(() => ops.setJob(root, 'J-0001', { mergedInto: 'J-0001' }, by)).toThrow(ops.ValidationError)
    expect(() => ops.setJob(root, 'J-0001', { mergedInto: 'J-0099' }, by)).toThrow(ops.ValidationError)
    ops.setJob(root, 'J-0002', { mergedInto: 'J-0003' }, by)
    expect(() => ops.setJob(root, 'J-0001', { mergedInto: 'J-0002' }, by)).toThrow(ops.ValidationError)
    expect(read('jobs/J-0001.json').mergedInto).toBeNull()
  })

  it('다른 공고가 합쳐져 있는 공고를 다시 합쳐진 공고로 바꾸지 못한다', () => {
    ops.setJob(root, 'J-0002', { mergedInto: 'J-0003' }, by)
    expect(() => ops.setJob(root, 'J-0003', { mergedInto: 'J-0001' }, by)).toThrow(ops.ValidationError)
  })

  it('mergedInto를 null로 되돌리는 것(떼어 내기)은 된다', () => {
    ops.setJob(root, 'J-0002', { mergedInto: 'J-0003' }, by)
    ops.setJob(root, 'J-0002', { mergedInto: null }, by)
    expect(read('jobs/J-0002.json').mergedInto).toBeNull()
  })
})

describe('check: 합치기 관계', () => {
  beforeEach(() => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
    ops.addJob(root, job(2, '디자이너'), by)
    ops.addJob(root, job(3, '데이터 분석가'), by)
  })

  it('자기 자신을 가리키는 mergedInto를 잡는다', () => {
    write('jobs/J-0001.json', { ...read('jobs/J-0001.json'), mergedInto: 'J-0001' })
    expect(check(root).issues.some((i) => i.file === 'jobs/J-0001.json' && i.path === 'mergedInto' && i.level === 'error')).toBe(true)
  })

  it('합쳐진 공고를 가리키는 mergedInto(사슬)를 잡는다', () => {
    write('jobs/J-0002.json', { ...read('jobs/J-0002.json'), mergedInto: 'J-0003' })
    write('jobs/J-0001.json', { ...read('jobs/J-0001.json'), mergedInto: 'J-0002' })
    const errs = check(root).issues.filter((i) => i.level === 'error')
    expect(errs.some((i) => i.file === 'jobs/J-0001.json' && i.path === 'mergedInto')).toBe(true)
    expect(errs.some((i) => i.file === 'jobs/J-0002.json')).toBe(false)
  })

  it('없는 합쳐진 대상을 잡는다', () => {
    write('jobs/J-0001.json', { ...read('jobs/J-0001.json'), mergedInto: 'J-0099' })
    expect(check(root).issues.map((i) => i.message)).toContain('합쳐진 대상 공고 J-0099가 없습니다')
  })

  it('중복 후보가 자기 자신이나 합쳐진 공고를 가리키면 알린다', () => {
    write('jobs/J-0002.json', { ...read('jobs/J-0002.json'), mergedInto: 'J-0003' })
    write('jobs/J-0001.json', { ...read('jobs/J-0001.json'), possibleDuplicateOf: ['J-0001', 'J-0002'] })
    const here = check(root).issues.filter((i) => i.file === 'jobs/J-0001.json' && i.path === 'possibleDuplicateOf')
    expect(here).toHaveLength(2)
  })
})

describe('check: 그 밖의 음성 사례', () => {
  beforeEach(() => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
  })

  it('경력 최소가 최대보다 크면 오류', () => {
    write('jobs/J-0001.json', { ...read('jobs/J-0001.json'), experience: { min: 5, max: 3, any: false, newGradOk: false } })
    expect(check(root).issues).toContainEqual(expect.objectContaining({ level: 'error', path: 'experience' }))
  })

  it('상시 채용인데 마감일이 있으면 경고', () => {
    write('jobs/J-0001.json', { ...read('jobs/J-0001.json'), deadline: { date: '2026-12-31', rolling: true } })
    expect(check(root).issues).toContainEqual(expect.objectContaining({ level: 'warning', path: 'deadline' }))
  })

  it('결과가 있는데 끝남이 아니면 오류(오퍼 수락은 예외)', () => {
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', title: '백엔드 개발자' }, by)
    const result = { outcome: 'rejected', at: '2026-12-05', stageReached: 'applied', reason: '', offer: null }
    ops.setApplication(root, id, { stage: 'applied', appliedAt: '2026-12-01', result }, by)
    expect(check(root).issues.map((i) => i.message)).toContain('결과가 적혀 있는데 단계가 끝남(closed)이 아닙니다')
    ops.setApplication(root, id, { stage: 'offer', result: { ...result, outcome: 'offer-accepted' } }, by)
    expect(check(root).issues.map((i) => i.message)).not.toContain('결과가 적혀 있는데 단계가 끝남(closed)이 아닙니다')
  })
})

describe('addApplication: 같은 공고의 지원 기록', () => {
  beforeEach(() => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
  })

  it('같은 공고에 끝나지 않은 지원 기록이 있으면 새로 만들지 않고 그 기록을 돌려준다', () => {
    const a = ops.addApplication(root, { companyId: 'noeul-labs', title: '백엔드 개발자', jobId: 'J-0001' }, by)
    const b = ops.addApplication(root, { companyId: 'noeul-labs', title: '백엔드 개발자', jobId: 'J-0001' }, by)
    expect(a).toEqual({ id: 'A-0001', action: 'created' })
    expect(b).toEqual({ id: 'A-0001', action: 'existing' })
  })

  it('끝난 지원 기록만 있으면 새로 만든다(다시 지원)', () => {
    const a = ops.addApplication(root, { companyId: 'noeul-labs', title: '백엔드 개발자', jobId: 'J-0001' }, by)
    ops.setApplication(root, a.id, { stage: 'closed', appliedAt: '2026-12-01', result: { outcome: 'rejected', at: '2026-12-05', stageReached: 'applied', reason: '', offer: null } }, by)
    expect(ops.addApplication(root, { companyId: 'noeul-labs', title: '백엔드 개발자', jobId: 'J-0001' }, by)).toEqual({ id: 'A-0002', action: 'created' })
  })

  it('없는 회사로는 만들지 않는다(끊긴 회사 참조를 남기지 않게)', () => {
    let issues: { message: string }[] = []
    try {
      ops.addApplication(root, { companyId: 'haneul-works', title: '추천' }, by)
    } catch (e) {
      issues = (e as ops.ValidationError).issues
    }
    expect(issues.map((i) => i.message).join()).toMatch(/회사 haneul-works가 없습니다/)
    expect(check(root).issues).toEqual([])
  })

  it('공고 없는 지원은 companyName으로 회사를 함께 만든다', () => {
    const { id } = ops.addApplication(root, { companyId: 'haneul-works', companyName: '하늘웍스', title: '백엔드 엔지니어(제안)', channel: '제안' }, by)
    const company = JSON.parse(readFileSync(join(root, 'companies', 'haneul-works.json'), 'utf8'))
    const app = JSON.parse(readFileSync(join(root, 'applications', `${id}.json`), 'utf8'))
    expect(company.name).toBe('하늘웍스')
    expect(app).toMatchObject({ jobId: null, companyId: 'haneul-works', channel: '제안' })
    expect(app).not.toHaveProperty('companyName')
    expect(check(root).issues).toEqual([])
  })

  it('있는 회사면 companyName이 와도 회사를 고치지 않는다', () => {
    ops.addApplication(root, { companyId: 'noeul-labs', companyName: '다른 이름', title: '추천' }, by)
    expect(JSON.parse(readFileSync(join(root, 'companies', 'noeul-labs.json'), 'utf8')).name).not.toBe('다른 이름')
  })

  it('공고 없는 지원은 몇 번이든 새로 만든다', () => {
    ops.addApplication(root, { companyId: 'noeul-labs', title: '추천' }, by)
    expect(ops.addApplication(root, { companyId: 'noeul-labs', title: '추천' }, by).id).toBe('A-0002')
  })
})

describe('대기열: 깨진 파일', () => {
  it('깨진 JSON 파일은 건너뛰고 경고만 남기며, 나머지는 읽는다', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeInbox(root, 'source-wanted-1.json', { skill: 'source-wanted', site: '원티드', collectedAt: '2026-12-05T10:00:00+09:00', listItem: { url: 'https://www.wanted.co.kr/wd/1', title: '공고 1' }, detail: {} })
    writeFileSync(join(root, 'inbox', 'source-wanted-2.json'), '{"skill": ')
    writeFileSync(join(root, 'inbox', 'source-wanted-3.json'), 'null')
    const items = listInbox(root)
    expect(items.map((x) => x.url)).toEqual(['https://www.wanted.co.kr/wd/1'])
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]![0])).toContain('source-wanted-2.json')
  })

  it('깨진 대기열 파일이 있어도 공고를 더할 수 있다', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    mkdirSync(join(root, 'inbox'), { recursive: true })
    writeFileSync(join(root, 'inbox', 'bad.json'), '{')
    expect(ops.addJob(root, job(1, '백엔드 개발자'), by).action).toBe('created')
  })
})

describe('patchSingle', () => {
  const base = { defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system' }

  it('한 칸만 보내도 다른 칸은 그대로 둔다', () => {
    ops.setSingle(root, 'settings', { ...base, notify: false }, by)
    ops.patchSingle(root, 'settings', { search: { sort: 'popular', limitPerSite: 10, limitPerRun: 20 } }, by)
    const s = read('settings.json')
    expect(s.search).toEqual({ sort: 'popular', limitPerSite: 10, limitPerRun: 20 })
    expect(s.notify).toBe(false)
    expect(s.theme).toBe('system')
  })

  it('잠금 안에서 읽는다: 다른 쓰기가 잠금을 쥐고 있으면 기다린 뒤 그 결과 위에 덮는다', async () => {
    ops.setSingle(root, 'settings', { ...base }, by)
    // 잠금을 쥔 채로 다른 쓰기가 theme을 바꾸고 있다고 흉내 낸다
    mkdirSync(join(root, '.lock'))
    const { Worker } = await import('node:worker_threads')
    const code = `
      const { workerData } = require('node:worker_threads')
      import(workerData.ops).then((ops) => { ops.patchSingle(workerData.root, 'settings', { notify: false }, 'agent:test') ; process.exit(0) })
    `
    const w = new Worker(code, { eval: true, workerData: { root, ops: new URL('../src/core/ops.ts', import.meta.url).href } })
    await new Promise((r) => setTimeout(r, 800))
    const cur = read('settings.json')
    write('settings.json', { ...cur, theme: 'dark' })
    const { rmSync } = await import('node:fs')
    rmSync(join(root, '.lock'), { recursive: true })
    await new Promise((r) => w.on('exit', r))
    const s = read('settings.json')
    expect(s.notify).toBe(false)
    expect(s.theme).toBe('dark')
  })

  it('메타 필드는 패치로 바꾸지 못한다', () => {
    ops.setSingle(root, 'settings', { ...base }, by)
    expect(() => ops.patchSingle(root, 'settings', { createdAt: '2020-01-01T00:00:00+09:00' }, by)).toThrow(ops.ValidationError)
  })
})

describe('recordCheckFailure', () => {
  beforeEach(() => {
    ops.addJob(root, job(1, '백엔드 개발자'), by)
  })
  const url = 'https://www.wanted.co.kr/wd/1'

  it('한 번 실패하면 열림을 유지하고, 두 번째에 닫으며 변경에 「마감 여부」를 남긴다', () => {
    expect(ops.recordCheckFailure(root, 'J-0001', url, by)).toEqual({ closedNow: false })
    expect(read('jobs/J-0001.json').sources[0]).toMatchObject({ open: true, failures: 1 })
    expect(read('jobs/J-0001.json').change).toBeNull()
    expect(ops.recordCheckFailure(root, 'J-0001', url, by)).toEqual({ closedNow: true })
    const j = read('jobs/J-0001.json')
    expect(j.sources[0]).toMatchObject({ open: false, failures: 2 })
    expect(j.change.fields).toEqual(['마감 여부'])
  })

  it('이미 닫힌 출처는 다시 closedNow가 아니다', () => {
    ops.recordCheckFailure(root, 'J-0001', url, by)
    ops.recordCheckFailure(root, 'J-0001', url, by)
    expect(ops.recordCheckFailure(root, 'J-0001', url, by)).toEqual({ closedNow: false })
    expect(read('jobs/J-0001.json').sources[0].failures).toBe(3)
  })

  it('성공한 다시 읽기는 실패 수를 0으로 되돌린다', () => {
    ops.recordCheckFailure(root, 'J-0001', url, by)
    ops.applyCheck(root, 'J-0001', { url, fingerprint: 'f1', open: true, deadline: null }, by)
    expect(read('jobs/J-0001.json').sources[0].failures).toBe(0)
  })
})

describe('applyCheck: 변경 누적', () => {
  it('아직 안 본 변경은 쌓고, 본 뒤의 변경은 새로 시작한다', async () => {
    const { fingerprint } = await import('../src/core/refresh.ts')
    ops.addJob(root, job(1, '백엔드 개발자'), by)
    const url = 'https://www.wanted.co.kr/wd/1'
    const d0 = { ok: true, title: 't', mainTasks: 'a', requirements: 'r' }
    ops.applyCheck(root, 'J-0001', { url, fingerprint: fingerprint(d0), open: true, deadline: null }, by)
    const r1 = ops.applyCheck(root, 'J-0001', { url, fingerprint: fingerprint({ ...d0, mainTasks: 'b' }), open: true, deadline: null }, by)
    expect(r1.changed).toEqual(['주요 업무'])
    await new Promise((r) => setTimeout(r, 1100)) // 시각이 초 단위라 바뀐 때가 달라지게 기다린다
    const r2 = ops.applyCheck(root, 'J-0001', { url, fingerprint: fingerprint({ ...d0, mainTasks: 'b', requirements: 's' }), open: true, deadline: null }, by)
    expect(r2.changed).toEqual(['자격 요건'])
    expect(read('jobs/J-0001.json').change.fields).toEqual(['주요 업무', '자격 요건'])
    ops.markViewed(root, 'J-0001', by)
    await new Promise((r) => setTimeout(r, 1100))
    ops.applyCheck(root, 'J-0001', { url, fingerprint: fingerprint({ ...d0, mainTasks: 'c', requirements: 's' }), open: false, deadline: null }, by)
    expect(read('jobs/J-0001.json').change.fields).toEqual(['주요 업무', '마감 여부'])
  })
})

describe('startRun: 30분 경계', () => {
  const opts = { mode: 'button', agent: 'claude-code', task: 'find-jobs', skills: [] }
  const ageRun = (id: string, minutes: number) => {
    const r = read(`runs/${id}.json`)
    const t = new Date(Date.now() - minutes * 60_000).toISOString()
    write(`runs/${id}.json`, { ...r, updatedAt: t })
  }

  it('29분 전에 움직인 실행이 있으면 RunBusyError', () => {
    const { id } = ops.startRun(root, opts, by)
    ageRun(id, 29)
    expect(() => ops.startRun(root, opts, by)).toThrow(ops.RunBusyError)
  })

  it('31분 넘게 멈춘 실행은 stopped로 닫고 새로 시작한다', async () => {
    const { id } = ops.startRun(root, opts, by)
    ageRun(id, 31)
    await new Promise((r) => setTimeout(r, 1100)) // 실행 id가 초 단위라 겹치지 않게
    const next = ops.startRun(root, opts, by)
    expect(next.id).not.toBe(id)
    expect(read(`runs/${id}.json`).status).toBe('stopped')
    expect(read(`runs/${next.id}.json`).status).toBe('running')
  })
})

describe('abs: data 밖 경로', () => {
  it('../ 로 data 밖을 가리키면 거절한다', () => {
    expect(() => abs(root, '../x.json')).toThrow(/data 폴더 밖/)
    expect(() => abs(root, 'jobs/../../x.json')).toThrow(/data 폴더 밖/)
    expect(abs(root, 'jobs/J-0001.json')).toBe(join(root, 'jobs', 'J-0001.json'))
  })
})

describe('touchRun', () => {
  it('진행 중인 실행은 updatedAt만 새로 하고 true, 끝났거나 없으면 false', () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'find-jobs', skills: ['source-wanted'] }, by)
    ops.stepRun(root, id, { skill: 'source-wanted', status: 'running' }, by)
    const old = { ...read(`runs/${id}.json`), updatedAt: '2026-01-01T00:00:00+09:00' }
    write(`runs/${id}.json`, old)
    expect(ops.touchRun(root, id, 'system')).toBe(true)
    const now = read(`runs/${id}.json`)
    expect(now.updatedAt).not.toBe(old.updatedAt)
    expect(now.steps).toEqual(old.steps)
    expect(now.errors).toEqual(old.errors)
    ops.finishRun(root, id, 'done', [], by)
    const done = read(`runs/${id}.json`)
    expect(ops.touchRun(root, id, 'system')).toBe(false)
    expect(read(`runs/${id}.json`).updatedAt).toBe(done.updatedAt)
    expect(ops.touchRun(root, 'RUN-20990101-000000', 'system')).toBe(false)
  })
})
