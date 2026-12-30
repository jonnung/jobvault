import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import Anthropic from '@anthropic-ai/sdk'
import { createClient, jsonSchemaOf, ModelError } from '../src/server/model/client.ts'
import type { ModelConfig } from '../src/server/model/config.ts'
import { Limiter } from '../src/server/model/limiter.ts'

// AnthropicMessages: Anthropic Messages API 규격의 가짜 fetch(요청을 캡처한다).
type ContentBlock = { type: string; text?: string; content?: unknown; url?: string; [k: string]: unknown }
type MessageOpts = { content?: ContentBlock[]; stop_reason?: string; usage?: { input_tokens: number; output_tokens: number } }
function anthropicMessages(opts: MessageOpts = {}) {
  const captured: { url: string; body: Record<string, unknown>; headers: Headers }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body ?? {})
    captured.push({ url, body, headers: new Headers(init?.headers ?? {}) })
    const json = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: body.model ?? 'claude-test',
      content: opts.content ?? [{ type: 'text', text: '{"ok":true}' }],
      stop_reason: opts.stop_reason ?? 'end_turn',
      stop_sequence: null,
      usage: opts.usage ?? { input_tokens: 1, output_tokens: 1 },
    }
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch: fetchImpl, captured }
}

// OpenAI 호환 모양 응답.
function openAiResponse(content: string, finishReason: string, usage?: Record<string, number>): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: finishReason }],
    usage: usage ?? { prompt_tokens: 1, completion_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

const cfg = (over: Partial<ModelConfig> = {}): ModelConfig => ({
  provider: 'openai-compatible',
  baseUrl: 'http://127.0.0.1:9999/v1',
  model: 'test-model',
  maxConcurrent: 2,
  maxInflightTokens: 48000,
  requestsPerMinute: null,
  timeoutMs: 30000,
  ...over,
})

const resultSchema = z.strictObject({ ok: z.boolean() })
const baseOptions = { label: '적합도 J-0003', system: '시스템', user: '사용자', maxTokens: 100 }

// 요청을 기록하는 가짜 fetch. responses는 순서대로 돌려준다(Response 또는 Error 던지기).
function fakeFetch(responses: (Response | Error)[]) {
  const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body ?? {})
    calls.push({ url, body, headers: new Headers(init?.headers ?? {}) })
    const next = responses.shift()
    if (!next) throw new Error('테스트 실패: 예상보다 요청이 많습니다')
    if (next instanceof Error) throw next
    return next
  }
  return { fetch: fetchImpl, calls }
}

const instantSleep = async () => {}

function httpError(status: number, headers: Record<string, string> = {}): Error {
  const res = new Response(JSON.stringify({ error: { message: 'err' } }), { status, headers })
  return new Anthropic.APIError(status, { type: 'error', message: 'err' }, `HTTP ${status}`, res.headers)
}

describe('openai-compatible', () => {
  it('성공: 요청 body 와 헤더, 스키마에서 제약 키워드가 지워진다', async () => {
    const { fetch, calls } = fakeFetch([openAiResponse('{"ok":true}', 'stop')])
    const client = createClient(cfg(), 'sk-test', { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://127.0.0.1:9999/v1/chat/completions')
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer sk-test')
    const body = calls[0]!.body
    expect(body.model).toBe('test-model')
    expect(body.messages).toEqual([
      { role: 'system', content: '시스템' },
      { role: 'user', content: '사용자' },
    ])
    expect(body.max_tokens).toBe(100)
    expect(body.max_completion_tokens).toBeUndefined()
    const rf = body.response_format as { type: string; json_schema: { name: string; strict: boolean; schema: Record<string, unknown> } }
    expect(rf.type).toBe('json_schema')
    expect(rf.json_schema.name).toBe('result')
    expect(rf.json_schema.strict).toBe(true)
    // 스키마에 제약 키워드가 남아 있으면 안 된다(중첩된 안에서도)
    expect(JSON.stringify(rf.json_schema.schema)).not.toMatch(/minimum|maximum|minLength|maxLength|pattern|"format"/)
  })

  it('openai 공급자는 max_completion_tokens 를 쓴다', async () => {
    const { fetch, calls } = fakeFetch([openAiResponse('{"ok":true}', 'stop')])
    const client = createClient(cfg({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }), 'sk-test', { fetch, sleep: instantSleep })
    await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(calls[0]!.body.max_completion_tokens).toBe(100)
    expect(calls[0]!.body.max_tokens).toBeUndefined()
  })

  it('```json 울타리를 벗긴다', async () => {
    const { fetch } = fakeFetch([openAiResponse('```json\n{"ok":true}\n```', 'stop')])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
  })

  it('finish_reason length 는 kind output', async () => {
    const { fetch } = fakeFetch([openAiResponse('{"ok":tr', 'length')])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'output' })
  })

  it('400 은 재시도 없이 kind http', async () => {
    const { fetch, calls } = fakeFetch([httpError(400)])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'http' })
    expect(calls).toHaveLength(1)
  })

  it('429 후 성공: 재시도하고 Retry-After 를 쓰며 congested 로 보고한다', async () => {
    const slept: number[] = []
    const limiter = new Limiter({ maxConcurrent: 2, maxInflightTokens: 48000, requestsPerMinute: null, pollMs: 1 })
    const reportSpy = { calls: [] as { ok: boolean; congested: boolean }[] }
    const originalReport = limiter.report.bind(limiter)
    limiter.report = (r) => { reportSpy.calls.push(r); originalReport(r) }
    const { fetch, calls } = fakeFetch([
      httpError(429, { 'retry-after': '2' }),
      openAiResponse('{"ok":true}', 'stop'),
    ])
    const client = createClient(cfg(), null, { fetch, limiter, sleep: async (ms) => { slept.push(ms) } })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
    expect(slept).toEqual([2000])
    expect(reportSpy.calls).toContainEqual({ ok: false, congested: true })
    expect(reportSpy.calls).toContainEqual({ ok: true, congested: false })
  })

  it('time_to_first_token 이 기준을 넘으면 congested 로 보고한다', async () => {
    const limiter = new Limiter({ maxConcurrent: 2, maxInflightTokens: 48000, requestsPerMinute: null, pollMs: 1 })
    const reportSpy = { calls: [] as { ok: boolean; congested: boolean }[] }
    const originalReport = limiter.report.bind(limiter)
    limiter.report = (r) => { reportSpy.calls.push(r); originalReport(r) }
    // 기준: 2*(2+3000/1500)=8초. 10초면 넘는다
    const { fetch } = fakeFetch([openAiResponse('{"ok":true}', 'stop', { prompt_tokens: 3000, completion_tokens: 10, time_to_first_token: 10 })])
    const client = createClient(cfg(), null, { fetch, limiter, sleep: instantSleep })
    await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(reportSpy.calls).toContainEqual({ ok: false, congested: true })
  })

  it('abort 된 signal 은 kind aborted', async () => {
    const { fetch } = fakeFetch([])
    const controller = new AbortController()
    controller.abort()
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result', signal: controller.signal }))
      .rejects.toMatchObject({ kind: 'aborted' })
  })

  it('TypeError(네트워크)는 재시도 후 성공한다', async () => {
    const { fetch, calls } = fakeFetch([new TypeError('fetch failed'), openAiResponse('{"ok":true}', 'stop')])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
  })

  it('TimeoutError 는 kind timeout 이고 congested 로 보고한다', async () => {
    const limiter = new Limiter({ maxConcurrent: 2, maxInflightTokens: 48000, requestsPerMinute: null, pollMs: 1 })
    const reportSpy = { calls: [] as { ok: boolean; congested: boolean }[] }
    const originalReport = limiter.report.bind(limiter)
    limiter.report = (r) => { reportSpy.calls.push(r); originalReport(r) }
    const timeoutError = new DOMException('timed out', 'TimeoutError')
    const { fetch, calls } = fakeFetch([timeoutError, timeoutError, timeoutError, timeoutError])
    const client = createClient(cfg(), null, { fetch, limiter, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'timeout' })
    expect(calls).toHaveLength(4)  // 첫 시도 + 재시도 3번
    expect(reportSpy.calls).toContainEqual({ ok: false, congested: true })
  })

  it('시간 초과 후 다음 시도가 성공하면 결과를 돌려준다(fetch 2번 불림)', async () => {
    const timeoutError = new DOMException('timed out', 'TimeoutError')
    const { fetch, calls } = fakeFetch([timeoutError, openAiResponse('{"ok":true}', 'stop')])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
  })

  it('AbortError(DOMException)는 재시도 없이 kind aborted', async () => {
    const abortError = new DOMException('aborted', 'AbortError')
    const { fetch, calls } = fakeFetch([abortError])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'aborted' })
    expect(calls).toHaveLength(1)
  })

  it('재시도 대기는 limiter 자리를 잡지 않는다', async () => {
    const limiter = new Limiter({ maxConcurrent: 2, maxInflightTokens: 48000, requestsPerMinute: null, pollMs: 1 })
    const activeDuringSleep: number[] = []
    const { fetch } = fakeFetch([
      httpError(429, { 'retry-after': '2' }),
      openAiResponse('{"ok":true}', 'stop'),
    ])
    const client = createClient(cfg(), null, {
      fetch,
      limiter,
      sleep: async () => { activeDuringSleep.push(limiter.state.active) },
    })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(activeDuringSleep).toEqual([0])
  })

  it('다시 묻기도 429 면 재시도한다', async () => {
    const { fetch, calls } = fakeFetch([
      openAiResponse('{"ok":"no"}', 'stop'),
      httpError(429),
      openAiResponse('{"ok":true}', 'stop'),
    ])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(3)
  })
})

describe('검증 실패 후 다시 묻기', () => {
  it('첫 출력이 검증 실패면 한 번 다시 묻고 성공한다', async () => {
    const { fetch, calls } = fakeFetch([
      openAiResponse('{"ok":"not-a-boolean"}', 'stop'),
      openAiResponse('{"ok":true}', 'stop'),
    ])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(calls).toHaveLength(2)
    // 두 번째 요청에는 이전 출력과 「검증 오류」가 들어간다
    const secondUser = (calls[1]!.body.messages as { role: string; content: string }[])[1]!.content
    expect(secondUser).toContain('이전 출력:')
    expect(secondUser).toContain('{"ok":"not-a-boolean"}')
    expect(secondUser).toContain('검증 오류:')
  })

  it('두 번 다 실패면 kind output', async () => {
    const { fetch, calls } = fakeFetch([
      openAiResponse('{"ok":"no"}', 'stop'),
      openAiResponse('{"ok":"no"}', 'stop'),
    ])
    const client = createClient(cfg(), null, { fetch, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'output' })
    expect(calls).toHaveLength(2)
  })
})

describe('anthropic', () => {
  const anthropicCfg = () => cfg({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' })

  it('성공: output_config.format.type 이 json_schema 이다', async () => {
    const { fetch, captured } = anthropicMessages()
    const client = createClient(anthropicCfg(), 'sk-ant-test', { fetch, sleep: instantSleep })
    const result = await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(result).toEqual({ ok: true })
    expect(captured).toHaveLength(1)
    expect(captured[0]!.body.output_config).toMatchObject({ format: { type: 'json_schema' } })
    expect(captured[0]!.body.messages).toEqual([{ role: 'user', content: '사용자' }])
    expect(captured[0]!.body.system).toBe('시스템')
    expect(captured[0]!.body.max_tokens).toBe(100)
  })

  it('refusal 은 kind refusal', async () => {
    const { fetch } = anthropicMessages({ stop_reason: 'refusal', content: [] })
    const client = createClient(anthropicCfg(), 'sk-ant-test', { fetch, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'refusal' })
  })

  it('webResearch 는 anthropic 에서만 함수다', () => {
    const noop: typeof fetch = async () => new Response('{}')
    expect(createClient(anthropicCfg(), null, { fetch: noop }).webResearch).toBeTypeOf('function')
    expect(createClient(cfg(), null, { fetch: noop }).webResearch).toBeNull()
    expect(createClient(cfg({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' }), null, { fetch: noop }).webResearch).toBeNull()
  })

  it('webResearch: pause_turn 이면 assistant 블록을 붙여 다시 보낸다', async () => {
    const { fetch, captured } = anthropicMessages({
      stop_reason: 'end_turn',
      content: [
        { type: 'web_search_tool_result', content: [{ url: 'https://a.example/1' }, { url: 'https://b.example/2' }] },
        { type: 'text', text: '조사 결과' },
      ],
    })
    const client = createClient(anthropicCfg(), null, { fetch, sleep: instantSleep })
    const research = client.webResearch!
    const result = await research({ system: '시스템', user: '조사해 줘', maxTokens: 200 })
    expect(result.text).toBe('조사 결과')
    expect(result.urls).toEqual(['https://a.example/1', 'https://b.example/2'])
    expect(captured[0]!.body.tools).toEqual([
      { type: 'web_search_20260318', name: 'web_search', max_uses: 5 },
      { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 5 },
    ])
  })

  it('사용자 cancel 은 kind aborted', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Anthropic.APIUserAbortError()
    }
    const client = createClient(anthropicCfg(), 'sk-ant-test', { fetch: fetchImpl, sleep: instantSleep })
    await expect(client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' }))
      .rejects.toMatchObject({ kind: 'aborted' })
  })

  it('키가 없으면 authorization 헤더를 보내지 않는다', async () => {
    const { fetch, captured } = anthropicMessages()
    const client = createClient(anthropicCfg(), null, { fetch, sleep: instantSleep })
    await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(captured[0]!.headers.get('authorization')).toBeNull()
  })
})

describe('jsonSchemaOf', () => {
  it('$schema 와 제약 키워드를 모든 깊이에서 지운다', () => {
    const schema = z.strictObject({
      age: z.int().min(0).max(100),
      tags: z.array(z.string().min(1)).max(5),
      nested: z.strictObject({ name: z.string().regex(/^a/) }),
    })
    const json = jsonSchemaOf(schema)
    expect(json).not.toHaveProperty('$schema')
    const text = JSON.stringify(json)
    expect(text).not.toMatch(/minimum|maximum|minLength|maxLength|pattern|"format"/)
    expect(json).toMatchObject({ type: 'object' })
  })
})

describe('로그', () => {
  it('키 값이 로그에 나오지 않는다', async () => {
    const lines: string[] = []
    const { fetch } = fakeFetch([openAiResponse('{"ok":true}', 'stop')])
    const client = createClient(cfg(), 'sk-secret-key', { fetch, sleep: instantSleep, log: (t) => lines.push(t) })
    await client.callJson({ ...baseOptions, schema: resultSchema, schemaName: 'result' })
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(line).not.toContain('sk-secret-key')
      expect(line).toMatch(/^모델 호출: /)
    }
  })
})