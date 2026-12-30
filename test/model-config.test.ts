import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveModelConfig, readModelSettings } from '../src/server/model/config.ts'
import type { z } from 'zod'
import { modelSettings } from '../src/shared/schema/misc.ts'

type ModelSettings = z.infer<typeof modelSettings>

const base: ModelSettings = {
  provider: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:4321',
  model: 'qwen3-coder',
  maxConcurrent: null,
  maxInflightTokens: null,
  requestsPerMinute: null,
  timeoutSec: null,
}

const meta = { schemaVersion: 1, createdAt: '2026-12-01T10:00:00+09:00', updatedAt: '2026-12-01T10:00:00+09:00', updatedBy: 'user' }

let root: string

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-config-')), 'data')
  mkdirSync(root, { recursive: true })
})

describe('resolveModelConfig: 공급자별 기본값', () => {
  it('openai-compatible 은 로컬 기본(동시 2, 토큰 48000, timeout 300초)', () => {
    const cfg = resolveModelConfig(base)
    expect(cfg).toEqual({
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:4321',
      model: 'qwen3-coder',
      maxConcurrent: 2,
      maxInflightTokens: 48000,
      requestsPerMinute: null,
      timeoutMs: 300_000,
    })
  })

  it('openai 는 API 기본(동시 4, 토큰 400000)과 기본 주소', () => {
    const cfg = resolveModelConfig({ ...base, provider: 'openai', baseUrl: null, model: 'gpt-5.2' })
    expect(cfg?.baseUrl).toBe('https://api.openai.com/v1')
    expect(cfg?.maxConcurrent).toBe(4)
    expect(cfg?.maxInflightTokens).toBe(400000)
  })

  it('anthropic 은 API 기본(동시 4, 토큰 400000)과 기본 주소', () => {
    const cfg = resolveModelConfig({ ...base, provider: 'anthropic', baseUrl: null, model: 'claude-opus-5-5' })
    expect(cfg?.baseUrl).toBe('https://api.anthropic.com')
    expect(cfg?.maxConcurrent).toBe(4)
    expect(cfg?.maxInflightTokens).toBe(400000)
  })

  it('timeoutSec 를 주면 밀리초로 바꾼다', () => {
    expect(resolveModelConfig({ ...base, timeoutSec: 60 })?.timeoutMs).toBe(60_000)
  })

  it('requestsPerMinute 는 설정값 그대로', () => {
    expect(resolveModelConfig({ ...base, requestsPerMinute: 30 })?.requestsPerMinute).toBe(30)
  })

  it('openai-compatible 인데 baseUrl 이 null 이면 resolve 결과 null', () => {
    expect(resolveModelConfig({ ...base, baseUrl: null })).toBeNull()
  })

  it('model 이 null 이면 null', () => {
    expect(resolveModelConfig(null)).toBeNull()
  })

  it('baseUrl 끝의 / 는 떼어 둔다', () => {
    expect(resolveModelConfig({ ...base, baseUrl: 'http://127.0.0.1:4321/' })?.baseUrl).toBe('http://127.0.0.1:4321')
    expect(resolveModelConfig({ ...base, provider: 'openai', baseUrl: 'https://proxy.example.com/v1//' })?.baseUrl).toBe('https://proxy.example.com/v1/')
  })
})

describe('readModelSettings: data/settings.json', () => {
  it('settings.json 이 없으면 null', () => {
    expect(readModelSettings(root)).toBeNull()
  })

  it('model 설정을 그대로 돌려준다', () => {
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', model: base }))
    expect(readModelSettings(root)).toEqual(base)
  })

  it('model 필드가 없거나 null 이면 null', () => {
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system' }))
    expect(readModelSettings(root)).toBeNull()
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', model: null }))
    expect(readModelSettings(root)).toBeNull()
  })

  it('model 이 규격과 다르면 null', () => {
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', model: { ...base, provider: 'gemini' } }))
    expect(readModelSettings(root)).toBeNull()
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ ...meta, defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', model: { ...base, model: '' } }))
    expect(readModelSettings(root)).toBeNull()
  })

  it('JSON 이 깨졌으면 null', () => {
    writeFileSync(join(root, 'settings.json'), '{ 깨진 json')
    expect(readModelSettings(root)).toBeNull()
  })

  it('settings.json 안의 다른 필드가 어긋나도 model 만 규격에 맞으면 쓴다', () => {
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ schemaVersion: 99, mapSite: '없음', model: base }))
    expect(readModelSettings(root)).toEqual(base)
  })
})