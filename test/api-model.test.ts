import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ops from '../src/core/ops.ts'
import { Vault } from '../src/server/vault.ts'
import { createApp } from '../src/server/app.ts'

import { Hono } from 'hono'

// 키 파일은 반드시 임시 경로로 바꾼다(진짜 ~/.config/jobvault 를 건드리지 않게)
let keysFile: string
const realKeys = process.env.JOBVAULT_KEYS_FILE

function setup(): { root: string; app: Hono } {
  const root = join(mkdtempSync(join(tmpdir(), 'jv-model-')), 'data')
  ops.initVault(root)
  const app = createApp(new Vault(root), { webDir: join(root, 'no-web'), version: 'test', repoRoot: process.cwd() })
  return { root, app }
}

const local = { host: '127.0.0.1:4777' }
const fromScreen = { ...local, 'x-jobvault': '1', 'content-type': 'application/json' }

beforeEach(() => {
  keysFile = join(mkdtempSync(join(tmpdir(), 'jv-keys-')), 'keys.json')
  process.env.JOBVAULT_KEYS_FILE = keysFile
})
afterEach(() => {
  if (realKeys === undefined) delete process.env.JOBVAULT_KEYS_FILE
  else process.env.JOBVAULT_KEYS_FILE = realKeys
})

async function saveModel(app: Hono, model: Record<string, unknown>) {
  // settings.json 이 아직 없으면 PATCH 가 거절하므로 PUT 으로 먼저 만든다(defaultAgent 등은 필수라 전부 준다)
  const put = await app.request('/api/singles/settings', {
    method: 'PUT', headers: fromScreen,
    body: JSON.stringify({ defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', claudeModel: 'sonnet', model }),
  })
  expect(put.status).toBe(200)
  const res = await app.request('/api/singles/settings', { method: 'PATCH', headers: fromScreen, body: JSON.stringify({ model }) })
  expect(res.status).toBe(200)
}

describe('GET /api/model', () => {
  it('설정이 없으면 config null, keySet false, limiter null', async () => {
    const { app } = setup()
    const res = await app.request('/api/model', { headers: local })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ config: null, keySet: false, limiter: null })
  })

  it('settings 에 openai-compatible 모델을 저장하면 GET 의 config 가 그것이다', async () => {
    const { app } = setup()
    await saveModel(app, { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9000/v1/', model: 'qwen3', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null })
    const res = await app.request('/api/model', { headers: local })
    const j = (await res.json()) as { config: Record<string, unknown> | null; keySet: boolean; limiter: { limit: number; max: number } | null }
    expect(j.config).toMatchObject({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9000/v1', model: 'qwen3', maxConcurrent: 2, maxInflightTokens: 48000, timeoutMs: 300_000 })
    expect(j.keySet).toBe(false)
    expect(j.limiter).toMatchObject({ limit: 2, max: 2, active: 0, queued: 0 })
  })
})

describe('PUT /api/model/key', () => {
  it('키를 저장하면 keySet 이 true 가 되고 응답 본문 어디에도 키 값이 없다', async () => {
    const { app } = setup()
    await saveModel(app, { provider: 'openai', baseUrl: null, model: 'gpt-5', maxConcurrent: null, maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null })
    const set = await app.request('/api/model/key', { method: 'PUT', headers: fromScreen, body: JSON.stringify({ provider: 'openai', key: '  sk-fake-abc123  ' }) })
    expect(set.status).toBe(200)
    const setText = await set.text()
    expect(JSON.parse(setText)).toEqual({ ok: true, keySet: true })
    expect(setText).not.toContain('sk-fake-abc123')
    expect(readFileSync(keysFile, 'utf8')).toContain('sk-fake-abc123') // 앞뒤 공백은 자른다
    const after = await app.request('/api/model', { headers: local })
    const modelText = await after.text()
    expect(after.status).toBe(200)
    expect(modelText).toContain('"keySet":true')
    expect(modelText).not.toContain('sk-fake-abc123')
  })

  it('공백만 있는 키는 지운다', async () => {
    const { app } = setup()
    await app.request('/api/model/key', { method: 'PUT', headers: fromScreen, body: JSON.stringify({ provider: 'anthropic', key: 'sk-fake-x' }) })
    const cleared = await app.request('/api/model/key', { method: 'PUT', headers: fromScreen, body: JSON.stringify({ provider: 'anthropic', key: '   ' }) })
    expect(await cleared.json()).toEqual({ ok: true, keySet: false })
  })

  it('key null 로 지우면 keySet 이 false 가 된다', async () => {
    const { app } = setup()
    const set = await app.request('/api/model/key', { method: 'PUT', headers: fromScreen, body: JSON.stringify({ provider: 'openai', key: 'sk-fake-abc123' }) })
    expect(await set.json()).toEqual({ ok: true, keySet: true })
    const res = await app.request('/api/model/key', { method: 'PUT', headers: fromScreen, body: JSON.stringify({ provider: 'openai', key: null }) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, keySet: false })
  })

  it('잘못된 provider 는 400', async () => {
    const { app } = setup()
    const res = await app.request('/api/model/key', { method: 'PUT', headers: fromScreen, body: JSON.stringify({ provider: 'gemini', key: 'sk-fake' }) })
    expect(res.status).toBe(400)
    const j = (await res.json()) as { ok: boolean }
    expect(j.ok).toBe(false)
  })

  it('x-jobvault 머리글 없는 PUT 은 403', async () => {
    const { app } = setup()
    const res = await app.request('/api/model/key', { method: 'PUT', headers: local, body: JSON.stringify({ provider: 'openai', key: 'sk-fake' }) })
    expect(res.status).toBe(403)
  })
})