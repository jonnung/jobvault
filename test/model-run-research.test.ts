// runResearchStage 조립 시험(docs/model-mode.md §3.7). 실제 data·네트워크·스크립트를 쓰지 않는다:
// 임시 data(ops.initVault), FakeModelClient, 가짜 ScriptRunner/ResearchDeps 만 쓴다.
import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, readdirSync, appendFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { writeInbox, listInbox } from '../src/core/inbox.ts'
import type { Job } from '../src/shared/schema/job.ts'
import { runResearchStage, markHealFailed } from '../src/server/model/run.ts'
import type { ScriptRunner } from '../src/server/model/scripts.ts'
import type { StageCtx } from '../src/server/model/stages.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'

let root: string
let repo: string // 시험용 repoRoot: heal 신호(.cache/heal)만 임시로 쓰고 .agents 는 실제 저장소로 이어 놓는다
const actor = 'agent:model'

const ctx = (client: FakeModelClient, o: { runId?: string | null; logs?: string[]; signal?: AbortSignal } = {}): StageCtx => ({
  root,
  repoRoot: repo,
  runId: o.runId ?? null,
  actor,
  client,
  log: (t) => o.logs?.push(t),
  signal: o.signal ?? new AbortController().signal,
})

const preferences = {
  roles: ['프론트엔드 개발자'],
  experienceRange: { min: 3, max: 10, includeAny: false },
  skills: ['React', 'TypeScript'],
  locations: ['서울'],
  remote: 'prefer',
  employmentTypes: ['full-time'],
  salaryMin: 5000,
  avoid: [],
  commute: { from: '잠실역', fromCoords: null, maxMinutes: 60, mode: 'transit' },
}

const readJob = (file: string) => JSON.parse(readFileSync(join(root, 'jobs', file), 'utf8')) as Job
const readCompany = (id: string) => JSON.parse(readFileSync(join(root, 'companies', `${id}.json`), 'utf8'))
const readRun = (id: string) => JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
const readSources = () => JSON.parse(readFileSync(join(root, 'sources.json'), 'utf8'))

// 모델 응답: schemaName 마다 응답을 정한다(호출 순서에 의존하지 않게)
const responsesFor = (over: { fitScore?: number; reread?: Record<string, unknown> } = {}) => (o: { schemaName: string }) => {
  switch (o.schemaName) {
    case 'judge_output':
      return addDecision(modelJob())
    case 'fit_output':
      return { score: over.fitScore ?? 80, reasons: ['요건이 맞음'], gaps: [] }
    case 'link_pick_output':
      return { url: 'https://www.teamblind.com/kr/company/noeul-labs' }
    case 'company_note_output':
      return { status: 'ok', note: '블라인드에서 확인' }
    case 'company_merge_output':
      return mergeResponse()
    case 'prepare_output':
      return { args: ['--query', 'frontend'] }
    case 'reread_output':
      return over.reread ?? { summary: null, requirements: null, preferred: null, duties: null, hiring: null, stack: null, salaryText: null }
    default:
      throw new Error(`정하지 않은 schemaName: ${o.schemaName}`)
  }
}

// 모델이 주는 공고 정보. 서버가 채우는 칸(출처, id, 좌표)은 없다
const modelJob = (over: Record<string, unknown> = {}) => ({
  title: '프론트엔드 개발자',
  companyName: '노을랩스',
  companyIdSuggestion: 'noeul-labs',
  companyAddress: '서울 강남구 테헤란로 1',
  employmentType: 'full-time',
  experience: { min: 0, max: null, any: false, newGradOk: false },
  location: { text: '서울' },
  remote: 'unknown',
  salaryText: null,
  stack: ['React'],
  summary: 'React 서비스 개발',
  duties: [],
  hiring: null,
  requirements: [],
  preferred: [],
  deadline: { date: null, rolling: true },
  ...over,
})

const addDecision = (job: Record<string, unknown>) => ({ decision: 'add', note: '조건에 맞음', job })

const mergeResponse = (over: Record<string, unknown> = {}) => ({
  summary: '검색엔진 개발사',
  industry: ['IT'],
  size: { employees: 50, asOf: '2026-01-01' },
  funding: '시리즈 B',
  founded: 2019,
  addressText: null,
  homepage: 'https://noeul.dev',
  verdicts: {
    growth: { value: 'good', why: '투자 유치', sourceUrls: ['https://news.example.com/series-b'] },
    reputation: { value: 'ok', why: '평점 보통', sourceUrls: ['https://www.teamblind.com/kr/company/noeul-labs'] },
    benefits: { value: 'unknown', why: '확인 없음', sourceUrls: [] },
  },
  benefits: ['연 120만 원 성장지원'],
  pros: ['기술 성장'],
  cons: ['야근'],
  askInInterview: ['팀 규모'],
  newSources: [],
  ...over,
})

// 대기열에 공고 하나를 넣고 InboxItem 으로 돌려준다
const queueItem = (name = 'q1.json') => {
  const file = writeInbox(root, name, {
    skill: 'source-saramin',
    site: '사람인',
    collectedAt: '2026-12-10T09:00:00+09:00',
    listItem: { url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001', title: '프론트엔드 개발자' },
    detail: { title: '프론트엔드 개발자', postingId: '1001' },
  })
  const item = listInbox(root).find((it) => it.file === file)
  if (!item) throw new Error('대기열 파일을 만들지 못했습니다')
  return item
}

// heal 신호: computeTodo 는 repoRoot/.cache/heal/failures.jsonl 을 runId 로 거른다(recordFailure 와 같은 줄 모양)
const recordHeal = (runId: string, skill = 'source-saramin', script = 'list.ts') => {
  const dir = join(repo, '.cache', 'heal')
  mkdirSync(dir, { recursive: true })
  appendFileSync(join(dir, 'failures.jsonl'), JSON.stringify({
    at: new Date().toISOString(),
    skill,
    script,
    kind: 'failed',
    step: 'list',
    message: '목록 읽기 실패',
    input: null,
    runId,
    local: false,
  }) + '\n')
}

// 블라인드 검색(--search)과 페이지(--url)에 답하는 가짜 run. 부름을 기록한다
const blindRunner = (): ScriptRunner & { calls: { args: string[] }[] } => {
  const calls: { args: string[] }[] = []
  const run: ScriptRunner = async (_file, args) => {
    calls.push({ args })
    const json = args[0] === '--search'
      ? { ok: true, posts: [], links: ['https://www.teamblind.com/kr/company/noeul-labs'] }
      : { ok: true, rating: 3.4, reviews: [] }
    return { json, raw: JSON.stringify(json), code: 0 }
  }
  return Object.assign(run, { calls })
}

// detail.ts 에 답하는 가짜 실행기. 모든 url 에 같은 답을 준다
const detailRunner = (answer: unknown): ScriptRunner & { calls: { file: string; args: string[] }[] } => {
  const calls: { file: string; args: string[] }[] = []
  const run: ScriptRunner = async (file, args) => {
    calls.push({ file, args })
    return { json: answer, raw: JSON.stringify(answer), code: 0 }
  }
  return Object.assign(run, { calls })
}

const loginOk = () => 'ok' as const

beforeEach(() => {
  const tmp = mkdtempSync(join(tmpdir(), 'jv-model-run-'))
  root = join(tmp, 'data')
  ops.initVault(root)
  ops.setSingle(root, 'preferences', preferences, actor)
  // repoRoot 는 임시 폴더(heal 신호를 여기에 쓴다). 스킬 문서는 실제 저장소 것을 쓰도록 .agents 를 이어 놓는다
  repo = join(tmp, 'repo')
  mkdirSync(repo, { recursive: true })
  symlinkSync(join(process.cwd(), '.agents'), join(repo, '.agents'))
  ops.setSourceEnabled(root, 'source-saramin', true, actor) // list.ts 있는 소스 → queryNeeded
})

describe('runResearchStage: prepare', () => {
  it('queryNeeded 소스마다 prepareQuery가 불리고 sources.json에 검색 인자가 저장된다', async () => {
    const client = new FakeModelClient({ responses: responsesFor() })
    await runResearchStage(ctx(client), 'find-jobs', 'prepare', { skip: [], ids: null })
    expect(client.calls.some((c) => c.label.startsWith('검색 인자 정하기'))).toBe(true)
    const q = readSources().skills['source-saramin'].query
    expect(q).toMatchObject({ args: ['--query', 'frontend'] })
    expect(q.prefsKey).not.toBeNull()
  })
})

describe('runResearchStage: find-jobs work', () => {
  it('대기열 공고 → judge → fit → 회사 조사까지 한 번에 돈다', async () => {
    ops.setSourceEnabled(root, 'company-blind', true, actor)
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    queueItem()
    const run = blindRunner()
    const client = new FakeModelClient({ responses: responsesFor({ fitScore: 80 }) })
    await runResearchStage(ctx(client, { runId: id }), 'find-jobs', 'work', { skip: [], ids: null }, { run, research: { run, checkLogin: loginOk } })
    // judge: 대기열 공고가 공고가 되고(runId 는 실행 id), 대기열 파일은 사라진다
    const jobFile = readJobFile()
    expect(jobFile).not.toBeNull()
    const job = readJob(jobFile!)
    expect(job.runId).toBe(id)
    expect(job.companyId).toBe('noeul-labs')
    expect(existsSync(join(root, 'inbox', 'q1.json'))).toBe(false)
    // fit: 점수가 저장되고 기준(FIT_LOW=55) 이상이라 회사 조사 대상이 된다
    expect(job.fit?.score).toBe(80)
    // 회사 조사: 검색 → 링크 고르기 → 페이지 → 메모 → 판정 합치기
    expect(run.calls.map((c) => c.args)).toEqual([['--search', '노을랩스'], ['--url', 'https://www.teamblind.com/kr/company/noeul-labs']])
    const company = readCompany('noeul-labs')
    expect(company.research['company-blind']).toMatchObject({ status: 'ok', note: '블라인드에서 확인' })
    expect(company.summary).toBe('검색엔진 개발사') // mergeCompany 가 판정을 합쳤다
  })

  it('적합도가 기준 미만이면 회사 조사 대상이 아니다', async () => {
    ops.setSourceEnabled(root, 'company-blind', true, actor)
    queueItem()
    const run = blindRunner()
    const client = new FakeModelClient({ responses: responsesFor({ fitScore: 30 }) })
    await runResearchStage(ctx(client), 'find-jobs', 'work', { skip: [], ids: null }, { run, research: { run, checkLogin: loginOk } })
    const job = readJob(readJobFile()!)
    expect(job.fit?.score).toBe(30)
    expect(run.calls).toHaveLength(0) // --search 를 부르지 않았다
    expect(readCompany('noeul-labs').research?.['company-blind']).toBeUndefined()
  })

  it('스크립트 고장 신호가 있으면 failed step 과 「하네스」 안내가 남고 나머지 단계는 계속한다', async () => {
    ops.setSourceEnabled(root, 'company-blind', true, actor)
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    recordHeal(id)
    queueItem()
    const run = blindRunner()
    const client = new FakeModelClient({ responses: responsesFor({ fitScore: 80 }) })
    const logs: string[] = []
    await runResearchStage(ctx(client, { runId: id, logs }), 'find-jobs', 'work', { skip: [], ids: null }, { run, research: { run, checkLogin: loginOk } })
    const steps = readRun(id).steps
    const heal = steps.find((s: { skill: string; phase: string | null; status: string }) => s.skill === 'source-saramin' && s.phase === null && s.status === 'failed')
    expect(heal).toBeDefined()
    expect(heal.note).toContain('하네스')
    expect(heal.note).toContain('list.ts')
    expect(logs.some((l) => l.includes('스크립트 고장'))).toBe(true)
    // 나머지 단계는 계속했다
    expect(readJob(readJobFile()!).fit?.score).toBe(80)
  })
})

describe('runResearchStage: update-jobs work', () => {
  it('reread 대상 공고가 가짜 detail.ts 로 다시 읽힌다', async () => {
    const id = ops.addJob(root, {
      title: '프론트엔드 개발자',
      companyId: 'noeul-labs',
      companyName: '노을랩스',
      source: { skill: 'source-wanted', site: '원티드', url: 'https://www.wanted.co.kr/wd/1001' },
      summary: 'React 기반 서비스 개발',
      requirements: ['React 3년 이상'],
      stack: ['React'],
    }, actor).id
    const run = detailRunner({ ok: true, title: '프론트엔드 개발자', mainTasks: '화면과 API 개발', requirements: 'React 5년 이상', stack: ['React', 'TypeScript'] })
    const client = new FakeModelClient({
      responses: responsesFor({ reread: { summary: null, requirements: null, preferred: null, duties: ['화면과 API 개발'], hiring: null, stack: ['React', 'TypeScript'], salaryText: null } }),
    })
    await runResearchStage(ctx(client), 'update-jobs', 'work', { skip: [], ids: null }, { run })
    expect(run.calls.some((c) => c.args[0] === '--url')).toBe(true)
    const job = readJob(`${id}.json`)
    expect(job.duties).toEqual(['화면과 API 개발'])
    expect(job.stack).toEqual(['React', 'TypeScript'])
    expect(job.requirements).toEqual(['React 3년 이상']) // null 이라 그대로
  })
})

describe('runResearchStage: abort', () => {
  it('시작 전에 abort 된 signal 이면 모델 호출이 0번', async () => {
    const client = new FakeModelClient({ responses: responsesFor() })
    const ac = new AbortController()
    ac.abort()
    await runResearchStage(ctx(client, { signal: ac.signal }), 'find-jobs', 'prepare', { skip: [], ids: null })
    expect(client.calls).toHaveLength(0)
  })
})

describe('markHealFailed', () => {
  it('고장 신호마다 failed step 을 남기고 note 에 하네스 안내가 들어간다', () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    const client = new FakeModelClient({ responses: [] })
    const logs: string[] = []
    markHealFailed(ctx(client, { runId: id, logs }), [{ skill: 'source-saramin', script: 'list.ts', count: 2, kinds: ['failed'], input: null, message: 'x' }])
    const steps = readRun(id).steps
    const heal = steps.find((s: { skill: string; phase: string | null; status: string }) => s.skill === 'source-saramin' && s.phase === null && s.status === 'failed')
    expect(heal).toBeDefined()
    expect(heal.note).toContain('하네스')
    expect(logs.some((l) => l.includes('스크립트 고장'))).toBe(true)
  })
})

// jobs/ 에서 첫 공고 파일 이름. 없으면 null
const readJobFile = (): string | null => {
  const dir = join(root, 'jobs')
  if (!existsSync(dir)) return null
  return readdirSync(dir).filter((f) => f.endsWith('.json'))[0] ?? null
}