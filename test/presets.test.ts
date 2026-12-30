import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn, spawnSync } from 'node:child_process'
import * as ops from '../src/core/ops.ts'
import * as s from '../src/shared/schema/index.ts'
import { commandFor, readRunSettings, selection, startAgentRun } from '../src/server/runner.ts'
import { cliCollector, redact } from '../src/server/cliUsage.ts'
import { startScheduler } from '../src/server/scheduler.ts'
import { createApp } from '../src/server/app.ts'
import { Vault } from '../src/server/vault.ts'

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawnSync: vi.fn(), spawn: vi.fn(),
}))

let root: string
const read = (id: string) => s.run.parse(JSON.parse(readFileSync(join(root, 'runs', id + '.json'), 'utf8')))
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jv-presets-'))
  ops.initVault(root)
  vi.stubEnv('CODEX_HOME', root)
  vi.mocked(spawnSync).mockImplementation((bin, args) => ({
    status: 0, stdout: args?.[0] === '--version' ? '1.2.3' : bin === 'codex' ? 'Logged in using ChatGPT' : '{"loggedIn":true,"authMethod":"claude.ai"}',
    stderr: '',
  } as unknown as ReturnType<typeof spawnSync>))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('기존 설정, 최초 연속 저장, 실행별 선택과 시작 시점 모델을 보존한다', () => {
  ops.patchSingle(root, 'settings', { claudeModel: 'opus', theme: 'dark' }, 'user')
  const { codexPreset, ...old } = readRunSettings(root)!
  expect(codexPreset).toBe('fast')
  expect(selection(s.settings.parse(old))).toMatchObject({ agent: 'claude-code', execution: { model: 'opus' } })
  expect(s.settings.parse(old).codexPreset).toBe('fast')
  ops.patchSingle(root, 'settings', { defaultAgent: 'codex' }, 'user')
  const saved = readRunSettings(root)!
  expect(saved).toMatchObject({ claudeModel: 'opus', theme: 'dark' })
  const snapshot = selection(saved)
  expect(selection(saved, 'codex', 'precise').execution?.model).toBe('gpt-6.3-astra')
  expect(selection(readRunSettings(root))).toEqual(snapshot)
  ops.patchSingle(root, 'settings', { codexPreset: 'precise' }, 'user')
  expect(commandFor(snapshot.agent, 'prompt', root, root, 'find-jobs', snapshot.execution).args).toContain('gpt-6.1-terra')
  expect(selection(readRunSettings(root)).execution?.model).toBe('gpt-6.3-astra')
  expect(() => selection(saved, 'model', 'fast')).toThrow()
  expect(s.settings.safeParse({ ...saved, codexPreset: 'other' }).success).toBe(false)
  writeFileSync(join(root, 'settings.json'), '{')
  expect(() => readRunSettings(root)).toThrow('조사 설정')
})

it.each([
  ['codex', 'fast', 'gpt-6.1-terra'], ['codex', 'precise', 'gpt-6.3-astra'],
  ['claude-code', 'fast', 'sonnet'], ['claude-code', 'precise', 'opus'],
] as const)('%s %s 인자', (agent, tier, model) => {
  const { args } = commandFor(agent, '할 일', root, root, 'find-jobs', selection(undefined, agent, tier).execution)
  expect(args[args.indexOf('--model') + 1]).toBe(model)
  if (agent === 'codex') {
    expect(args).toEqual(expect.arrayContaining(['model_reasoning_effort="medium"', 'service_tier="default"', 'features.fast_mode=false', 'features.ultrafast_mode=false', '--json', 'workspace-write', 'sandbox_workspace_write.network_access=true']))
    expect(args.at(-1)).toBe('할 일')
  }
})

it('CLI 최종 합계만 프로세스별로 더하고 미제공 항목은 비운다', () => {
  const e: NonNullable<s.Run['execution']> = { model: 'opus' }
  for (let i = 0; i < 2; i++) {
    const collect = cliCollector(e)
    collect('{"type":"assistant","message":{"model":"opus-version","usage":{"input_tokens":999}}}')
    const result = '{"type":"result","usage":{"input_tokens":4,"cache_read_input_tokens":2,"cache_creation_input_tokens":3},"modelUsage":{"opus-version":{"inputTokens":4}}}'
    collect(result)
    collect(result)
  }
  expect(e).toEqual({ model: 'opus', reportedModels: ['opus-version'], usage: { input: 8, cachedInput: 4, cacheWrite: 6 } })
  expect(redact('{"access_token":"secret","api_key":"secret"} Bearer secret')).not.toContain('secret')
})

it('Codex 캐시 쓰기 미제공과 0을 구분하고 같은 턴은 한 번만 더한다', () => {
  const e: NonNullable<s.Run['execution']> = { model: 'codex' }
  const collect = cliCollector(e)
  collect('{"type":"turn.completed","turn_id":"a","usage":{"input_tokens":5}}')
  expect(e.usage).not.toHaveProperty('cacheWrite')
  collect('{"type":"turn.completed","turn_id":"b","usage":{"cache_write_input_tokens":0}}')
  expect(e.usage?.cacheWrite).toBe(0)
  for (const id of ['c', 'c', 'd']) {
    collect(JSON.stringify({ type: 'turn.completed', turn_id: id, usage: { cache_write_input_tokens: 3 } }))
  }
  expect(e.usage?.cacheWrite).toBe(6)
})

it('수동 API의 일회성 선택과 Hermes 기본 요청을 모의 CLI로 실행한다', async () => {
  ops.patchSingle(root, 'settings', { defaultAgent: 'codex', notify: false }, 'user')
  const app = createApp(new Vault(root), { webDir: root, version: 'test', repoRoot: root })
  const post = (body: object) => app.request('/api/runs', { method: 'POST', headers: { host: '127.0.0.1:4777', 'x-jobvault': '1', 'content-type': 'application/json' }, body: JSON.stringify({ task: 'prep-application', ...body }) })
  expect((await post({ preset: 'unknown' })).status).toBe(400)
  vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
    setImmediate(() => {
      child.stdout.end('{"type":"turn.completed","model":"reported","usage":{"input_tokens":5,"cached_input_tokens":2,"cache_write_input_tokens":1,"output_tokens":3,"reasoning_output_tokens":1}}\n')
      child.stderr.end()
      setImmediate(() => child.emit('close', 0))
    })
    return child as unknown as ReturnType<typeof spawn>
  })
  for (const override of [true, false]) {
    const res = await post(override ? { agent: 'codex', preset: 'precise' } : {})
    const { id, agent } = await res.json()
    expect(agent).toBe('codex')
    await vi.waitFor(() => expect(read(id).status).toBe('done'))
    const model = override ? 'gpt-6.3-astra' : 'gpt-6.1-terra'
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toContain(model)
    expect(read(id).execution).toMatchObject({ model, effort: 'medium', reportedModels: ['reported'], usage: { input: 5, cachedInput: 2, cacheWrite: 1, output: 3, reasoning: 1 } })
  }
})

it('Codex 로그인 실패 시 Claude로 넘기지 않고 예약 실패를 한 번 기록한다', () => {
  ops.patchSingle(root, 'settings', { defaultAgent: 'codex', codexPreset: 'precise', schedule: { enabled: true, time: '00:00' } }, 'user')
  vi.mocked(spawnSync).mockImplementation((bin, args) => ({
    status: 0, stdout: bin === 'codex' && args?.[0] === 'login' ? 'Not logged in to ChatGPT' : '{"loggedIn":true,"authMethod":"claude.ai"}',
  } as unknown as ReturnType<typeof spawnSync>))
  expect(() => startAgentRun({ root, repoRoot: root, task: 'prep-application' })).toThrow('로그인')
  vi.useFakeTimers()
  const stop = startScheduler(root, root)
  vi.advanceTimersByTime(70_000)
  stop()
  const files = readdirSync(join(root, 'runs'))
  expect(files).toHaveLength(1)
  const run = read(files[0]!.replace('.json', ''))
  expect(run).toMatchObject({ agent: 'codex', status: 'failed', execution: { preset: 'precise', model: 'gpt-6.3-astra' } })
  expect(run.errors.join()).toContain('로그인')
  expect(spawn).not.toHaveBeenCalled()
})
