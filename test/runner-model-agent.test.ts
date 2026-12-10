// 모델 직접 호출 에이전트 항목(docs/model-mode.md §4). detectAgents 는 claude·codex 프로세스를 띄우므로
// 여기서는 modelAgentInfo 를 직접 부른다. 진짜 키는 쓰지 않고 JOBVAULT_KEYS_FILE 을 임시 경로로 바꾼다.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { commandFor, modelAgentInfo, agentEnv } from '../src/server/runner.ts'

let root: string
let keysFile: string
const savedKeysFile = process.env.JOBVAULT_KEYS_FILE

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'jv-model-agent-'))
  keysFile = join(root, 'keys.json')
  process.env.JOBVAULT_KEYS_FILE = keysFile
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (savedKeysFile === undefined) delete process.env.JOBVAULT_KEYS_FILE
  else process.env.JOBVAULT_KEYS_FILE = savedKeysFile
})

function writeModel(model: object | null) {
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ model }, null, 2) + '\n')
}

describe('modelAgentInfo', () => {
  it('settings 에 model 이 없으면 준비 안 됨', () => {
    const info = modelAgentInfo(root)
    expect(info.id).toBe('model')
    expect(info.installed).toBe(false)
    expect(info.ready).toBe(false)
    expect(info.note).toBe('설정 › AI 모델에서 공급자와 모델을 정해 주세요')
  })

  it('openai-compatible 은 키 없이도 준비됨', () => {
    writeModel({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', model: 'qwen3', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null })
    const info = modelAgentInfo(root)
    expect(info.installed).toBe(true)
    expect(info.ready).toBe(true)
    expect(info.version).toBe('qwen3')
    expect(info.plan).toBe('openai-compatible')
    expect(info.note).toContain('qwen3')
  })

  it('anthropic 은 키가 없으면 준비 안 됨', () => {
    writeModel({ provider: 'anthropic', baseUrl: null, model: 'claude-opus-5-5', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null })
    const info = modelAgentInfo(root)
    expect(info.installed).toBe(true)
    expect(info.ready).toBe(false)
    expect(info.note).toBe('키를 저장해 주세요')
  })

  it('anthropic 은 키가 있으면 준비됨', () => {
    mkdirSync(dirname(keysFile), { recursive: true })
    writeFileSync(keysFile, JSON.stringify({ anthropic: 'sk-fake-test-key' }) + '\n')
    writeModel({ provider: 'anthropic', baseUrl: null, model: 'claude-opus-5-5', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null })
    const info = modelAgentInfo(root)
    expect(info.ready).toBe(true)
    expect(info.auth).toBe('api-key')
    expect(info.plan).toBe('anthropic')
  })

  it('openai-compatible 에서 baseUrl 이 없으면 설정을 못 읽은 것과 같다', () => {
    writeModel({ provider: 'openai-compatible', baseUrl: null, model: 'qwen3', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null })
    const info = modelAgentInfo(root)
    expect(info.installed).toBe(false)
    expect(info.ready).toBe(false)
  })
})

describe('agentEnv', () => {
  it('ANTHROPIC_API_KEY 를 지우지 않는다', () => {
    const saved = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-from-env'
    try {
      const env = agentEnv({ JOBVAULT_RUN_ID: 'RUN-1' })
      expect(env.ANTHROPIC_API_KEY).toBe('sk-from-env')
      expect(env.JOBVAULT_RUN_ID).toBe('RUN-1')
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = saved
    }
  })
})

describe('commandFor', () => {
  it('model 은 프로세스를 띄우지 않는다', () => {
    expect(() => commandFor('model', '할 일', '/repo', '/repo/data', 'find-jobs')).toThrow('모델 실행은 프로세스를 띄우지 않습니다')
  })
})