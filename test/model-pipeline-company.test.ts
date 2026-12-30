import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { mergeCompany, researchCompanies, researchCompany } from '../src/server/model/pipelines/company.ts'
import { skillSection, COMMON_RULES } from '../src/server/model/prompts.ts'
import type { ScriptRunner } from '../src/server/model/scripts.ts'
import type { CompanyTodo } from '../src/core/todo.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

let root: string
const actor = 'agent:model'

const ctx = (client: FakeModelClient, runId: string | null = null): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId,
  actor,
  client,
  log: () => {},
  signal: new AbortController().signal,
})

const readCompany = (id: string) => JSON.parse(readFileSync(join(root, 'companies', `${id}.json`), 'utf8'))

const SEARCH_RESULT = {
  ok: true,
  posts: [{ id: 'b1', title: '노을랩스 블라인드', body: '평균 연봉 6,000' }],
  links: ['https://www.teamblind.com/kr/company/noeul-labs', 'https://www.teamblind.com/kr/post/123'],
}

const PAGE = {
  ok: true,
  url: 'https://www.teamblind.com/kr/company/noeul-labs',
  rating: 3.4,
  reviews: [{ author: 'Employee', title: '성장 중', body: '야근이 늘었습니다' }],
}

// 실제 실행의 기본은 runner.checkLogin(ego-browser 로그인 확인). 시험에서는 네트워크·ego lite 금지라 가짜를 주입한다
const loginOk = () => 'ok' as const
// 검색(--search)과 페이지(--url) 두 번 부르는 가짜 run. 부름을 기록한다
function scriptRunner(o: { search?: unknown; page?: unknown }): { run: ScriptRunner; calls: { args: string[] }[] } {
  const calls: { args: string[] }[] = []
  const run: ScriptRunner = async (_file, args) => {
    calls.push({ args })
    const json = args[0] === '--search' ? (o.search ?? SEARCH_RESULT) : (o.page ?? PAGE)
    return { json, raw: JSON.stringify(json), code: 0 }
  }
  return { run, calls }
}

// 판정 합치기 출력을 되돌리는 모델(mergeCompany 에서 한 번만 불림)
const mergeResponse = (over: Record<string, unknown> = {}) => ({
  summary: '검색엔진 개발사',
  industry: ['IT'],
  size: { employees: 50, asOf: '2026-01-01' },
  funding: '시리즈 B',
  founded: 2019,
  addressText: '서울 강남구 테헤란로 1',
  homepage: 'https://noeul.dev',
  verdicts: {
    growth: { value: 'good', why: '투자 유치', sourceUrls: ['https://news.example.com/series-b'] },
    reputation: { value: 'ok', why: '평점 보통', sourceUrls: ['https://www.teamblind.com/kr/company/noeul-labs'] },
    benefits: { value: 'unknown', why: '확인 없음', sourceUrls: [] },
  },
  benefits: ['연 120만 원 성장지원'],
  pros: ['기술 성장'],
  cons: ['야근'],
  askInInterview: ['团队 규모'],
  newSources: [],
  ...over,
})

const addCompany = (id: string, name: string, over: Record<string, unknown> = {}) => {
  ops.upsertCompany(root, { id, name, ...over }, actor)
  return id
}

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-company-')), 'data')
  ops.initVault(root)
})

describe('researchCompany: 스크립트(블라인드·잡플래닛)', () => {
  it('검색 → 링크 고르기 → 페이지 읽기 → 메모. 서버 처리로 ok 기록', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run, calls } = scriptRunner({})
    const client = new FakeModelClient({
      responses: [{ url: SEARCH_RESULT.links[0] }, { status: 'ok', note: '평점 3.4, 야근 언급' }],
    })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, { run, checkLogin: loginOk })).toBe('ok')
    expect(calls.map((c) => c.args)).toEqual([['--search', '노을랩스'], ['--url', SEARCH_RESULT.links[0]]])
    const entry = readCompany('noeul-labs').research['company-blind']
    expect(entry).toMatchObject({ status: 'ok', note: '평점 3.4, 야근 언급' })
    expect(client.calls[0]!.system).toContain(COMMON_RULES)
    expect(client.calls[0]!.user).toContain('노을랩스')
  })

  it('모델이 links 밖 url 을 주면 not-found(페이지는 읽지 않음)', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run, calls } = scriptRunner({})
    const client = new FakeModelClient({ responses: [{ url: 'https://evil.example.com/company/noeul' }] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, { run, checkLogin: loginOk })).toBe('not-found')
    expect(calls).toHaveLength(1) // --search 만 부름
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'not-found', note: '' })
  })

  it('모델이 null 을 주면 not-found', async () => {
    addCompany('noeul-labs', '노을랩스')
    const client = new FakeModelClient({ responses: [{ url: null }, { status: 'ok', note: 'x' }] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, { run: scriptRunner({}).run, checkLogin: loginOk })).toBe('not-found')
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'not-found' })
  })

  it('로그인 필요 응답(ok:false, status:login_required)이면 login-required', async () => {
    addCompany('noeul-labs', '노을랩스')
    const client = new FakeModelClient({ responses: [] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    const { run } = scriptRunner({ search: { ok: false, status: 'login_required', message: '로그인이 필요합니다' } })
    expect(await researchCompany(ctx(client), todo, { run, checkLogin: loginOk })).toBe('login-required')
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'login-required' })
  })

  it('needs 에 login 이 있고 checkLogin 이 login_required 면 스크립트를 부르지 않고 login-required', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run, calls } = scriptRunner({})
    const client = new FakeModelClient({ responses: [] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, { run, checkLogin: () => 'login_required' })).toBe('login-required')
    expect(calls).toHaveLength(0)
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'login-required', note: '' })
  })

  it('스크립트 실패(json null)는 failed 로 남기고 예외를 던지지 않는다', async () => {
    addCompany('noeul-labs', '노을랩스')
    const client = new FakeModelClient({ responses: [] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    const run: ScriptRunner = async () => ({ json: null, raw: 'error', code: 1 })
    expect(await researchCompany(ctx(client), todo, { run, checkLogin: loginOk })).toBe('failed')
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'failed' })
  })

  it('모델 호출이 ModelError 를 던지면 failed 로 남기고 예외를 다시 던진다', async () => {
    addCompany('noeul-labs', '노을랩스')
    const client = new FakeModelClient({ responses: [new Error('모델 응답 없음')] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }
    await expect(researchCompany(ctx(client), todo, { run: scriptRunner({}).run, checkLogin: loginOk })).rejects.toThrow('모델 응답 없음')
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'failed' })
  })
})

describe('researchCompany: company-public', () => {
  it('webResearch 경로: 결과 text·urls 로 메모하고 note 끝에 출처를 붙인다', async () => {
    addCompany('noeul-labs', '노을랩스')
    const client = new FakeModelClient({
      responses: [{ status: 'ok', note: '하는 일: 검색엔진' }],
      webResearch: async () => ({ text: '검색엔진 개발사, 직원 50명', urls: ['https://noeul.dev', 'https://news.example.com/series-b'] }),
    })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-public', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, {})).toBe('ok')
    const entry = readCompany('noeul-labs').research['company-public']
    expect(entry).toMatchObject({ status: 'ok', note: '하는 일: 검색엔진\n출처: https://noeul.dev/, https://news.example.com/series-b' })
  })

  it('fetchPage 경로: homepage 첫 쪽을 읽어 같은 메모 호출', async () => {
    addCompany('noeul-labs', '노을랩스', { homepage: 'https://noeul.dev' })
    const client = new FakeModelClient({ responses: [{ status: 'ok', note: '홈페이지에서 확인' }] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-public', reason: 'missing' }
    const fetchPage = async (url: string) => (url === 'https://noeul.dev' ? '검색엔진 개발사 노을랩스' : null)
    expect(await researchCompany(ctx(client), todo, { fetchPage })).toBe('ok')
    const entry = readCompany('noeul-labs').research['company-public']
    expect(entry).toMatchObject({ status: 'ok', note: '홈페이지에서 확인\n출처: https://noeul.dev/' })
  })

  it('homepage 가 없으면 not-found(모델 실행은 웹 검색을 못 함)', async () => {
    addCompany('noeul-labs', '노을랩스')
    const client = new FakeModelClient({ responses: [] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-public', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, {})).toBe('not-found')
    expect(readCompany('noeul-labs').research['company-public']).toMatchObject({
      status: 'not-found',
      note: '모델 실행(로컬·OpenAI)은 웹 검색을 하지 못해 공개 정보를 읽지 못함',
    })
  })

  it('homepage 는 https 가 아니면 not-found', async () => {
    addCompany('noeul-labs', '노을랩스', { homepage: 'http://noeul.dev' })
    const client = new FakeModelClient({ responses: [] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-public', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, { fetchPage: async () => 'x' })).toBe('not-found')
    expect(readCompany('noeul-labs').research['company-public']).toMatchObject({ status: 'not-found' })
  })

  it('homepage 를 못 읽으면(not-found) not-found', async () => {
    addCompany('noeul-labs', '노을랩스', { homepage: 'https://noeul.dev' })
    const client = new FakeModelClient({ responses: [] })
    const todo: CompanyTodo = { id: 'noeul-labs', name: '노을랩스', skill: 'company-public', reason: 'missing' }
    expect(await researchCompany(ctx(client), todo, { fetchPage: async () => null })).toBe('not-found')
    expect(readCompany('noeul-labs').research['company-public']).toMatchObject({ status: 'not-found' })
  })
})

describe('mergeCompany: 서버 처리', () => {
  const setup = () => {
    addCompany('noeul-labs', '노을랩스', {
      address: { text: '기존 주소', coords: { lat: 37.5, lng: 127.0 } },
      sources: [{ title: '블라인드 회사 페이지', url: 'https://www.teamblind.com/kr/company/noeul-labs', accessedAt: '2026-11-01', skill: 'company-blind' }],
    })
    ops.setCompanyResearch(root, 'noeul-labs', 'company-blind', { status: 'ok', note: '평점 3.4' }, actor)
    ops.addJob(
      root,
      {
        title: '프론트엔드 개발자',
        companyId: 'noeul-labs',
        companyName: '노을랩스',
        source: { skill: 'source-saramin', site: '사람인', url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001' },
        summary: 'React 기반 서비스 개발, 주 1회 재택',
        requirements: ['React 3년 이상'],
      },
      actor,
    )
  }

  it('value 가 unknown 아닌데 sourceUrls 가 비면 unknown 으로 바꾼다', async () => {
    setup()
    const client = new FakeModelClient({
      responses: [mergeResponse({
        verdicts: {
          growth: { value: 'good', why: '성장', sourceUrls: [] },
          reputation: { value: 'ok', why: '평점', sourceUrls: ['https://www.teamblind.com/kr/company/noeul-labs'] },
          benefits: { value: 'weak', why: '복지지 못함', sourceUrls: [] },
        },
      })],
    })
    await mergeCompany(ctx(client), 'noeul-labs')
    const company = readCompany('noeul-labs')
    expect(company.verdicts.growth.value).toBe('unknown')
    expect(company.verdicts.benefits.value).toBe('unknown')
    expect(company.verdicts.reputation.value).toBe('ok')
  })

  it('homepage 가 https 가 아니면 null, http 주소는 유지', async () => {
    setup()
    const client = new FakeModelClient({ responses: [mergeResponse({ homepage: 'ftp://noeul.dev' })] })
    await mergeCompany(ctx(client), 'noeul-labs')
    expect(readCompany('noeul-labs').homepage).toBeNull()
  })

  it('asOf 가 YYYY-MM-DD 가 아니면 null, founded 가 범위 밖이면 null', async () => {
    setup()
    const client = new FakeModelClient({
      responses: [mergeResponse({ size: { employees: 50, asOf: '2026/01/01' }, founded: 1799 })],
    })
    await mergeCompany(ctx(client), 'noeul-labs')
    const company = readCompany('noeul-labs')
    expect(company.size.asOf).toBeNull()
    expect(company.founded).toBeNull()
  })

  it('address 는 기존 text 와 coords 를 유지한다', async () => {
    setup()
    const client = new FakeModelClient({ responses: [mergeResponse({ addressText: null })] })
    await mergeCompany(ctx(client), 'noeul-labs')
    const company = readCompany('noeul-labs')
    expect(company.address).toEqual({ text: '기존 주소', coords: { lat: 37.5, lng: 127.0 } })
  })

  it('newSources 를 기존 목록 뒤에 붙이되 같은 url 은 다시 넣지 않고, 회사 소스 스킬이 아니면 버린다', async () => {
    setup()
    const client = new FakeModelClient({
      responses: [mergeResponse({
        newSources: [
          { title: '뉴스 기사', url: 'https://news.example.com/series-b', skill: 'company-public' },
          { title: '같은 주소', url: 'https://www.teamblind.com/kr/company/noeul-labs', skill: 'company-public' },
          { title: ' company-public 아닌 스킬', url: 'https://other.example.com/x', skill: 'source-saramin' },
        ],
      })],
    })
    await mergeCompany(ctx(client), 'noeul-labs')
    const sources = readCompany('noeul-labs').sources
    expect(sources).toHaveLength(2) // 기존 1개 + 뉴스 1개
    expect(sources[1]).toMatchObject({ title: '뉴스 기사', url: 'https://news.example.com/series-b', skill: 'company-public' })
    expect(sources[1]!.accessedAt).toBe(new Date().toISOString().slice(0, 10))
    expect(sources.map((s: { url: string }) => s.url)).toEqual([
      'https://www.teamblind.com/kr/company/noeul-labs',
      'https://news.example.com/series-b',
    ])
  })

  it('빈 문자열 항목을 빼고 research 칸은 넣지 않는다', async () => {
    setup()
    const client = new FakeModelClient({
      responses: [mergeResponse({ industry: ['IT', ''], benefits: ['주 1회 재택', ''], pros: [''], cons: [], askInInterview: [] })],
    })
    await mergeCompany(ctx(client), 'noeul-labs')
    const company = readCompany('noeul-labs')
    expect(company.industry).toEqual(['IT'])
    expect(company.benefits).toEqual(['주 1회 재택'])
    expect(company.pros).toEqual([])
    expect(company.research).toEqual({ 'company-blind': expect.objectContaining({ status: 'ok' }) })
  })

  it('이 회사 공고들을 user 에 준다(제목·근무지·요약)', async () => {
    setup()
    const client = new FakeModelClient({ responses: [mergeResponse()] })
    await mergeCompany(ctx(client), 'noeul-labs')
    const call = client.calls[0]!
    expect(call.user).toContain('프론트엔드 개발자')
    expect(call.user).toContain('React 기반 서비스 개발, 주 1회 재택')
  })
})

describe('researchCompanies: 단계 기록과합치기', () => {
  it('skill 마다 step(running → done)이 남고 updated 는 ok 수', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run } = scriptRunner({})
    const client = new FakeModelClient({
      responses: [
        { url: SEARCH_RESULT.links[0] },
        { status: 'ok', note: '메모' },
        { url: SEARCH_RESULT.links[0] },
        { status: 'not-found', note: '못 찾음' },
      ],
    })
    const { id: runId } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'research-company', skills: ['research-company'] }, actor)
    const todos: CompanyTodo[] = [
      { id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' },
      { id: 'noeul-labs', name: '노을랩스', skill: 'company-jobplanet', reason: 'missing' },
    ]
    await researchCompanies(ctx(client, runId), todos, { run, checkLogin: loginOk })
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${runId}.json`), 'utf8'))
    const steps = runFile.steps.filter((s: { phase: string }) => s.phase === 'company')
    expect(steps).toHaveLength(2)
    expect(steps[0]).toMatchObject({ skill: 'company-blind', status: 'done', updated: 1 })
    expect(steps[1]).toMatchObject({ skill: 'company-jobplanet', status: 'done', updated: 0 })
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'ok' })
  })

  it('ok 가 된 회사마다 mergeCompany 가 불린다', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run } = scriptRunner({})
    const client = new FakeModelClient({
      responses: [
        { url: SEARCH_RESULT.links[0] },
        { status: 'ok', note: '메모' },
        mergeResponse(),
      ],
    })
    await researchCompanies(ctx(client), [{ id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }], { run, checkLogin: loginOk })
    expect(client.calls).toHaveLength(3) // 링크 고르기, 메모, 판정 합치기
    expect(client.calls[2]!.label).toContain('판정 합치기')
    expect(readCompany('noeul-labs').summary).toBe('검색엔진 개발사')
  })

  it('ok 가 아닌 회사는 합치지 않는다', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run } = scriptRunner({})
    const client = new FakeModelClient({ responses: [{ url: SEARCH_RESULT.links[0] }, { status: 'not-found', note: '못 찾음' }] })
    await researchCompanies(ctx(client), [{ id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }], { run, checkLogin: loginOk })
    expect(client.calls).toHaveLength(2)
    expect(readCompany('noeul-labs').summary).toBe('')
  })

  it('판정 합치기가 실패해도 로그만 남기고 던지지 않는다', async () => {
    addCompany('noeul-labs', '노을랩스')
    const { run } = scriptRunner({})
    const logs: string[] = []
    const client = new FakeModelClient({
      responses: [
        { url: SEARCH_RESULT.links[0] },
        { status: 'ok', note: '메모' },
        new Error('모델 오류'),
      ],
    })
    const c = { ...ctx(client), log: (t: string) => logs.push(t) }
    await researchCompanies(c, [{ id: 'noeul-labs', name: '노을랩스', skill: 'company-blind', reason: 'missing' }], { run, checkLogin: loginOk })
    expect(logs.some((l) => l.includes('판정 합치기 실패'))).toBe(true)
    expect(readCompany('noeul-labs').research['company-blind']).toMatchObject({ status: 'ok' })
  })
})