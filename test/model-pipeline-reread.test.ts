import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { fingerprint } from '../src/core/refresh.ts'
import { rereadJob, rereadAll, rereadOutput } from '../src/server/model/pipelines/reread.ts'
import { jsonSchemaOf, ModelError } from '../src/server/model/client.ts'
import { COMMON_RULES } from '../src/server/model/prompts.ts'
import type { ScriptRunner } from '../src/server/model/scripts.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

let root: string
const actor = 'agent:model'

const ctx = (client: FakeModelClient): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId: null,
  actor,
  client,
  log: () => {},
  signal: new AbortController().signal,
})

const readJob = (id: string) => JSON.parse(readFileSync(join(root, 'jobs', `${id}.json`), 'utf8'))

const addJob = (n: number, title = '프론트엔드 개발자') =>
  ops.addJob(
    root,
    {
      title,
      companyId: 'noeul-labs',
      companyName: '노을랩스',
      source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${n}` },
      summary: 'React 기반 서비스 개발',
      requirements: ['React 3년 이상'],
      stack: ['React'],
    },
    actor,
  ).id

// detail.ts 를 돌린 것처럼 답하는 가짜 실행기. url 마다 답을 정한다. 답이 null이면 실패(json null)로 본다
const fakeRun = (answers: Record<string, unknown>): ScriptRunner => {
  const calls: { file: string; args: string[] }[] = []
  const run: ScriptRunner = async (file, args) => {
    calls.push({ file, args })
    const url = args[1] ?? ''
    const answer = answers[url]
    if (answer === undefined) return { json: null, raw: '', code: 1 }
    return { json: answer, raw: JSON.stringify(answer), code: 0 }
  }
  return Object.assign(run, { calls })
}

const detailChanged = { ok: true, title: '프론트엔드 개발자', mainTasks: '화면과 API 개발', requirements: 'React 5년 이상', stack: ['React', 'TypeScript'] }

// 변경이 없는 공고는 change가 null 이라 다시 읽음 표시가 남지 않는다. applyCheck 로 첫 지문을 심고 그다음 지문으로 변경을 만든다
const markChanged = (id: string, url: string, before: Record<string, unknown>, after: Record<string, unknown>) => {
  ops.applyCheck(root, id, { url, fingerprint: fingerprint(before), open: true, deadline: null }, actor)
  return ops.applyCheck(root, id, { url, fingerprint: fingerprint(after), open: true, deadline: null }, actor)
}

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-reread-')), 'data')
  ops.initVault(root)
})

describe('rereadJob', () => {
  it('상세를 읽으면 모델이 고친 칸만 저장되고, null 칸은 그대로', async () => {
    const id = addJob(1001)
    const url = 'https://www.wanted.co.kr/wd/1001'
    markChanged(id, url, { title: '프론트엔드 개발자', stack: ['React'] }, { title: '프론트엔드 개발자', stack: ['React', 'TypeScript'] })
    const client = new FakeModelClient({
      responses: [
        { summary: '동시통역 AI 서비스 화면 개발', requirements: null, preferred: null, duties: null, hiring: null, stack: ['React', 'TypeScript'], salaryText: null },
      ],
    })
    const run = fakeRun({ [url]: detailChanged })
    const r = await rereadJob(ctx(client), { id, title: '프론트엔드 개발자', fields: ['본문', '기술'] }, { run })
    expect(r).toBe('updated')
    const job = readJob(id)
    expect(job.summary).toBe('동시통역 AI 서비스 화면 개발')
    expect(job.stack).toEqual(['React', 'TypeScript'])
    expect(job.requirements).toEqual(['React 3년 이상']) // null 이라 그대로
    expect(job.change.rereadAt).not.toBeNull()
  })

  it('detail.ts 는 열린 출처의 url 로 --url 인자 하나만 받는다', async () => {
    const id = addJob(1002)
    const client = new FakeModelClient({ responses: [{ summary: null, requirements: null, preferred: null, duties: null, hiring: null, stack: null, salaryText: null }] })
    const calls: { file: string; args: string[] }[] = []
    const run: ScriptRunner = async (file, args) => {
      calls.push({ file, args })
      return { json: detailChanged, raw: '', code: 0 }
    }
    const r = await rereadJob(ctx(client), { id, title: '프론트엔드 개발자', fields: ['본문'] }, { run })
    expect(r).toBe('updated')
    expect(calls).toEqual([{ file: join(process.cwd(), '.agents/skills/source-wanted/scripts/detail.ts'), args: ['--url', 'https://www.wanted.co.kr/wd/1002'] }])
  })

  it('상세를 하나도 못 읽으면 빈 patch 로 다시 읽음만 표시하고 marked', async () => {
    const id = addJob(1003)
    const url = 'https://www.wanted.co.kr/wd/1003'
    markChanged(id, url, { title: '프론트엔드 개발자' }, { title: '프론트엔드 개발자 ', stack: ['React'] })
    const client = new FakeModelClient({ responses: [] }) // 모델은 부르면 안 된다
    const run = fakeRun({}) // 아무 url 이든 실패
    const r = await rereadJob(ctx(client), { id, title: '프론트엔드 개발자', fields: ['본문'] }, { run })
    expect(r).toBe('marked')
    expect(client.calls).toEqual([])
    const job = readJob(id)
    expect(job.change.rereadAt).not.toBeNull()
    expect(job.summary).toBe('React 기반 서비스 개발') // 내용 그대로
  })

  it('system 에 COMMON_RULES 와 update-jobs·source-wanted 구획이 들어간다', async () => {
    const id = addJob(1004)
    const client = new FakeModelClient({ responses: [{ summary: null, requirements: null, preferred: null, duties: null, hiring: null, stack: null, salaryText: null }] })
    const run = fakeRun({ 'https://www.wanted.co.kr/wd/1004': detailChanged })
    await rereadJob(ctx(client), { id, title: '프론트엔드 개발자', fields: ['본문'] }, { run })
    const call = client.calls[0]!
    expect(call.system.startsWith(COMMON_RULES)).toBe(true)
    expect(call.system).toContain('바뀐 공고 다시 읽기')
    expect(call.system).toContain('jv로 더하기')
    expect(call.user).toContain('지금 공고')
    expect(call.user).toContain('새 상세')
    expect(call.user).toContain('mainTasks')
  })

  it('주요 업무와 전형은 빈 목록이면 []로 저장한다(원문에 없는 칸은 빈 것으로)', async () => {
    const id = addJob(1005)
    const client = new FakeModelClient({
      responses: [{ summary: null, requirements: null, preferred: null, duties: [], hiring: { steps: [], notes: [] }, stack: null, salaryText: null }],
    })
    const run = fakeRun({ 'https://www.wanted.co.kr/wd/1005': detailChanged })
    const r = await rereadJob(ctx(client), { id, title: '프론트엔드 개발자', fields: ['주요 업무', '전형'] }, { run })
    expect(r).toBe('updated')
    const job = readJob(id)
    expect(job.duties).toEqual([])
    expect(job.hiring).toEqual({ steps: [], notes: [] })
  })

  it('출력 스키마의 JSON Schema 변환이 던지지 않는다(공급자 strict 형식)', () => {
    expect(() => jsonSchemaOf(rereadOutput)).not.toThrow()
  })
})

describe('rereadAll', () => {
  it('단계 기록을 남기고 updated 수를 세운다', async () => {
    const id1 = addJob(2001)
    const id2 = addJob(2002, '백엔드 개발자')
    const client = new FakeModelClient({
      responses: [
        { summary: '새 요약 1', requirements: null, preferred: null, duties: null, hiring: null, stack: null, salaryText: null },
        { summary: null, requirements: null, preferred: null, duties: null, hiring: null, stack: null, salaryText: null },
      ],
    })
    const run = fakeRun({
      'https://www.wanted.co.kr/wd/2001': detailChanged,
      'https://www.wanted.co.kr/wd/2002': detailChanged,
    })
    const { id: runId } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'update-jobs', skills: ['update-jobs'] }, actor)
    await rereadAll({ ...ctx(client), runId }, [{ id: id1, title: '프론트엔드 개발자', fields: ['본문'] }, { id: id2, title: '백엔드 개발자', fields: ['본문'] }], { run })
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${runId}.json`), 'utf8'))
    const phase = runFile.steps.find((s: { phase: string }) => s.phase === 'reread')
    // 두 공고 모두 patched(null 제외)되어 updated로 센다
    expect(phase).toMatchObject({ skill: 'update-jobs', status: 'done', updated: 2 })
  })

  it('한 공고가 실패해도 다음 공고를 하고 단계를 failed 로 남긴다', async () => {
    const id1 = addJob(3001)
    const id2 = addJob(3002, '백엔드 개발자')
    markChanged(id1, 'https://www.wanted.co.kr/wd/3001', { title: '프론트엔드 개발자' }, { title: '프론트엔드 개발자 ', stack: ['React'] })
    markChanged(id2, 'https://www.wanted.co.kr/wd/3002', { title: '백엔드 개발자' }, { title: '백엔드 개발자 ', stack: ['React'] })
    const client = new FakeModelClient({
      responses: [new ModelError('output', '틀린 출력'), { summary: null, requirements: null, preferred: null, duties: null, hiring: null, stack: null, salaryText: null }],
    })
    const run = fakeRun({
      'https://www.wanted.co.kr/wd/3001': detailChanged,
      'https://www.wanted.co.kr/wd/3002': detailChanged,
    })
    const { id: runId } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'update-jobs', skills: ['update-jobs'] }, actor)
    await rereadAll({ ...ctx(client), runId }, [{ id: id1, title: '프론트엔드 개발자', fields: ['본문'] }, { id: id2, title: '백엔드 개발자', fields: ['본문'] }], { run })
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${runId}.json`), 'utf8'))
    const phase = runFile.steps.find((s: { phase: string }) => s.phase === 'reread')
    expect(phase).toMatchObject({ status: 'failed', updated: 1 })
    // 실패한 공고는 change가 그대로(다시 읽음 표시 없음), 두 번째 공고는 patched되어 updated로 셈
    expect(readJob(id1).change.rereadAt).toBeNull()
    expect(readJob(id2).change.rereadAt).not.toBeNull()
  })
})