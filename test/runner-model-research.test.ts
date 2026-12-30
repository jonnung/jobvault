// startResearch 의 agent 'model' 경로 시험(「새 공고 찾기」 단추와 예약 실행이 타는 길).
// 실제 data·네트워크·ego lite·claude/codex 는 쓰지 않는다: 임시 data(ops.initVault), 임시 JOBVAULT_KEYS_FILE,
// FakeModelClient, node:child_process mock(spawnSync 는 ego-browser 만 성공, spawn 은 가짜 자식이 즉시 close 0).
// 예산 시험만 임시 대기열에 실제 research.ts를 실행한다. 사이트 읽기는 모두 가짜다.
// repoRoot 는 실제 저장소(process.cwd()): computeTodo·listSkills 가 .agents/skills 와 scripts/ 를 여기서 읽는다.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ops from '../src/core/ops.ts'
import { collectionLimits, listInbox, writeInbox } from '../src/core/inbox.ts'
import { startAgentRun, startResearch, stopRun } from '../src/server/runner.ts'
import { readRunLog } from '../src/server/runlog.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import type { OpenModelDeps } from '../src/server/model/factory.ts'
import { ModelError, type CallOptions } from '../src/server/model/client.ts'

// factory 의 openModel 을 FakeModelClient 로 바꾼다. lastClient 로 응답을 정하고 호출을 본다
let lastClient: FakeModelClient | null = null
vi.mock('../src/server/model/factory.ts', () => ({
  MODEL_ACTOR: 'agent:model',
  openModel: (_root: string, _deps?: OpenModelDeps) => {
    const client = lastClient ?? new FakeModelClient({ responses: ({}) => ({}) })
    return { cfg: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9999', model: 'fake-model' }, client }
  },
}))

// spawnSync: ego-browser 만 성공. spawn: bin·args 를 남기고 stdout/stderr/close 가 붙은 가짜 자식을 돌려준다
const spawned: { bin: string; args: string[] }[] = []
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const fakeChild = (bin: string, args: string[]) => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough; stdout: PassThrough; stderr: PassThrough
      kill: (signal?: string) => void
    }
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin.on('data', (input) => {
      const text = input.toString()
      const answer = text.includes('fit_output') ? { score: 82, reasons: ['경험 일치'], gaps: [] } : text.includes('judge_output') && !text.includes('형식 재시도') ? {} : text.includes('manual_output') ? { keywords: ['React'] } : { decision: 'mismatch', job: null, note: '직무 불일치' }
      const result = JSON.stringify(answer)
      child.stdout.write(JSON.stringify(bin === 'codex' ? { type: 'item.completed', item: { type: 'agent_message', text: result } } : { type: 'result', result }) + '\n')
    })
    if (manualLinks.length && args[0]?.endsWith('/research.ts')) {
      actual.execFileSync(process.execPath, args, { env: { ...process.env, JOBVAULT_DATA: root } })
    }
    if (args.includes('--search')) setImmediate(() => child.stdout.write(JSON.stringify({ ok: true, links: manualLinks }) + '\n'))
    if (args.includes('--url')) setImmediate(() => child.stdout.write('{"ok":true,"title":"개발자"}\n'))
    child.kill = () => undefined
    setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit('close', 0) }) // 가짜 자식은 즉시 종료 성공으로 닫힌다
    return child
  }
  return {
    ...actual,
    spawnSync: vi.fn((bin: string, args: string[]) =>
      bin === 'codex' ? { status: 0, stdout: 'API key', stderr: '' } : bin === 'claude' ? { status: 0, stdout: '{"loggedIn":true}', stderr: '' } : bin === 'ego-browser' ? { status: 0, stdout: 'ego-browser 1.0.0', stderr: '' } : { status: 1, stdout: '', stderr: '' }),
    spawn: vi.fn((bin: string, args: string[]) => {
      spawned.push({ bin, args })
      return fakeChild(bin, args)
    }),
  }
})

let manualLinks: { href: string }[] = []
let root: string
let keysFile: string
const savedKeysFile = process.env.JOBVAULT_KEYS_FILE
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
  commute: { from: '잠실역', fromCoords: null, maxMinutes: 60, mode: 'transit' },
}

// settings.json 은 check() 가 규격 검사한다(singles 의 settings). 그래서 전체 규격으로 쓴다
const writeModelSettings = (model: unknown) => writeFileSync(join(root, 'settings.json'), JSON.stringify({
  schemaVersion: 1, createdAt: '2026-12-01T10:00:00+09:00', updatedAt: '2026-12-01T10:00:00+09:00', updatedBy: actor,
  defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', model,
}, null, 2) + '\n')

// modelAgentInfo(ready 판정)는 실제 settings 를 읽는다. openModel mock 의 cfg 와는 별개
const modelConfig = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null }

const readRun = (id: string) => JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8')) as { status: string; errors: string[] }

// 실행 기록이 running 에서 벗어나기를 기다린다(실행은 비동기라 즉시 닫히지 않는다)
async function waitForRunClosed(id: string, timeoutMs = 10_000): Promise<void> {
  const at = Date.now()
  while (readRun(id).status === 'running') {
    if (Date.now() - at > timeoutMs) throw new Error(`실행 ${id} 가 ${timeoutMs}ms 안에 닫히지 않았다`)
    await new Promise((r) => setTimeout(r, 20)) // 실행 스레드는 다른 모듈의 이벤트로 알릴 수 없어 상태 폴링으로 닫힘을 기다린다
  }
}

// 모델 응답: schemaName 마다 응답을 정한다(호출 순서에 의존하지 않게)
const responsesFor = () => (o: { schemaName: string }): unknown => {
  switch (o.schemaName) {
    case 'prepare_output':
      return { args: ['--query', 'frontend'] }
    case 'judge_output':
      return { decision: 'add', note: '조건에 맞음', job: modelJob() }
    case 'fit_output':
      return { score: 80, reasons: ['요건이 맞음'], gaps: [] }
    default:
      throw new Error(`정하지 않은 schemaName: ${o.schemaName}`)
  }
}

// 모델이 주는 공고 정보. 서버가 채우는 칸(출처, id, 좌표)은 없다
const modelJob = () => ({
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
})

// 대기열에 공고 하나를 넣고 todo.agentNeeded 를 참으로 만든다
const queueItem = () => writeInbox(root, 'q1.json', {
  skill: 'source-saramin',
  site: '사람인',
  collectedAt: '2026-12-10T09:00:00+09:00',
  listItem: { url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001', title: '프론트엔드 개발자' },
  detail: { title: '프론트엔드 개발자', postingId: '1001' },
})

beforeEach(() => {
  const tmp = mkdtempSync(join(tmpdir(), 'jv-runner-research-'))
  root = join(tmp, 'data')
  ops.initVault(root)
  ops.setSingle(root, 'preferences', preferences, actor)
  ops.setSourceEnabled(root, 'source-saramin', true, actor) // list.ts 있는 소스 → queryNeeded(prepare 단계)
  keysFile = join(tmp, 'keys.json')
  process.env.JOBVAULT_KEYS_FILE = keysFile
  writeModelSettings(modelConfig)
  manualLinks = []
  spawned.length = 0
  lastClient = null
})

afterEach(() => {
  rmSync(join(tmpdir(), 'jv-runner-research-'), { recursive: true, force: true })
  if (savedKeysFile === undefined) delete process.env.JOBVAULT_KEYS_FILE
  else process.env.JOBVAULT_KEYS_FILE = savedKeysFile
})

it.each(['codex', 'claude-code'] as const)('%s: 선택한 재평가 대상만 건별 호출하고 저장한다', async agent => {
  const ids = [1, 2].map(n => ops.addJob(root, { title: `개발자 ${n}`, companyId: 'sample', companyName: '샘플', requirements: ['React 개발'],
    source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${n}` } }, actor).id)
  const { id } = startAgentRun({ root, repoRoot: process.cwd(), agent, task: 'rescore-jobs', ids: ids.slice(1) })
  await waitForRunClosed(id)
  expect(ops.loadJobs(root).map(j => j.fit?.score)).toEqual([undefined, 82])
  expect(readRun(id)).toMatchObject({ status: 'done', steps: [{ updated: 1 }] })
})

it.each(['codex', 'claude-code'] as const)('%s: 서버가 리멤버를 읽고 기존 대기열을 건별로 비운다', async (agent) => {
  ops.setSourceEnabled(root, 'source-saramin', false, actor)
  ops.setSourceEnabled(root, 'source-remember', true, actor)
  queueItem()
  const { id } = startResearch({ root, repoRoot: process.cwd(), agent, task: 'find-jobs' })
  await waitForRunClosed(id)
  expect(spawned.some(c => c.bin === process.execPath && c.args.includes('--search') && c.args.includes('React'))).toBe(true)
  expect(spawned.filter(c => c.bin !== process.execPath)).toHaveLength(3)
  expect(readRun(id)).toMatchObject({ status: 'done', errors: [] })
})

it('자동 수집 24건 중 마감 10건이 있어도 수동 상세는 6건만 읽는다', async () => {
  ops.setSourceEnabled(root, 'source-saramin', false, actor)
  ops.setSourceEnabled(root, 'source-remember', true, actor)
  for (let i = 0; i < 24; i++) {
    writeInbox(root, `auto-${i}.json`, {
      skill: 'source-saramin', site: '사람인', collectedAt: '2026-12-10T09:00:00+09:00',
      listItem: { url: `https://www.saramin.co.kr/zf_user/jobs/view/job-id/${1000 + i}`, title: '개발자' },
      detail: { title: '개발자', closed: i < 10 },
    })
  }
  manualLinks = Array.from({ length: 20 }, (_, i) => ({ href: `https://career.rememberapp.co.kr/job/posting/${2000 + i}` }))
  lastClient = new FakeModelClient({ responses: o => o.schemaName === 'manual_output'
    ? { keywords: ['React'] } : { decision: 'mismatch', job: null, note: '직무 불일치' } })
  const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
  await waitForRunClosed(id)
  expect(spawned.filter(c => c.args.includes('--url'))).toHaveLength(6)
  expect(lastClient.calls.filter(c => c.schemaName === 'judge_output')).toHaveLength(20)
  expect(listInbox(root)).toHaveLength(0)
  expect(readRun(id).status).toBe('done')
})

it('기존 수집기에 남은 예산을 나누되 리멤버 몫을 남긴다', () => {
  expect(collectionLimits(30, 30, 4, 1)).toEqual([6, 6, 6, 6])
  expect(collectionLimits(7, 30, 3, 0)).toEqual([3, 2, 2])
  expect(collectionLimits(0, 30, 2, 1)).toEqual([0, 0])
  expect(collectionLimits(30, 5, 1, 1)).toEqual([5])
})

describe('startResearch: model agent', () => {
  it('적합도 호출이 실패하면 공고를 보존하되 성공으로 닫지 않는다', async () => {
    queueItem()
    lastClient = new FakeModelClient({ responses: o => {
      if (o.schemaName === 'fit_output') throw new ModelError('output', 'invalid')
      return responsesFor()(o)
    } })
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
    await waitForRunClosed(id)
    expect(readRun(id).status).toBe('failed')
    expect(readRun(id).errors.join()).toContain('job-fit')
    expect(listInbox(root)).toHaveLength(0)
  })
  it('31건이면 새로 읽지 않고 30건만 판단한 뒤 다음 몫 1건을 실패로 세지 않는다', async () => {
    ops.setSourceEnabled(root, 'source-saramin', false, actor)
    ops.setSourceEnabled(root, 'source-remember', true, actor)
    for (let i = 0; i < 31; i++) writeInbox(root, `old-${i}.json`, {
      skill: 'source-saramin', site: '사람인', collectedAt: '2026-12-10T09:00:00+09:00',
      listItem: { url: `https://www.saramin.co.kr/zf_user/jobs/view/job-id/${1000+i}`, title: '공고' }, detail: { title: '공고' },
    })
    lastClient = new FakeModelClient({ responses: () => ({ decision: 'mismatch', note: '직무 불일치', job: null }) })
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
    await waitForRunClosed(id)
    expect(lastClient.calls).toHaveLength(30)
    expect(listInbox(root)).toHaveLength(1)
    expect(readRun(id)).toMatchObject({ status: 'done', errors: [] })
  })
  it('판단 오류는 항목을 보존하고 실패로 기록한다', async () => {
    queueItem()
    lastClient = new FakeModelClient({ responses: o => {
      if (o.schemaName === 'judge_output') throw new ModelError('output', 'invalid')
      return responsesFor()(o)
    } })
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
    await waitForRunClosed(id)
    expect(listInbox(root)).toHaveLength(1)
    expect(readRun(id).status).toBe('failed')
    expect(readRun(id).errors.join()).toContain('1건')
    expect(readRun(id).errors.join()).toContain('invalid')
  })
  it('find-jobs 가 done 으로 닫히고, 기록에 「AI 모델 직접 호출」 줄이 있고, prepare·judge 호출이 있다', async () => {
    lastClient = new FakeModelClient({ responses: responsesFor() })
    queueItem()
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
    await waitForRunClosed(id)
    expect(readRun(id).status).toBe('done')
    const log = readRunLog(root, id)
    expect(log?.some((l) => l.text.includes('AI 모델 직접 호출'))).toBe(true)
    expect(lastClient!.calls.some((c) => c.schemaName === 'prepare_output')).toBe(true)
    expect(lastClient!.calls.some((c) => c.schemaName === 'judge_output')).toBe(true)
  })

  it('spawn 된 bin 은 모두 process.execPath 다(claude·codex 가 없다)', async () => {
    lastClient = new FakeModelClient({ responses: responsesFor() })
    queueItem()
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
    await waitForRunClosed(id)
    expect(spawned.length).toBeGreaterThan(0)
    expect(spawned.every((c) => c.bin === process.execPath)).toBe(true)
    expect(spawned.some((c) => c.bin === 'claude' || c.bin === 'codex')).toBe(false)
  })

  it('모델 단계 도중 stopRun 하면 stopped 로 닫히고 클라이언트가 받은 signal 이 abort 된다', async () => {
    // FakeModelClient.callJson 은 responses() 반환을 await 하지 않는다. abort 를 기다리는 Promise 를
    // 반환하면 unhandled rejection 이 되므로, 대신 prepare 호출이 끝나기 전에 stopRun 을 걸어 signal 을 끊는다.
    // 첫 모델 호출(prepare)에서 signal 을 받아 두고, 다음 tick 에 stopRun → killAll 이 abort.signal 을 끊는다.
    let got: AbortSignal | undefined
    let runId = ''
    lastClient = new FakeModelClient({
      responses: (o: CallOptions<unknown>) => {
        got = o.signal
        if (!runId) queueMicrotask(() => { stopRun(root, runId) }) // prepare 도중에 멈춘다
        if (o.signal?.aborted) throw new ModelError('aborted', '사용자가 멈췄습니다')
        return responsesFor()(o)
      },
    })
    queueItem()
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'find-jobs' })
    runId = id
    await waitForRunClosed(id)
    expect(readRun(id).status).toBe('stopped')
    expect(got?.aborted).toBe(true)
  })

  it('update-jobs 도 model 로 done 으로 닫힌다', async () => {
    lastClient = new FakeModelClient({ responses: responsesFor() })
    const { id } = startResearch({ root, repoRoot: process.cwd(), agent: 'model', task: 'update-jobs' })
    await waitForRunClosed(id)
    expect(readRun(id).status).toBe('done')
  })
})