// 공급자의 모델 목록 받기(docs/model-mode.md §5). POST /api/model/models 가 쓴다.
// 목록도 바깥으로 나가는 요청이라 키는 api.ts 가 키 파일에서 읽어 넘긴다. 키 값은 어떤 오류에도 넣지 않는다.
import Anthropic from '@anthropic-ai/sdk'
import type { Provider } from './config.ts'

const TIMEOUT_MS = 15_000
const KEY_HINT = '키가 없거나 맞지 않습니다. API 키 칸에 키를 저장해 주세요'

// openai 공급자는 대화용이 아닌 모델(embedding, tts 등)을 목록에서 뺀다
const NON_CHAT = ['embedding', 'tts', 'whisper', 'dall-e', 'moderation', 'audio', 'realtime', 'transcribe', 'image']

type Deps = { fetch?: typeof fetch }

// openai-compatible·openai: GET {baseUrl}/models 의 data[].id. anthropic: models.list() 의 id 를 받은 순서 그대로.
export async function listModels(provider: Provider, baseUrl: string, key: string | null, deps: Deps = {}): Promise<string[]> {
  if (provider === 'anthropic') {
    // client.ts 의 Anthropic 만드는 법과 같게: 키가 없으면 Authorization 을 명시적으로 null 로
    const client = new Anthropic({
      apiKey: key ?? undefined,
      baseURL: baseUrl,
      maxRetries: 0,
      timeout: TIMEOUT_MS,
      fetch: deps.fetch,
      defaultHeaders: key === null ? { Authorization: null } : undefined,
    })
    const out: string[] = []
    for await (const m of client.models.list()) out.push(m.id)
    return out
  }
  const trimmed = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
  // deps.fetch 는 요청마다 바인딩한다(글로벌 fetch 를 나중에 잡으면 무시된다)
  const doFetch = deps.fetch ?? fetch
  const res = await doFetch(`${trimmed}/models`, {
    headers: key === null ? {} : { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = await res.json() as { data?: { id?: unknown }[] }
  const ids = Array.isArray(data.data) ? data.data.map((m) => m.id).filter((id): id is string => typeof id === 'string') : []
  if (provider === 'openai') return ids.filter((id) => !NON_CHAT.some((w) => id.includes(w))).sort()
  return ids.sort()
}

// 모델 목록 받기 오류를 사용자에게 보여 줄 글로 바꾼다. 키 문제(401·403)면 알아듣게 안내한다.
export function modelListErrorText(e: unknown): string {
  let status: number | undefined
  if (e instanceof Anthropic.APIError) status = e.status
  else if (e instanceof Error) {
    const m = e.message.match(/^HTTP (\d+)$/)
    if (m) status = Number(m[1])
  }
  if (status === 401 || status === 403) return KEY_HINT
  return e instanceof Error ? e.message : String(e)
}
