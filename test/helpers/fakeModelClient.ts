// 시험용 가짜 ModelClient(docs/model-mode.md §3.4). 실제 네트워크나 공급자를 건드리지 않는다.
// 응답 목록(차례대로)이나 함수를 받아 callJson이 돌려준다. Error를 응답으로 주면 그것을 던진다.
import type { CallOptions, ModelClient, WebResearchOptions } from '../../src/server/model/client.ts'
import { ModelError } from '../../src/server/model/client.ts'

export type FakeCall = { label: string; system: string; user: string; schemaName: string }

export type FakeOptions = {
  responses: unknown[] | ((o: CallOptions<unknown>) => unknown)
  webResearch?: ((o: WebResearchOptions) => Promise<{ text: string; urls: string[] }>) | null
}

export class FakeModelClient implements ModelClient {
  readonly calls: FakeCall[] = []
  private readonly responses: unknown[] | ((o: CallOptions<unknown>) => unknown)
  webResearch: ((o: WebResearchOptions) => Promise<{ text: string; urls: string[] }>) | null
  readonly config = {
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9999',
    model: 'fake-model',
    maxConcurrent: 2,
    maxInflightTokens: 48000,
    requestsPerMinute: null,
    timeoutMs: 300000,
  } as const

  constructor(o: FakeOptions) {
    this.responses = o.responses
    this.webResearch = o.webResearch ?? null
  }

  async callJson<T>(o: CallOptions<T>): Promise<T> {
    this.calls.push({ label: o.label, system: o.system, user: o.user, schemaName: o.schemaName })
    const response = typeof this.responses === 'function' ? this.responses(o as CallOptions<unknown>) : this.responses.shift()
    if (response instanceof Error) throw response
    const result = o.schema.safeParse(response)
    if (!result.success) {
      throw new ModelError('output', `검증 실패: ${result.error.issues.map((i) => `${i.path.join('.') || '(루트)'}: ${i.message}`).join('; ')}`)
    }
    return result.data as T
  }
}
