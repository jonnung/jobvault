import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { writeInbox, listInbox } from '../src/core/inbox.ts'
import { readSeenItems } from '../src/core/seenStore.ts'
import { judgeItem, judgeAll, judgeOutput } from '../src/server/model/pipelines/judge.ts'
import { jsonSchemaOf } from '../src/server/model/client.ts'
import { skillSection, COMMON_RULES } from '../src/server/model/prompts.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import { ModelError } from '../src/server/model/client.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

let root: string
const actor = 'agent:model'

const preferences = {
  roles: ['프론트엔드 개발자'],
  experienceRange: { min: 3, max: 10, includeAny: false },
  skills: ['React', 'TypeScript'],
  locations: ['서울'],
  remote: 'prefer',
  employmentTypes: ['full-time'],
  salaryMin: 5000,
  avoid: [],
}

const ctx = (client: FakeModelClient, runId: string | null = null, logs: string[] = []): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId,
  actor,
  client,
  log: (t) => logs.push(t),
  signal: new AbortController().signal,
})

// 모델이 주는 공고 정보. 서버가 채우는 칸(출처, id, 좌표)은 없다
const modelJob = (over: Record<string, unknown> = {}) => ({
  title: '프론트엔드 개발자',
  companyName: '노을랩스',
  companyIdSuggestion: 'noeul-labs',
  companyAddress: null,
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

const inboxBody = (over: Record<string, unknown> = {}) => ({
  skill: 'source-saramin',
  site: '사람인',
  collectedAt: '2026-12-10T09:00:00+09:00',
  listItem: { url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001', title: '프론트엔드 개발자' },
  detail: { title: '프론트엔드 개발자', postingId: '1001' },
  ...over,
})

const addDecision = (job: Record<string, unknown> | null) => ({ decision: 'add', note: '조건에 맞음', job })

// 대기열에 파일을 하나 써서 InboxItem으로 돌려준다. 파일 이름은 넘겨받는다(같은 이름으로 쓰면 서로 덮어쓴다)
const queueItem = (name: string, body: unknown = inboxBody()) => {
  const file = writeInbox(root, name, body)
  const item = listInbox(root).find((it) => it.file === file)
  if (!item) throw new Error('대기열 파일을 만들지 못했습니다')
  return item
}

const readJob = (id: string) => JSON.parse(readFileSync(join(root, 'jobs', `${id}.json`), 'utf8'))
const readCompany = (id: string) => JSON.parse(readFileSync(join(root, 'companies', `${id}.json`), 'utf8'))

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-judge-')), 'data')
})

describe('judgeItem', () => {
  it('add면 공고가 생기고 출처는 대기열 값이며, 대기열 파일이 지워진다', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob())] })
    const result = await judgeItem(ctx(client), item)
    expect(result.action).toBe('created')
    const job = readJob(result.id)
    expect(job.sources).toHaveLength(1)
    expect(job.sources[0]).toMatchObject({
      skill: 'source-saramin',
      site: '사람인',
      url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001',
      postingId: '1001',
    })
    expect(job.location).toEqual({ text: '서울', coords: null })
    expect(job.runId).toBeNull()
    expect(existsSync(join(root, item.file))).toBe(false)
  })

  it('모델 출력이 엉뚱한 값을 줘도 서버 칸은 대기열 값이 이긴다', async () => {
    // 모델 출력에는 url·사이트·postingId 칸이 없다(서버가 대기열 항목에서 채운다).
    // 여기서는 detail.postingId가 숫자(문자열 아님)일 때 null이 되는지, item의 skill/site가 쓰이는지 본다
    const item = queueItem('q1.json', inboxBody({ detail: { title: 'x', postingId: 12345 } }))
    const client = new FakeModelClient({ responses: [addDecision(modelJob())] })
    const result = await judgeItem(ctx(client), item)
    const job = readJob(result.id)
    // postingId가 문자열이 아니면 null(서버 규칙)
    expect(job.sources[0].postingId).toBeNull()
    expect(job.sources[0].skill).toBe('source-saramin')
    expect(job.sources[0].site).toBe('사람인')
    expect(job.sources[0].url).toBe(item.url)
  })

  it('runId가 ctx.runId로 공고에 들어간다', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob())] })
    const result = await judgeItem(ctx(client, id), item)
    expect(readJob(result.id).runId).toBe(id)
  })

  it('이미 있는 회사 이름이면 그 companyId를 쓴다', async () => {
    ops.upsertCompany(root, { id: 'noeul-labs', name: '노을랩스' }, actor)
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ companyAddress: '서울 어딘가' }))] })
    const result = await judgeItem(ctx(client), item)
    expect(readJob(result.id).companyId).toBe('noeul-labs')
    // 기존 회사 주소는 건드리지 않는다
    expect(readCompany('noeul-labs').address).toEqual({ text: null, coords: null })
  })

  it('새 회사 + 주소면 회사 address가 저장된다', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ companyAddress: '서울 강남구 테헤란로 1' }))] })
    const result = await judgeItem(ctx(client), item)
    expect(readJob(result.id).companyId).toBe('noeul-labs')
    expect(readCompany('noeul-labs').address).toEqual({ text: '서울 강남구 테헤란로 1', coords: null })
  })

  it('상세에 실린 주소를 모델이 옮겨 적지 않아도 남기고, 주소가 빈 기존 회사도 채운다', async () => {
    ops.upsertCompany(root, { id: 'noeul-labs', name: '노을랩스' }, actor)
    const item = queueItem('q1.json', inboxBody({ detail: { title: '프론트엔드 개발자', postingId: '1001', address: '서울 강남구 테헤란로 1' } }))
    await judgeItem(ctx(new FakeModelClient({ responses: [addDecision(modelJob())] })), item)
    expect(readCompany('noeul-labs').address).toEqual({ text: '서울 강남구 테헤란로 1', coords: null })
  })

  it('mismatch면 seen에 남고 skipped, 대기열 파일이 지워진다', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [{ decision: 'mismatch', note: '직무가 다름', job: null }] })
    const result = await judgeItem(ctx(client), item)
    expect(result.action).toBe('skipped')
    const seen = readSeenItems(root).items
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ url: item.url, skill: 'source-saramin', title: item.title, reason: 'mismatch', note: '직무가 다름' })
    expect(existsSync(join(root, item.file))).toBe(false)
    expect(existsSync(join(root, 'jobs'))).toBe(false)
  })

  it('closed면 seen에 reason closed로 남는다', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [{ decision: 'closed', note: '마감됨', job: null }] })
    expect((await judgeItem(ctx(client), item)).action).toBe('skipped')
    expect(readSeenItems(root).items[0]).toMatchObject({ reason: 'closed', note: '마감됨' })
  })

  it('decision이 add인데 job이 null이면 ModelError output(refine)', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(null)] })
    await expect(judgeItem(ctx(client), item)).rejects.toMatchObject({ name: 'ModelError', kind: 'output' })
    expect(existsSync(join(root, 'jobs'))).toBe(false)
    // 실패하면 대기열 파일은 남아 있다
    expect(existsSync(join(root, item.file))).toBe(true)
  })

  it('system에 COMMON_RULES와 find-jobs·소스 구획이 들어가고, user에 조건과 대기열이 들어간다', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob())] })
    await judgeItem(ctx(client), item)
    const call = client.calls[0]!
    expect(call.system.startsWith(COMMON_RULES)).toBe(true)
    expect(call.system).toContain(skillSection(process.cwd(), 'find-jobs', '1. 공고 고르기'))
    expect(call.system).toContain(skillSection(process.cwd(), 'source-saramin', 'jv로 더하기'))
    expect(call.user).toContain('프론트엔드 개발자')
    expect(call.user).toContain('대기열 파일')
  })

  it('대기열 파일이 3만 자를 넘어도 잘려서 보낸다', async () => {
    const item = queueItem('q1.json', inboxBody({ detail: { title: 'x'.repeat(40_000), postingId: '1001' } }))
    const client = new FakeModelClient({ responses: [addDecision(modelJob())] })
    await judgeItem(ctx(client), item)
    expect(client.calls[0]!.user.length).toBeLessThanOrEqual(42_060)
    expect(existsSync(join(root, item.file))).toBe(false)
  })

  it('title이 빈 글이면 ModelError output(addJobValidationError가 아니다)', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ title: '' }))] })
    await expect(judgeItem(ctx(client), item)).rejects.toMatchObject({ name: 'ModelError', kind: 'output' })
    expect(existsSync(join(root, 'jobs'))).toBe(false)
  })

  it('companyName이 빈 글이면 규격 검증을 통과하지 못한다', () => {
    // 실제 모델 검증은 클라이언트가 실패를 받아 다시 묻는다(judgeItem 밖). 여기서는 judgeJob 규격만 확인한다
    expect(judgeOutput.safeParse(addDecision(modelJob({ companyName: '' }))).success).toBe(false)
    expect(judgeOutput.safeParse(addDecision(modelJob())).success).toBe(true)
  })

  it('대기열 상세에 회사 이름 칸이 있으면 모델 값 대신 그 값을 쓴다', async () => {
    const item = queueItem('q1.json', inboxBody({ detail: { title: 'x', postingId: '1001', company: 'Redacted' } }))
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ companyName: 'REDACTED' }))] })
    const result = await judgeItem(ctx(client), item)
    const job = readJob(result.id)
    expect(readCompany(job.companyId).name).toBe('Redacted')
  })

  it('대기열 상세에 회사 이름 칸이 없으면 모델 값(빈 글이면 실패)을 쓴다', async () => {
    // detail.companyName은 그룹바이·링크에어리, detail.company는 원티드·사람인·잡코리아·점프잇이 내는 칸
    const item = queueItem('q1.json', inboxBody({ detail: { title: 'x', postingId: '1001', companyName: null } }))
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ companyName: '모델 회사' }))] })
    const result = await judgeItem(ctx(client), item)
    const job = readJob(result.id)
    expect(readCompany(job.companyId).name).toBe('모델 회사')
  })

  it('deadline.date가 YYYY-MM-DD 형식이 아니면 ModelError output', async () => {
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ deadline: { date: '2026년 12월 31일', rolling: false } }))] })
    await expect(judgeItem(ctx(client), item)).rejects.toMatchObject({ name: 'ModelError', kind: 'output' })
    expect(existsSync(join(root, 'jobs'))).toBe(false)
  })

  it('출력 스키마의 JSON Schema 변환이 던지지 않는다(공급자 strict 형식)', () => {
    expect(() => jsonSchemaOf(judgeOutput)).not.toThrow()
  })
})

describe('judgeAll', () => {
  it('소스별 step을 남기고 newly created 공고 id를 돌려준다', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    const a = queueItem('q1.json', inboxBody({ listItem: { url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001', title: '프론트엔드 개발자' } }))
    const b = queueItem('q2.json', { ...inboxBody(), skill: 'source-wanted', site: '원티드', listItem: { url: 'https://www.wanted.co.kr/wd/401988', title: '백엔드 개발자' } })
    const client = new FakeModelClient({
      responses: [
        addDecision(modelJob()),
        addDecision(modelJob({ title: '백엔드 개발자', companyName: '별빛소프트', companyIdSuggestion: 'byeolbit-soft' })),
      ],
    })
    const out = await judgeAll(ctx(client, id), [a, b])
    expect(out.created).toHaveLength(2)
    const run = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const steps = run.steps.filter((s: { phase: string | null }) => s.phase === 'judge')
    expect(steps).toHaveLength(2)
    expect(steps.every((s: { status: string }) => s.status === 'done')).toBe(true)
    expect(steps.every((s: { added: number }) => s.added === 1)).toBe(true)
  })

  it('한 항목의 ModelError는 건너뛰고 다른 항목은 처리한다', async () => {
    const a = queueItem('q1.json', inboxBody({ listItem: { url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001', title: '프론트엔드 개발자' } }))
    const b = queueItem('q2.json', { ...inboxBody(), skill: 'source-wanted', site: '원티드', listItem: { url: 'https://www.wanted.co.kr/wd/401988', title: '백엔드 개발자' } })
    const client = new FakeModelClient({
      responses: [new ModelError('output', '출력이 잘못됨'), addDecision(modelJob({ title: '백엔드 개발자', companyName: '별빛소프트', companyIdSuggestion: 'byeolbit-soft' }))],
    })
    const logs: string[] = []
    const out = await judgeAll(ctx(client, null, logs), [a, b])
    expect(out.created).toHaveLength(1)
    expect(logs.some((l) => l.includes('공고 고르기 source-saramin'))).toBe(true)
    // 실패한 항목의 대기열 파일은 남아 있다
    expect(existsSync(join(root, a.file))).toBe(true)
    expect(existsSync(join(root, b.file))).toBe(false)
  })

  it('created-possible-duplicate도 created에 넣는다(적합도가 매겨야 하니)', async () => {
    // 같은 회사에 다른 공고가 먼저 있고, 비슷한 직무명이면 새 공고로 만들되 중복 후보로 표시한다
    ops.addJob(
      root,
      {
        title: '커머스 프론트엔드 개발자',
        companyId: 'noeul-labs',
        companyName: '노을랩스',
        source: { skill: 'source-saramin', site: '사람인', url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/9000', postingId: '9000' },
        summary: '기존 공고',
      },
      actor,
    )
    const item = queueItem('q1.json')
    const client = new FakeModelClient({ responses: [addDecision(modelJob({ title: '프론트엔드 개발자' }))] })
    const out = await judgeAll(ctx(client), [item])
    expect(out.created).toHaveLength(1)
    const job = readJob(out.created[0] as string)
    expect(job.possibleDuplicateOf).toEqual(['J-0001'])
  })
})
