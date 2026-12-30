// 모델 클라이언트를 여는 공용 길(docs/model-mode.md §3.4). 서버 API 의 연결 시험과
// 실연동 점검 스크립트(scripts/model-smoke.ts)가 함께 쓴다.
// 설정이 없거나 resolve 할 수 없으면 null.키는 키 파일에서 읽고, openai-compatible 는 키 없이도 된다.
import type { ModelConfig } from './config.ts'
import { readModelSettings, resolveModelConfig } from './config.ts'
import { readKey } from './keys.ts'
import { createClient, type ModelClient } from './client.ts'

// 모델 실행의 actor(실행 기록·공고 쓰기에도 이 이름을 남긴다)
export const MODEL_ACTOR = 'agent:model'

export type OpenModelDeps = {
  log?: (text: string) => void
  fetch?: typeof fetch
}

// data/settings.json 의 model 설정으로 클라이언트를 만든다. 설정이 없거나 쓸 수 없으면 null.
export function openModel(root: string, deps?: OpenModelDeps): { cfg: ModelConfig; client: ModelClient } | null {
  const cfg = resolveModelConfig(readModelSettings(root))
  if (!cfg) return null
  const key = readKey(cfg.provider) // openai-compatible 은 키가 없어도(null) 된다
  return { cfg, client: createClient(cfg, key, { log: deps?.log, fetch: deps?.fetch }) }
}