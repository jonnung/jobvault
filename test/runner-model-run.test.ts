// 실행기 연동 시험(docs/model-mode.md §4): agent 'model' 이 startAgentRun 에서 프로세스를 띄우지 않고
// 서버가 모델 단계를 돌이는지 본다. 실제 data·네트워크·ego lite·스크립트는 쓰지 않는다:
// 임시 data(ops.initVault), 임시 JOBVAULT_KEYS_FILE, FakeModelClient, 가짜 commute 기계 단계만 쓴다.
// commute 작업은 브라우저 검사를 통과하므로 소스 스킬 문서(needs: browser)가 임시 repo 에 있어야 한다.
// startResearch 모델 경로는 scripts/research.ts 기계 단계를 실제로 돌려 사이트를 읽으므로
// 시험하지 않는다(run.ts 수준의 runResearchStage 시험과 수동 확인으로 본다).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import * as ops from '../src/core/ops.ts'
import { runSingleTask } from '../src/server/model/run.ts'
import { startAgentRun, stopRun, RunError } from '../src/server/runner.ts'
import { readRunLog } from '../src/server/runlog.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import { ModelError } from '../src/server/model/client.ts'
import type { StageCtx } from '../src/server/model/stages.ts'
import type { OpenModelDeps } from '../src/server/model/factory.ts'

// factory 의 openModel 을 시험용 FakeModelClient 로 바꾼다. lastClient 로 응답을 정하고 호출을 본다
let lastClient: FakeModelClient | null = null
let lastDeps: OpenModelDeps | undefined
vi.mock('../src/server/model/factory.ts', () => ({
  MODEL_ACTOR: 'agent:model',
  openModel: (root: string, deps?: OpenModelDeps) => {
    lastDeps = deps
    const client = lastClient ?? new FakeModelClient({ responses: ({}) => ({}) })
    return { cfg: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9999', model: 'fake-model' }, client }
  },
}))

let root: string
let repo: string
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

// modelAgentInfo(detectAgents)는 mock 을 쓰지 않고 settings 를 읽는다. openModel 의 mock 은 cfg 를
// 따로 정하지만 ready 판정은 실제 settings 에서 나온다 → 유효한 model 설정이 있어야 한다
const modelConfig = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null }

const readRun = (id: string) => JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8')) as { status: string; errors: string[]; steps: { note?: string }[] }

let jobSeq = 0
const addJob = () => ops.addJob(root, {
  title: `개발자 ${++jobSeq}`,
  companyId: 'noeul-labs',
  companyName: '노을랩스',
  source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${jobSeq}` },
  requirements: ['백엔드 개발 경력 3년 이상'], // 견줄 내용이 없는 공고는 모델에 묻지 않는다
}, actor).id

// 적합도가 낡은 상태를 만든다(ops.setJob은 scoredAt을 지금으로 찍으므로 파일로 직접 고친다)
const setStaleFit = (id: string) => {
  const path = join(root, 'jobs', `${id}.json`)
  const job = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  job.fit = { score: 50, reasons: ['예전 이력으로 매김'], gaps: [], scoredAt: '2020-01-01T00:00:00+09:00' }
  writeFileSync(path, JSON.stringify(job, null, 2) + '\n')
}

// 실행 기록이 running 에서 벗어나기를 기다린다(실행은 비동기라 즉시 닫히지 않는다).
// 파일 감시라 wall-clock 대기가 아니라 상태 변화를 기다린다
async function waitForRunClosed(id: string, timeoutMs = 10_000): Promise<void> {
  const at = Date.now()
  while (readRun(id).status === 'running') {
    if (Date.now() - at > timeoutMs) throw new Error(`실행 ${id} 가 ${timeoutMs}ms 안에 닫히지 않았다`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

const ctxWith = (client: FakeModelClient, logs: string[]): StageCtx => ({
  root,
  repoRoot: repo,
  runId: null,
  actor,
  client,
  log: (t) => logs.push(t),
  signal: new AbortController().signal,
})

beforeEach(() => {
  const tmp = mkdtempSync(join(tmpdir(), 'jv-model-run2-'))
  root = join(tmp, 'data')
  ops.initVault(root)
  ops.setSingle(root, 'preferences', preferences, actor)
  // 임시 repo 에 소스 스킬 문서(최소 SKILL.md)를 심는다: enabledSkills · startResearch 는
  // repoRoot 의 .agents/skills 를 읽으므로 켠 소스가 목록에 있어야 한다
  repo = join(tmp, 'repo')
  rmSync(repo, { recursive: true, force: true })
  mkdirSync(join(repo, '.agents', 'skills', 'source-saramin'), { recursive: true })
  writeFileSync(join(repo, '.agents', 'skills', 'source-saramin', 'SKILL.md'), [
    '---',
    'name: source-saramin',
    'description: 사람인에서 공고를 찾아 jobvault에 더한다.',
    'jobvault:',
    '  kind: source',
    '  label: 사람인',
    '  needs: [browser]',
    '---',
    '',
    '# 사람인 공고 찾기',
  ].join('\n') + '\n')
  keysFile = join(tmp, 'keys.json')
  process.env.JOBVAULT_KEYS_FILE = keysFile
  // modelAgentInfo(ready 판정)는 실제 settings 를 읽는다. openModel mock 의 cfg 와는 별개
  writeModelSettings(modelConfig)
  ops.setSourceEnabled(root, 'source-saramin', true, actor)
})

afterEach(() => {
  rmSync(join(tmpdir(), 'jv-model-run2-'), { recursive: true, force: true })
  if (savedKeysFile === undefined) delete process.env.JOBVAULT_KEYS_FILE
  else process.env.JOBVAULT_KEYS_FILE = savedKeysFile
})

describe('startAgentRun: model', () => {
  it('단일 작업이 모델 단계로 돌고 done으로 닫힌다(프로세스 없음)', async () => {
    // check() 가 '지원한 뒤 단계인데 지원일이 없습니다' 로 에러를 낸다(규격: interview 단계는 appliedAt 필요).
    // 회사 파일도 미리 만들어 둔다(companyId 검사가 에러가 된다). 모델 응답에 valid 한 날짜를 넣는다
    ops.upsertCompany(root, { id: 'noeul-labs', name: '노을랩스' }, actor)
    const appId = ops.addApplication(root, { companyId: 'noeul-labs', title: '프론트엔드 개발자' }, actor).id
    lastClient = new FakeModelClient({
      responses: ({}) => ({
        stage: 'interview', stageNote: '1차 면접', appliedAt: '2026-12-01', channel: null, contact: null, expectedSalary: null,
        next: null, clearNext: true, event: null, result: null,
      }),
    })
    const out = startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'update-application', skills: [], target: appId, note: '면접 잡혔어요' })
    await waitForRunClosed(out.id)
    const run = readRun(out.id)
    expect(run.status).toBe('done')
    expect(run.errors).toEqual([])
    // 로그에 공급자·모델 이름이 남는다(docs/model-mode.md §4)
    const log = readRunLog(root, out.id)
    expect(log?.some((l) => l.text.includes('AI 모델 직접 호출'))).toBe(true)
    // 모델이 준 stage 가 지원 기록에 저장된다
    expect(lastClient?.calls.some((c) => c.label.includes(appId))).toBe(true)
  })

  it('단일 작업의 대상이 없으면 ValidationError 로 failed 로 닫힌다', async () => {
    lastClient = new FakeModelClient({ responses: ({}) => ({}) })
    const out = startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'update-application', skills: [], target: null, note: null })
    await waitForRunClosed(out.id)
    const run = readRun(out.id)
    expect(run.status).toBe('failed')
    expect(run.errors.join(' ')).toContain('규격에 맞지 않아')
  })

  it('commute 작업은 기계 단계(주입 함수)만 부르고 모델은 부르지 않는다(run.ts 조립)', async () => {
    const logs: string[] = []
    const client = new FakeModelClient({ responses: () => { throw new Error('commute 에서 모델은 부르지 않는다') } })
    const calls: (string[] | null)[] = []
    await runSingleTask(ctxWith(client, logs), 'commute', { target: null, note: null, skills: [] }, { commute: async (ids) => { calls.push(ids) } })
    // commute 는 deps.commute 를 target 그대로(null 또는 [target]) 부른다. target 이 없으면 null
    expect(calls).toEqual([null])
    expect(client.calls).toHaveLength(0)
  })

  it('update-application 은 target 이 없으면 ValidationError', async () => {
    const logs: string[] = []
    const client = new FakeModelClient({ responses: () => ({}) })
    const ctx = ctxWith(client, logs)
    await expect(runSingleTask(ctx, 'update-application', { target: null, note: 'x', skills: [] })).rejects.toThrow(ops.ValidationError)
    await expect(runSingleTask(ctx, 'update-application', { target: 'A-0001', note: null, skills: [] })).rejects.toThrow(ops.ValidationError)
  })

  it('commute 는 deps.commute 가 없으면 에러', async () => {
    const logs: string[] = []
    const client = new FakeModelClient({ responses: () => ({}) })
    await expect(runSingleTask(ctxWith(client, logs), 'commute', { target: null, note: null, skills: [] })).rejects.toThrow('출퇴근 기계 단계를 넘기지 않았습니다')
  })

  it('stopRun 이 RUNNING 인 모델 실행을 멈추면 stopped 로 닫힌다', async () => {
    let seenAbort = false
    ops.upsertCompany(root, { id: 'noeul-labs', name: '노을랩스' }, actor)
    ops.addApplication(root, { companyId: 'noeul-labs', title: '프론트엔드 개발자' }, actor)
    lastClient = new FakeModelClient({
      responses: ({}) => {
        seenAbort = true
        throw new Error('호출이 끝나지 않는다')
      },
    })
    const out = startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'update-application', skills: [], target: 'A-0001', note: '취소했어요' })
    stopRun(root, out.id)
    await waitForRunClosed(out.id)
    expect(readRun(out.id).status).toBe('stopped')
    expect(seenAbort).toBe(true)
  })

  it('모델 설정이 없으면 agent-not-ready RunError', () => {
    writeModelSettings(null)
    expect(() => startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'commute', skills: [] })).toThrow(RunError)
  })

  it('좌표 자동 저장과 동일한 조건 재저장은 기준을 유지하고 실제 변경만 갱신한다', () => {
    const path = join(root, 'profile', 'preferences.json')
    const read = () => JSON.parse(readFileSync(path, 'utf8'))
    const old = '2020-01-01T00:00:00+09:00'
    writeFileSync(path, JSON.stringify({ ...read(), createdAt: old, updatedAt: old }))
    const commute = { ...preferences.commute, fromCoords: { lat: 37, lng: 127 } }
    ops.patchSingle(root, 'preferences', { commute }, 'system')
    expect(read()).toMatchObject({ updatedAt: old, commute })
    ops.setSingle(root, 'preferences', { ...preferences, commute }, actor)
    expect(read().updatedAt).toBe(old)
    ops.patchSingle(root, 'preferences', { commute: { ...commute, maxMinutes: 77 } }, actor)
    expect(read().updatedAt).not.toBe(old)
  })

  it('다시 매길 공고가 없으면 실행을 만들지 않고 nothing-to-do', () => {
    expect(() => startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'rescore-jobs', skills: [] })).toThrow(RunError)
    expect(() => startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'rescore-jobs', skills: [] })).toThrow('다시 매길 공고가 없습니다')
  })

  it('40건이 넘어도 끝까지 재평가하고 기존 점수를 판단 자료에 넣지 않는다', async () => {
    for (let i = 0; i < 73; i++) setStaleFit(addJob())
    lastClient = new FakeModelClient({ responses: () => ({ score: 85, reasons: ['경력 일치'], gaps: [] }) })
    const { id } = startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'rescore-jobs' })
    await waitForRunClosed(id)
    expect(readRun(id)).toMatchObject({ status: 'done', steps: [{ updated: 73 }] })
    expect(lastClient.calls).toHaveLength(73)
    expect(lastClient.calls[0]?.user).not.toContain('예전 이력으로 매김')
    expect(ops.loadJobs(root).every(j => j.fit?.score === 85)).toBe(true)
  })

  it('점수가 없으면 기존 점수를 유지하고 실제 저장한 수만 보고한다', async () => {
    const a = addJob(), b = addJob()
    setStaleFit(a); setStaleFit(b)
    lastClient = new FakeModelClient({ responses: [{ score: null, reasons: [], gaps: [] }, { score: 85, reasons: ['경력 일치'], gaps: [] }] })
    const { id } = startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'rescore-jobs' })
    await waitForRunClosed(id)
    expect(readRun(id)).toMatchObject({ status: 'failed', steps: [{ status: 'failed', updated: 1 }] })
    expect(readRun(id).errors.join()).toContain(a)
    expect(ops.loadJobs(root).map(j => j.fit?.score)).toEqual([50, 85])
  })

  it('rescore-jobs 는 대상마다 적합도를 다시 매기고 done 으로 닫힌다', async () => {
    const a = addJob()
    const b = addJob()
    setStaleFit(a)
    setStaleFit(b)
    lastClient = new FakeModelClient({
      responses: [
        { score: 80, reasons: ['백엔드 경력이 맞는다'], gaps: [] },
        { score: 81, reasons: ['기술이 겹친다'], gaps: ['도메인 경험 없음'] },
      ],
    })
    const out = startAgentRun({ root, repoRoot: repo, agent: 'model', task: 'rescore-jobs', skills: [] })
    await waitForRunClosed(out.id)
    const run = readRun(out.id)
    expect(run.status).toBe('done')
    expect(run.errors).toEqual([])
    expect(lastClient?.calls.filter((c) => c.label.includes('적합도')).map((c) => c.label)).toEqual([`적합도 ${a}`, `적합도 ${b}`])
    const fits = [a, b].map((id) => JSON.parse(readFileSync(join(root, 'jobs', `${id}.json`), 'utf8')).fit.score)
    expect(fits).toEqual([80, 81])
    expect(run.steps.some((s) => s.note === '다시 매길 공고 2건')).toBe(true)
  })
})
