import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { keysPath, readKey, writeKey, hasKey } from '../src/server/model/keys.ts'

let dir: string
let savedEnv: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jv-model-keys-'))
  // writeKey 가 만드는 하위 폴더와 같은 권한(0700)으로 미리 만든다: 일부 시험은 폴더를 직접 쓰고 확인한다
  mkdirSync(join(dir, 'nested'), { recursive: true, mode: 0o700 })
  savedEnv = process.env.JOBVAULT_KEYS_FILE
  process.env.JOBVAULT_KEYS_FILE = join(dir, 'nested', 'keys.json')
})

afterEach(() => {
  if (savedEnv === undefined) delete process.env.JOBVAULT_KEYS_FILE
  else process.env.JOBVAULT_KEYS_FILE = savedEnv
})

describe('keysPath', () => {
  it('JOBVAULT_KEYS_FILE 이 있으면 그 경로', () => {
    expect(keysPath()).toBe(join(dir, 'nested', 'keys.json'))
  })

  it('JOBVAULT_KEYS_FILE 이 없으면 ~/.config/jobvault/keys.json', () => {
    delete process.env.JOBVAULT_KEYS_FILE
    expect(keysPath()).toBe(join(process.env.HOME ?? '', '.config', 'jobvault', 'keys.json'))
  })
})

describe('writeKey / readKey / hasKey', () => {
  it('키를 쓰고 읽는다. 폴더는 0700, 파일은 0600', () => {
    writeKey('openai-compatible', 'sk-local-1')
    writeKey('anthropic', 'sk-ant-1')
    expect(readKey('openai-compatible')).toBe('sk-local-1')
    expect(readKey('anthropic')).toBe('sk-ant-1')
    expect(readKey('openai')).toBeNull()
    expect(hasKey('openai-compatible')).toBe(true)
    expect(hasKey('openai')).toBe(false)
    const path = keysPath()
    expect(statSync(join(dir, 'nested')).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    // 미리 느슨하게(0755) 만들어 두어도 파일 권한은 0600 이다
    chmodSync(join(dir, 'nested'), 0o755)
    writeKey('openai', 'sk-openai-1')
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('파일 모양은 공급자별 { provider: key }', () => {
    writeKey('openai-compatible', 'sk-local-1')
    writeKey('openai', 'sk-openai-1')
    expect(JSON.parse(readFileSync(keysPath(), 'utf8'))).toEqual({ 'openai-compatible': 'sk-local-1', openai: 'sk-openai-1' })
  })

  it('null 을 주면 그 키만 지우고 나머지는 남는다', () => {
    writeKey('openai-compatible', 'sk-local-1')
    writeKey('anthropic', 'sk-ant-1')
    writeKey('openai-compatible', null)
    expect(readKey('openai-compatible')).toBeNull()
    expect(hasKey('openai-compatible')).toBe(false)
    expect(readKey('anthropic')).toBe('sk-ant-1')
  })

  it('모든 키를 지우면 키 파일이 남지 않는다', () => {
    writeKey('openai-compatible', 'sk-local-1')
    writeKey('openai-compatible', null)
    expect(existsSync(keysPath())).toBe(false)
  })
})

describe('읽지 못하는 키 파일은 키가 없는 것으로 본다', () => {
  it('JSON 이 깨졌으면', () => {
    writeFileSync(keysPath(), '{ not json')
    expect(readKey('openai-compatible')).toBeNull()
    expect(hasKey('openai')).toBe(false)
  })

  it('객체가 아니거나 배열이면', () => {
    writeFileSync(keysPath(), '"sk-leak"')
    expect(readKey('openai')).toBeNull()
    writeFileSync(keysPath(), '["sk-leak"]')
    expect(readKey('openai')).toBeNull()
  })

  it('규격에 없는 공급자나 값이 아닌 것은 읽지 않는다', () => {
    writeFileSync(keysPath(), JSON.stringify({ gemini: 'sk-x', openai: 42 }))
    expect(readKey('openai')).toBeNull()
    expect(readKey('anthropic')).toBeNull()
  })

  it('키를 다시 쓰면 알 수 없는 항목은 버린다', () => {
    writeFileSync(keysPath(), JSON.stringify({ gemini: 'sk-x', openai: 'ok' }))
    writeKey('anthropic', 'sk-ant-1')
    expect(JSON.parse(readFileSync(keysPath(), 'utf8'))).toEqual({ openai: 'ok', anthropic: 'sk-ant-1' })
  })
})