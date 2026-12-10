// 모델 클라이언트(docs/model-mode.md §3.4). 서버 프로세스에서만 모델을 부른다.
import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import type { ModelConfig } from './config.ts'
import { AbortError, Limiter, limiterFor } from './limiter.ts'

export type CallOptions<T> = {
  label: string                 // 로그용 짧은 이름(예: "적합도 J-0003")
  system: string; user: string
  schema: z.ZodType<T>; schemaName: string   // schemaName: [a-z_]+
  maxTokens: number
  signal?: AbortSignal
}

export type WebResearchOptions = { system: string; user: string; maxTokens: number; signal?: AbortSignal }

export interface ModelClient {
  readonly config: ModelConfig
  callJson<T>(o: CallOptions<T>): Promise<T>
  webResearch: ((o: WebResearchOptions) => Promise<{ text: string; urls: string[] }>) | null  // anthropic만
}

export class ModelError extends Error {
  readonly kind: 'config' | 'auth' | 'refusal' | 'output' | 'http' | 'network' | 'timeout' | 'aborted'
  constructor(kind: ModelError['kind'], message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ModelError'
    this.kind = kind
  }
}

// 공급자 지원이 다른 출력 제약 키워드. 모든 깊이에서 지운다(검증은 zod 로 다시 한다).
const CONSTRAINT_KEYS = [
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'pattern', 'format', 'minItems', 'maxItems',
] as const

function stripConstraints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripConstraints)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if ((CONSTRAINT_KEYS as readonly string[]).includes(k)) continue
      out[k] = stripConstraints(v)
    }
    return out
  }
  return value
}

// z.toJSONSchema 결과에서 $schema 와 제약 키워드를 뺀 JSON Schema.
export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>
  const { $schema: _drop, ...rest } = raw
  return stripConstraints(rest) as Record<string, unknown>
}

// ```json 울타리를 벗긴다. 울타리가 없으면 원문(양끝 공백만 자른다).
function unwrapFence(text: string): string {
  const m = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/)
  return m ? m[1]!.trim() : text.trim()
}

// zod 오류를 「경로: 메시지」로 요약한다.
function formatIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || '(루트)'}: ${i.message}`).join('; ')
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AbortError()
}

type Deps = {
  fetch?: typeof fetch
  limiter?: Limiter
  log?: (text: string) => void
  sleep?: (ms: number) => Promise<void>  // 시험용(기본: setTimeout)
}

// Anthropic SDK 오류 분류는 instanceof 문법으로만 한다(문구 비교 금지, §3.4).
function errIsTimeout(e: unknown): boolean {
  return e instanceof Anthropic.APIConnectionTimeoutError
}
function errIsNetwork(e: unknown): boolean {
  return e instanceof Anthropic.APIConnectionError
}

// fetch 는 네트워크 오류에 TypeError, 시간 초과에 name 'TimeoutError' DOMException,
// 사용자 취소에 name 'AbortError' DOMException 을 던진다(SDK 밖의 경로는 전부 여기로 온다).
function isDomNamed(e: unknown, name: string): boolean {
  return e instanceof DOMException && e.name === name
}

// 응답 헤더에서 retry-after(초)를 꺼낸다. Headers 또는 평문 객체 둘 다 본다.
function retryAfterOf(headers: unknown): number | null {
  if (!headers || typeof headers !== 'object') return null
  const h = headers as { get?: (name: string) => string | null }
  const v = typeof h.get === 'function' ? h.get('retry-after') : (headers as Record<string, unknown>)['retry-after']
  if (typeof v !== 'string') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

// time_to_first_token(초)이 이 기준을 넘으면 혼잡(omlx 등, §3.4).
function ttftCongested(ttftSec: number, promptTokens: number | undefined): boolean {
  if (promptTokens === undefined) return false
  return ttftSec > 2 * (2 + promptTokens / 1500)
}

// web_search_tool_result 블록의 content 배열(배열일 때만) 안 url 들.
function searchUrls(block: unknown): string[] {
  if (typeof block !== 'object' || block === null || !('type' in block) || block.type !== 'web_search_tool_result') return []
  if (!('content' in block) || !Array.isArray(block.content)) return []
  return block.content
    .map((x) => (typeof x === 'object' && x !== null && 'url' in x ? x.url : undefined))
    .filter((u): u is string => typeof u === 'string')
}

// OpenAI 호환 응답은 외부 JSON 이라 경계에서 형태를 확인한다.
const usageShape = z.object({
  prompt_tokens: z.number().optional(),
  completion_tokens: z.number().optional(),
  time_to_first_token: z.number().optional(),
})

const MAX_RETRIES = 3
const RETRY_BASE_MS = 1000
const JITTER_MS = 500
const MAX_RESEARCH_TURNS = 5

class Client {
  readonly config: ModelConfig
  readonly webResearch: ModelClient['webResearch']
  private readonly key: string | null
  private readonly deps: Deps
  private readonly limiter: Limiter
  private readonly log: (text: string) => void
  private readonly sleep: (ms: number) => Promise<void>
  private readonly anthropic: Anthropic | null

  constructor(cfg: ModelConfig, key: string | null, deps: Deps) {
    this.config = cfg
    this.key = key
    this.deps = deps
    this.limiter = deps.limiter ?? limiterFor(cfg)
    this.log = deps.log ?? (() => {})
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    // §3.4: key ?? undefined. SDK 는 ANTHROPIC_API_KEY 등 환경 변수를 쓸 수 있다.
    // 키가 환경에도 없으면 SDK 가 CredentialsError 로 거부한다. 키가 없으면 Authorization
    // 헤더를 명시적으로 빼되(null) 환경 변수를 지우지는 않는다(null 이 환경 변수를 막지 않음).
    this.anthropic = cfg.provider === 'anthropic'
      ? new Anthropic({ apiKey: key ?? undefined, baseURL: cfg.baseUrl, maxRetries: 0, timeout: cfg.timeoutMs, fetch: deps.fetch, defaultHeaders: key === null ? { Authorization: null } : undefined })
      : null
    this.webResearch = this.anthropic ? (o) => this.research(o) : null
  }

  // weight = ceil((system+user 글자)/2) + maxTokens (§3.4).
  private weightOf(system: string, user: string, maxTokens: number): number {
    return Math.ceil((system.length + user.length) / 2) + maxTokens
  }

  // 요청 시도 하나(요청 한 번)를 조절기 run 안에서 보낸다. report 는 이 시도가 끝날 때 한다.
  // 재시도 대기는 run 밖에서 일어나 자리를 잡은 채 기다리지 않는다(리뷰 3).
  // ttft 지연처럼 「성공이지만 혼잡」인 경우 congested 플래그를 함께 돌려준다.
  private async attempt<T extends { ttft?: boolean }>(weight: number, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    return this.limiter.run(weight, async () => {
      let congested = false
      try {
        const r = await fn()
        congested = r.ttft === true
        return r
      } catch (e) {
        if (this.isCongestible(e)) congested = true
        throw e
      } finally {
        this.limiter.report({ ok: !congested, congested })
      }
    }, signal)
  }

  // 조절기 밖의 abort(줄 선 취소 등)는 kind 'aborted' ModelError 로 바꾼다.
  private rethrowAsModelError(e: unknown): never {
    if (e instanceof AbortError) throw new ModelError('aborted', '취소됨', { cause: e })
    throw e
  }

  // 사용자 취소 판정(SDK 포함). 진행 중인 요청의 abort 도 여기에 걸린다.
  // SDK는 APIUserAbortError를 APIConnectionError로 감싸서 던진다. cause도 확인한다.
  private isUserAbort(e: unknown, signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true || 
      e instanceof Anthropic.APIUserAbortError || 
      isDomNamed(e, 'AbortError') ||
      (e instanceof Anthropic.APIConnectionError && e.cause instanceof Anthropic.APIUserAbortError)
  }

  // fetch 경로 시간 초과: TimeoutError DOMException 이거나 timeoutSignal 이 abort 됐으면 true.
  private isFetchTimeout(e: unknown, timeoutSignal: AbortSignal): boolean {
    return isDomNamed(e, 'TimeoutError') || timeoutSignal.aborted
  }

  // 재시도 대상: 429, 500~599, 네트워크, 타임아웃. 그 밖(400, 401, 403, 404, …)은 즉시.
  private isRetryable(e: unknown): boolean {
    if (errIsTimeout(e) || errIsNetwork(e)) return true
    if (isDomNamed(e, 'TimeoutError') || e instanceof TypeError) return true
    if (e instanceof ModelError) {
      // timeout만 재시도. output, refusal, aborted는 재시도하지 않음.
      return e.kind === 'timeout'
    }
    if (e instanceof Anthropic.APIError) {
      const s = e.status
      return s === 429 || (typeof s === 'number' && s >= 500 && s <= 599)
    }
    return false
  }

  private classify(e: unknown): ModelError | null {
    if (e instanceof ModelError || e instanceof AbortError) return null
    // 사용자 취소는 네트워크/타임아웃보다 먼저 확인한다. SDK는 APIUserAbortError를 APIConnectionError로 감쌀 수 있다.
    if (e instanceof Anthropic.APIUserAbortError || 
        isDomNamed(e, 'AbortError') ||
        (e instanceof Anthropic.APIConnectionError && e.cause instanceof Anthropic.APIUserAbortError)) {
      return new ModelError('aborted', '취소됨', { cause: e })
    }
    if (e instanceof Anthropic.AuthenticationError) return new ModelError('auth', '인증 실패(401)', { cause: e })
    // SDK 는 429 를 RateLimitError 로, 5xx 를 InternalServerError 로 던지지만
    // 우리가 직접 만드는 APIError(OpenAI 경로)는 기본 클래스다. status 로 본다.
    if (e instanceof Anthropic.RateLimitError || (e instanceof Anthropic.APIError && e.status === 429)) {
      return new ModelError('http', '호출 한도 초과(429)', { cause: e })
    }
    if (e instanceof Anthropic.InternalServerError || (e instanceof Anthropic.APIError && typeof e.status === 'number' && e.status >= 500)) {
      return new ModelError('http', `서버 오류(${e instanceof Anthropic.APIError ? e.status : 500})`, { cause: e })
    }
    // 타임아웃은 네트워크보다 먼저 확인한다. APIConnectionTimeoutError는 APIConnectionError의 하위 클래스다.
    if (errIsTimeout(e) || isDomNamed(e, 'TimeoutError')) return new ModelError('timeout', '요청 시간 초과', { cause: e })
    if (errIsNetwork(e) || e instanceof TypeError) return new ModelError('network', '네트워크 오류', { cause: e })
    if (e instanceof Anthropic.APIError) return new ModelError('http', `요청 실패(${e.status ?? '?'})`, { cause: e })
    return new ModelError('http', '요청 실패', { cause: e })
  }

  // n 번째(0부터) 재시도의 대기 ms. Retry-After(초)가 있으면 그 값, 없으면 1000*2^n + 0~500 무작위.
  private waitMs(n: number, retryAfterSec: number | null): number {
    if (retryAfterSec !== null) return retryAfterSec * 1000
    return RETRY_BASE_MS * 2 ** n + Math.random() * JITTER_MS
  }

  private retryAfter(e: unknown): number | null {
    if (e instanceof Anthropic.APIError) return retryAfterOf(e.headers)
    return null
  }

  // 429·503·타임아웃(SDK·fetch 경로 포함)인지.
  private isCongestible(e: unknown): boolean {
    if (e instanceof ModelError) return e.kind === 'timeout'
    if (isDomNamed(e, 'TimeoutError')) return true
    if (e instanceof Anthropic.APIError) return e.status === 429 || e.status === 503
    return errIsTimeout(e)
  }

  // 「모델 호출: <label>(대기 n, 동시 a/limit)」. 키·프롬프트 전문·응답 전문은 남기지 않는다.
  private logLine(label: string): void {
    const s = this.limiter.state
    this.log(`모델 호출: ${label}(대기 ${s.queued}, 동시 ${s.active}/${s.limit})`)
  }

  async callJson<T>(o: CallOptions<T>): Promise<T> {
    const weight = this.weightOf(o.system, o.user, o.maxTokens)
    try {
      return await this.callWithRetry(o, weight)
    } catch (e) {
      this.rethrowAsModelError(e)
    }
  }

  // 시도마다 따로 limiter.run 에 넣고, report 는 시도 끝날 때, sleep 은 run 밖에서 한다.
  // 다시 묻기(검증 실패 후 두 번째 요청)도 별도 시도로 같은 경로를 탄다(리뷰 3·5).
  private async callWithRetry<T>(o: CallOptions<T>, weight: number): Promise<T> {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      throwIfAborted(o.signal)
      this.logLine(o.label)
      let text: string
      try {
        const r = await this.attempt(weight, o.signal, () => this.rawCall(o.system, o.user, o.schemaName, o.schema, o.maxTokens, o.signal))
        text = r.text
      } catch (e) {
        if (this.isUserAbort(e, o.signal)) throw new ModelError('aborted', '취소됨', { cause: e })
        if (this.isRetryable(e) && attempt < MAX_RETRIES) {
          await this.sleep(this.waitMs(attempt, this.retryAfter(e)))
          continue
        }
        throw this.classify(e) ?? e
      }
      // ttft 지연은 attempt 안에서 congested로 보고됐다.
      try {
        return await this.verifyText(text, o, weight)
      } catch (e) {
        // 검증 실패(ModelError 'output')는 재시도하지 않는다. verifyText가 이미 다시 물었다.
        throw e
      }
    }
    throw new ModelError('output', '출력 검증 실패')
  }

  // 공급자별 원시 호출. ModelError('output'|'refusal') 는 바깥에서 재시도하지 않는다.
  private async rawCall(system: string, user: string, schemaName: string, schema: z.ZodType, maxTokens: number, signal: AbortSignal | undefined): Promise<{ text: string; ttft?: boolean }> {
    throwIfAborted(signal)
    if (this.anthropic) return this.rawAnthropic(system, user, schema, maxTokens, signal)
    return this.rawOpenAi(system, user, schemaName, schema, maxTokens, signal)
  }

  private async rawOpenAi(system: string, user: string, schemaName: string, schema: z.ZodType, maxTokens: number, signal: AbortSignal | undefined): Promise<{ text: string; ttft?: boolean }> {
    let ttftSeen = false
    const doFetch = this.deps.fetch ?? fetch
    // 타임아웃은 AbortSignal.any([signal, timeout]) 로 걸린다(§3.4).
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    let res: Response
    try {
      res = await doFetch(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
        },
        body: JSON.stringify({
          model: this.config.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema: jsonSchemaOf(schema) } },
          // 출력 한도 필드: openai 는 max_completion_tokens, 나머지는 max_tokens.
          ...(this.config.provider === 'openai' ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
        }),
        signal: combined,
      })
    } catch (e) {
      // fetch 의 시간 초과는 TimeoutError DOMException 또는 timeoutSignal abort 로 온다.
      if (this.isFetchTimeout(e, timeoutSignal)) throw new ModelError('timeout', '요청 시간 초과', { cause: e })
      throw e
    }
    if (!res.ok) {
      throw new Anthropic.APIError(res.status, {}, `HTTP ${res.status}`, res.headers)
    }
    const data = await res.json() as {
      choices?: { message?: { content?: string | null }; finish_reason?: string | null }[]
      usage?: z.infer<typeof usageShape>
    }
    const choice = data.choices?.[0]
    if (!choice?.message?.content) throw new ModelError('output', '응답에 텍스트가 없습니다')
    if (choice.finish_reason === 'length') throw new ModelError('output', '출력이 잘렸습니다')
    // ttft 지연: 호출은 성공이지만 report 만 congested 로 표시한다(§3.4 혼잡 보고).
    if (data.usage?.time_to_first_token !== undefined && ttftCongested(data.usage.time_to_first_token, data.usage.prompt_tokens)) {
      ttftSeen = true
    }
    return { text: choice.message.content, ttft: ttftSeen }
  }

  private async rawAnthropic(system: string, user: string, schema: z.ZodType, maxTokens: number, signal: AbortSignal | undefined): Promise<{ text: string; ttft?: boolean }> {
    const client = this.anthropic!
    const res = await client.messages.create({
      model: this.config.model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content: user }],
      output_config: { format: { type: 'json_schema', schema: jsonSchemaOf(schema) } },
    }, { signal })
    if (res.stop_reason === 'refusal') throw new ModelError('refusal', '모델이 거부했습니다')
    if (res.stop_reason === 'max_tokens') throw new ModelError('output', '출력이 잘렸습니다')
    return { text: res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('') }
  }

  // 출력 검증: 울타리 벗기기 → JSON.parse → safeParse. 실패하면 「검증 오류」를 붙여 한 번만 다시 묻는다.
  // 다시 묻기는 별도 시도(조절기를 다시 탄다)이고 429·5xx·네트워크 재시도 규칙을 SAME 로 따른다.
  private async verifyText<T>(text: string, o: CallOptions<T>, weight: number): Promise<T> {
    const first = this.check(text, o.schema)
    if (first.ok) return first.value
    throwIfAborted(o.signal)
    const retryUser = `${o.user}\n\n이전 출력:\n${text}\n\n검증 오류: ${first.error}`
    const { text: retryText } = await this.retryAsk(o, retryUser, weight)
    const second = this.check(retryText, o.schema)
    if (!second.ok) throw new ModelError('output', `출력 검증 실패: ${second.error}`)
    return second.value
  }

  // 검증 실패 후의 다시 묻기. HTTP 오류는 같은 재시도 규칙(최대 MAX_RETRIES)을 따른다.
  private async retryAsk<T>(o: CallOptions<T>, retryUser: string, weight: number): Promise<{ text: string; ttft?: boolean }> {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      throwIfAborted(o.signal)
      this.logLine(o.label)
      try {
        return await this.attempt(weight, o.signal, () => this.rawCall(o.system, retryUser, o.schemaName, o.schema, o.maxTokens, o.signal))
      } catch (e) {
        if (this.isUserAbort(e, o.signal)) throw new ModelError('aborted', '취소됨', { cause: e })
        if (this.isRetryable(e) && attempt < MAX_RETRIES) {
          await this.sleep(this.waitMs(attempt, this.retryAfter(e)))
          continue
        }
        throw this.classify(e) ?? e
      }
    }
    throw new ModelError('http', '요청 실패')
  }

  private check<T>(text: string, schema: z.ZodType<T>): { ok: true; value: T } | { ok: false; error: string } {
    const parsed = this.tryParse(unwrapFence(text))
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const checked = schema.safeParse(parsed.value)
    if (checked.success) return { ok: true, value: checked.data }
    return { ok: false, error: formatIssues(checked.error) }
  }

  private tryParse(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
    try {
      return { ok: true, value: JSON.parse(text) }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  // anthropic 전용 웹 조사. pause_turn 이면 assistant 블록을 붙여 최대 5번 다시 보낸다(§3.4).
  // 턴마다 별도 시도로 조절기를 탄다.
  private async research(o: WebResearchOptions): Promise<{ text: string; urls: string[] }> {
    const weight = this.weightOf(o.system, o.user, o.maxTokens)
    try {
      return await this.researchTurns(o, weight)
    } catch (e) {
      this.rethrowAsModelError(e)
    }
  }

  private async researchTurns(o: WebResearchOptions, weight: number): Promise<{ text: string; urls: string[] }> {
    const client = this.anthropic!
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: o.user }]
    for (let turn = 0; turn < MAX_RESEARCH_TURNS; turn++) {
      throwIfAborted(o.signal)
      this.logLine('웹 조사')
      const res = await this.attempt(weight, o.signal, async () => {
        const r = await client.messages.create({
          model: this.config.model,
          max_tokens: o.maxTokens,
          system: o.system,
          messages,
          tools: [
            { type: 'web_search_20260318', name: 'web_search', max_uses: 5 },
            { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 5 },
          ],
        }, { signal: o.signal })
        return { content: r.content, stop_reason: r.stop_reason, ttft: false }
      })
      const urls = res.content.flatMap((b) => searchUrls(b))
      if (res.stop_reason !== 'pause_turn') {
        const text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('')
        return { text, urls }
      }
      messages.push({ role: 'assistant', content: res.content })
    }
    throw new ModelError('output', '웹 조사가 정해진 횟수 안에 끝나지 않았습니다')
  }
}

export function createClient(cfg: ModelConfig, key: string | null, deps?: Deps): ModelClient {
  return new Client(cfg, key, deps ?? {})
}