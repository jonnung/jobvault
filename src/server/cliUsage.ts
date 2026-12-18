import { createInterface } from 'node:readline'
import type { ChildProcess } from 'node:child_process'
import type { WriteStream } from 'node:fs'
import type { Run } from '../shared/schema/index.ts'

type Execution = NonNullable<Run['execution']>
const fields = {
  input: 'input_tokens', cachedInput: 'cached_input_tokens', output: 'output_tokens',
  reasoning: 'reasoning_output_tokens', cacheWrite: 'cache_write_input_tokens',
} as const
const aliases: Partial<Record<keyof typeof fields, string>> = {
  cachedInput: 'cache_read_input_tokens',
  reasoning: 'reasoning_tokens',
  cacheWrite: 'cache_creation_input_tokens',
} as const

// Claude result는 프로세스 합계, Codex turn.completed는 턴별 합계다.
// 중간 메시지 사용량과 모델별 소계는 다시 더하지 않는다.
export function cliCollector(execution: Execution) {
  const seen = new Set<string>()
  return (line: string) => {
    let j
    try { j = JSON.parse(line) } catch { return }
    if (!j || !['system', 'assistant', 'result', 'thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error'].includes(j.type)) return
    const models = [j.model, j.message?.model, ...(j.type === 'result' ? Object.keys(j.modelUsage ?? {}) : [])]
    for (const model of models) {
      if (typeof model !== 'string' || !/^[\w./:@+-]{1,200}$/.test(model) || model.startsWith('sk-')) continue
      const reported = execution.reportedModels ??= []
      if (!reported.includes(model)) reported.push(model)
    }
    if (j.type === 'turn.failed') return String(j.error?.message ?? '')
    if (j.type === 'error') return String(j.message ?? '')
    if (j.type === 'result' && j.is_error && !j.usage) return String(j.result ?? j.subtype ?? '')
    if (j.type !== 'result' && j.type !== 'turn.completed') return
    const key = j.type === 'result' ? 'result' : j.turn_id ?? j.id
    if (!j.usage || (key && seen.has(key))) return
    if (key) seen.add(key)
    for (const name of Object.keys(fields) as (keyof typeof fields)[]) {
      const alias = aliases[name]
      const count = j.usage[fields[name]] ?? (alias && j.usage[alias])
      if (!Number.isSafeInteger(count) || count < 0) continue
      const usage = execution.usage ??= {}
      const sum = (usage[name] ?? 0) + count
      if (Number.isSafeInteger(sum)) usage[name] = sum
    }
    if (j.type === 'result' && j.is_error) return String(j.result ?? j.subtype ?? '')
  }
}

export function redact(line: string) {
  return line.replace(/(Bearer\s+|(?:api[_-]?key|access_token|refresh_token|id_token|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^"'\s,}]+/gi, '$1[숨김]')
    .replace(/\bsk-[\w-]{10,}/g, '[숨김]')
}

export function captureCli(child: ChildProcess, log: WriteStream, execution: Execution) {
  const collect = cliCollector(execution)
  let hint = ''
  let failed = false
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    createInterface({ input: stream }).on('line', (line) => {
      const safe = redact(line)
      log.write(safe + '\n')
      if (stream === child.stdout) {
        const message = collect(safe)
        if (message) {
          hint = message.slice(0, 500)
          // 일시적 연결 오류(error)는 CLI가 복구할 수 있다.
          failed ||= JSON.parse(safe).type !== 'error'
        }
      }
      if (stream === child.stderr && /model|reasoning|quota|limit|login|unsupported/i.test(safe)) hint = safe.slice(0, 400)
    })
  }
  return (code: number | null) => {
    if (code === 0 && !failed) return null
    return `${execution.model} 실행 실패: ${hint || '종료 코드 ' + code}. 로그인·사용 한도와 모델·추론 강도 지원 여부를 확인해 주세요.`
  }
}
