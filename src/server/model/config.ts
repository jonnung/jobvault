// 모델 직접 호출 설정(docs/model-mode.md §3.1). data/settings.json 의 model 필드를 읽고
// 공급자별 기본값과 합쳐 호출에 쓸 모양으로 바꾼다. 공급자 기본값은 여기에 둔다(규격(schema/)에는 없다).
import { existsSync } from 'node:fs'
import { z } from 'zod'
import { modelSettings } from '../../shared/schema/misc.ts'
import { abs, readJson } from '../../core/store.ts'

export type Provider = 'openai-compatible' | 'anthropic' | 'openai'

export type ModelConfig = {
  provider: Provider
  baseUrl: string
  model: string
  maxConcurrent: number
  maxInflightTokens: number
  requestsPerMinute: number | null
  timeoutMs: number
}

// 공급자별 기본(§3.1 표). baseUrl 기본이 없는 openai-compatible 는 설정에 주소가 있어야 한다
export const DEFAULTS: Record<Provider, { baseUrl: string | null; maxConcurrent: number; maxInflightTokens: number }> = {
  'openai-compatible': { baseUrl: null, maxConcurrent: 2, maxInflightTokens: 48000 },
  openai: { baseUrl: 'https://api.openai.com/v1', maxConcurrent: 4, maxInflightTokens: 400000 },
  anthropic: { baseUrl: 'https://api.anthropic.com', maxConcurrent: 4, maxInflightTokens: 400000 },
}

const DEFAULT_TIMEOUT_MS = 300_000

// settings.json 안에서도 model 필드만 골라 본다. 다른 필드가 어긋나도 model 은 쓰일 수 있다
const settingsFile = z.object({ model: z.unknown() })

// openai-compatible 이고 baseUrl 이 없으면 쓸 주소가 없어 null
export function resolveModelConfig(model: z.infer<typeof modelSettings> | null): ModelConfig | null {
  if (!model) return null
  const def = DEFAULTS[model.provider]
  if (model.baseUrl === null && def.baseUrl === null) return null
  const baseUrl = model.baseUrl ?? def.baseUrl ?? ''
  return {
    provider: model.provider,
    baseUrl: baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl,
    model: model.model,
    maxConcurrent: model.maxConcurrent ?? def.maxConcurrent,
    maxInflightTokens: model.maxInflightTokens ?? def.maxInflightTokens,
    requestsPerMinute: model.requestsPerMinute,
    timeoutMs: model.timeoutSec === null ? DEFAULT_TIMEOUT_MS : model.timeoutSec * 1000,
  }
}

// data/settings.json 을 읽어 model 설정을 돌려준다. 파일이 없거나 깨졌으면 null
export function readModelSettings(root: string): z.infer<typeof modelSettings> | null {
  const path = abs(root, 'settings.json')
  if (!existsSync(path)) return null
  try {
    const file = settingsFile.parse(readJson(path))
    return modelSettings.parse(file.model)
  } catch {
    return null
  }
}