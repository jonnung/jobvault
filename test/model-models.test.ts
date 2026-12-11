import { describe, expect, it } from 'vitest'
import { listModels, modelListErrorText } from '../src/server/model/models.ts'

// 요청을 기록하는 가짜 fetch. responses 는 순서대로 돌려준다(Response 또는 Error 던지기).
function fakeFetch(responses: (Response | Error)[]) {
  const calls: { url: string; headers: Headers }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, headers: new Headers(init?.headers ?? {}) })
    const next = responses.shift()
    if (!next) throw new Error('테스트 실패: 예상보다 요청이 많습니다')
    if (next instanceof Error) throw next
    return next
  }
  return { fetch: fetchImpl, calls }
}

function modelsResponse(ids: string[]): Response {
  return new Response(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model', owned_by: 'test' })) }), { status: 200, headers: { 'content-type': 'application/json' } })
}

// Anthropic Models 규격의 가짜 fetch. data[].id 를 받은 순서 그대로 돌려준다.
function anthropicModels(ids: string[]) {
  const captured: { url: string; headers: Headers }[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    captured.push({ url, headers: new Headers(init?.headers ?? {}) })
    const json = {
      data: ids.map((id) => ({ id, type: 'model', display_name: id, created_at: '2026-01-01T00:00:00.000Z' })),
      has_more: false,
      first_id: ids[0] ?? '',
      last_id: ids[ids.length - 1] ?? '',
    }
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch: fetchImpl, captured }
}

describe('openai-compatible', () => {
  it('data[].id 를 이름순으로 정렬해 돌려준다', async () => {
    const { fetch } = fakeFetch([modelsResponse(['zeta', 'alpha', 'mid'])])
    const models = await listModels('openai-compatible', 'http://127.0.0.1:9999/v1', null, { fetch })
    expect(models).toEqual(['alpha', 'mid', 'zeta'])
  })

  it('baseUrl 끝 / 를 빼고 /models 로 요청한다', async () => {
    const { fetch, calls } = fakeFetch([modelsResponse(['a'])])
    await listModels('openai-compatible', 'http://127.0.0.1:9999/v1/', null, { fetch })
    expect(calls[0]!.url).toBe('http://127.0.0.1:9999/v1/models')
  })

  it('키가 있으면 Bearer 머리글을 붙인다', async () => {
    const { fetch, calls } = fakeFetch([modelsResponse(['a'])])
    await listModels('openai-compatible', 'http://127.0.0.1:9999/v1', 'sk-test', { fetch })
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer sk-test')
  })

  it('키가 없으면 authorization 머리글을 붙이지 않는다', async () => {
    const { fetch, calls } = fakeFetch([modelsResponse(['a'])])
    await listModels('openai-compatible', 'http://127.0.0.1:9999/v1', null, { fetch })
    expect(calls[0]!.headers.get('authorization')).toBeNull()
  })

  it('200 이 아니면 HTTP <status> 로 던진다', async () => {
    const { fetch } = fakeFetch([new Response('{"error":{"message":"no"}}', { status: 401 })])
    await expect(listModels('openai-compatible', 'http://127.0.0.1:9999/v1', 'sk-test', { fetch }))
      .rejects.toThrow('HTTP 401')
  })
})

describe('openai', () => {
  it('대화용이 아닌 모델(embedding, tts 등)을 목록에서 뺀다', async () => {
    const { fetch } = fakeFetch([modelsResponse([
      'gpt-4o',
      'gpt-4o-mini',
      'text-embedding-3-large',
      'tts-1',
      'whisper-1',
      'dall-e-3',
      'text-moderation-stable',
      'omni-moderation-latest',
      'gpt-4o-realtime-preview',
      'whisper-large-v3',
      'gpt-image-1',
      'audio-1',
      'transcribe-1',
    ])])
    const models = await listModels('openai', 'https://api.openai.com/v1', 'sk-test', { fetch })
    expect(models).toEqual(['gpt-4o', 'gpt-4o-mini'])
  })
})

describe('anthropic', () => {
  it('models.list() 의 id 를 받은 순서 그대로 돌려준다', async () => {
    const { fetch, captured } = anthropicModels(['claude-z', 'claude-a'])
    const models = await listModels('anthropic', 'https://api.anthropic.com', 'sk-ant-test', { fetch })
    expect(models).toEqual(['claude-z', 'claude-a'])
    expect(captured).toHaveLength(1)
    expect(captured[0]!.url).toContain('/v1/models')
    // SDK 1.19 는 키를 authorization: Bearer 로 보낸다(x-api-key 아님)
    expect(captured[0]!.headers.get('authorization')).toBe('Bearer sk-ant-test')
  })

  it('키가 없으면 authorization 을 보내지 않는다', async () => {
    const { fetch, captured } = anthropicModels(['claude-a'])
    await listModels('anthropic', 'https://api.anthropic.com', null, { fetch })
    expect(captured[0]!.headers.get('authorization')).toBeNull()
  })
})

describe('modelListErrorText', () => {
  it('HTTP 401 이면 키 안내 글', () => {
    expect(modelListErrorText(new Error('HTTP 401'))).toBe('키가 없거나 맞지 않습니다. API 키 칸에 키를 저장해 주세요')
  })

  it('HTTP 403 이면 키 안내 글', () => {
    expect(modelListErrorText(new Error('HTTP 403'))).toBe('키가 없거나 맞지 않습니다. API 키 칸에 키를 저장해 주세요')
  })

  it('HTTP 500 이면 원래 글', () => {
    expect(modelListErrorText(new Error('HTTP 500'))).toBe('HTTP 500')
  })

  it('Anthropic 경로가 401 을 받으면 키 안내 글', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401, headers: { 'content-type': 'application/json' } })
    let thrown: unknown
    try {
      await listModels('anthropic', 'https://api.anthropic.com', 'sk-ant-test', { fetch: fetchImpl })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeDefined()
    expect(modelListErrorText(thrown)).toBe('키가 없거나 맞지 않습니다. API 키 칸에 키를 저장해 주세요')
  })
})
