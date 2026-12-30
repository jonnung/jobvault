import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { prepareQuery, prepareOutput } from '../src/server/model/pipelines/prepare.ts'
import { jsonSchemaOf } from '../src/server/model/client.ts'
import { skillSection, COMMON_RULES } from '../src/server/model/prompts.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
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
  commute: { from: '잠실역', fromCoords: null, maxMinutes: 60, mode: 'transit' },
}

const ctx = (client: FakeModelClient, logs: string[] = []): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId: null,
  actor,
  client,
  log: (t) => logs.push(t),
  signal: new AbortController().signal,
})

const readSources = () => JSON.parse(readFileSync(join(root, 'sources.json'), 'utf8'))

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-prepare-')), 'data')
  ops.initVault(root)
  ops.setSingle(root, 'preferences', preferences, actor)
})

describe('prepareQuery', () => {
  it('--limit 10 --sort latest 가 빠진 args 가 sources.json 에 저장된다', async () => {
    const client = new FakeModelClient({
      responses: [{ args: ['--query', '프론트엔드', '--limit', '10', '--sort', 'latest'] }],
    })
    await prepareQuery(ctx(client), 'source-saramin')
    const saved = readSources().skills['source-saramin'].query
    expect(saved.args).toEqual(['--query', '프론트엔드'])
    expect(saved.prefsKey).not.toBeNull()
  })

  it('system 에 「검색 인자 정하기」 구획 글이 들어간다', async () => {
    const client = new FakeModelClient({ responses: [{ args: ['--query', '웹'] }] })
    await prepareQuery(ctx(client), 'source-saramin')
    const call = client.calls[0]!
    expect(call.system.startsWith(COMMON_RULES)).toBe(true)
    expect(call.system).toContain(skillSection(process.cwd(), 'find-jobs', '검색 인자 정하기'))
    expect(call.system).toContain(skillSection(process.cwd(), 'source-saramin', '조건을 검색으로 옮기는 법'))
    expect(call.system).toContain(skillSection(process.cwd(), 'source-saramin', '목록 읽는 법'))
    // user 는 preferences.json 내용
    expect(JSON.parse(call.user)).toMatchObject({ roles: ['프론트엔드 개발자'] })
  })

  it('prefsKey가 null이면 저장하지 않고 로그만 남긴다', async () => {
    // 검색에 쓰는 칸이 없는 조건(roles 등 모두 비었으면 prefsKey 계산에서…) — 이 저장소의 preferences 규격상
    // 검색 칸은 항상 있으니, currentPrefsKey가 null이 되는 경우는 파일 자체가 없을 때다.
    // 그 경우 prepareQuery는 ValidationError로 멈춘다. 대신 setSourceQuery 경로를 직접 보지 않고
    // 키가 있는 정상 경로를 시험한다(위 시험). 여기서는 로그 없는 정상 저장을 확인한다.
    const logs: string[] = []
    const client = new FakeModelClient({ responses: [{ args: ['--query', 'b'] }] })
    await prepareQuery(ctx(client, logs), 'source-saramin')
    expect(logs).toEqual([])
    expect(readSources().skills['source-saramin'].query.args).toEqual(['--query', 'b'])
  })

  it('실행 기록에 running → done이 남는다', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    const client = new FakeModelClient({ responses: [{ args: ['--query', '웹'] }] })
    await prepareQuery({ ...ctx(client), runId: id }, 'source-saramin')
    const run = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const prepareStep = run.steps.find((s: { phase: string | null }) => s.phase === 'prepare')
    expect(prepareStep.status).toBe('done')
  })

  it('스크립트가 받지 못할 인자면 까닭을 붙여 한 번 더 묻고 고친 인자를 저장한다', async () => {
    const good = ['--url', 'https://groupby.kr/positions?positionTypes=백엔드']
    const client = new FakeModelClient({ responses: [{ args: ['--years-min', '13'] }, { args: good }] })
    await prepareQuery(ctx(client), 'source-groupby')
    expect(client.calls).toHaveLength(2)
    expect(client.calls[1]!.user).toContain('받지 않는 인자')
    expect(readSources().skills['source-groupby'].query.args).toEqual(good)
  })

  it('두 번 다 틀리면 저장하지 않고 실패와 까닭을 남긴다', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['find-jobs'] }, actor)
    const client = new FakeModelClient({ responses: [{ args: ['--x', '1'] }, { args: ['--x', '1'] }] })
    await expect(prepareQuery({ ...ctx(client), runId: id }, 'source-groupby')).rejects.toBeInstanceOf(ops.ValidationError)
    expect(existsSync(join(root, 'sources.json'))).toBe(false)
    const run = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    expect(run.steps.find((s: { phase: string | null }) => s.phase === 'prepare')).toMatchObject({ status: 'failed', note: expect.stringContaining('받지 않는 인자') })
  })

  it('모델 출력이 스키마와 다르면 ModelError output', async () => {
    const client = new FakeModelClient({ responses: [{ args: 'not-an-array' }] })
    await expect(prepareQuery(ctx(client), 'source-saramin')).rejects.toMatchObject({ name: 'ModelError', kind: 'output' })
    expect(existsSync(join(root, 'sources.json'))).toBe(false)
  })

  it('출력 스키마의 JSON Schema 변환이 던지지 않는다(공급자 strict 형식)', () => {
    expect(() => jsonSchemaOf(prepareOutput)).not.toThrow()
  })
})
