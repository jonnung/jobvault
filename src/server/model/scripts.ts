// 모델 실행용 스크립트 도우미(docs/model-mode.md §3.7). 승인된 스킬 스크립트를 비동기로 돌리고 표준 출력의 마지막 JSON 줄을 읽는다.
// 스크립트 실행 자체는 시험에서 가짜로 바꾼다(ScriptRunner).
import { spawn } from 'node:child_process'

export type ScriptRunner = (
  file: string,
  args: string[],
  o: { cwd: string; timeoutMs: number; signal: AbortSignal },
) => Promise<{ json: unknown; raw: string; code: number | null }>

// 표준 출력 32MB 상한(scripts/collect.ts 의 spawnSync maxBuffer 와 같은 뜻)
const MAX_STDOUT = 32 * 1024 * 1024

// 표준 출력 앞 2000자. 비어 있으면 표준 오류
const rawPreview = (stdout: string, stderr: string): string => (stdout.trim() || stderr.trim()).slice(0, 2000)

// 표준 출력의 마지막 { 또는 [ 로 시작하는 줄을 JSON.parse. 실패하면 null
export function lastJsonLine(stdout: string): unknown {
  const lines = stdout.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = (lines[i] ?? '').trim()
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        return JSON.parse(t)
      } catch {
        // JSON이 아닌 { 줄이면 건너뛰고 위쪽으로 본다
      }
    }
  }
  return null
}

export const runScript: ScriptRunner = (file, args, o) => {
  let stdout = ''
  let stderr = ''
  let aborted = false
  let resolve!: (r: { json: unknown; raw: string; code: number | null }) => void
  const promise = new Promise<{ json: unknown; raw: string; code: number | null }>((r) => {
    resolve = r
  })
  const child = spawn(process.execPath, [file, ...args], { cwd: o.cwd })
  const finish = (code: number | null) => resolve({ json: lastJsonLine(stdout), raw: rawPreview(stdout, stderr), code })
  child.stdout?.on('data', (b: Buffer) => {
    if (stdout.length < MAX_STDOUT) stdout += b.toString('utf8')
  })
  child.stderr?.on('data', (b: Buffer) => {
    if (stderr.length < MAX_STDOUT) stderr += b.toString('utf8')
  })
  const kill = () => child.kill('SIGKILL')
  const onAbort = () => {
    aborted = true
    kill()
  }
  if (o.signal.aborted) onAbort()
  else o.signal.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    aborted = true
    kill()
  }, o.timeoutMs)
  child.on('error', () => finish(null))
  child.on('close', (code) => {
    clearTimeout(timer)
    o.signal.removeEventListener('abort', onAbort)
    // timeout/abort 로 죽인 것은 code가 아니라 null로 본다(collect.ts 의 timeout 관례)
    finish(aborted ? null : code)
  })
  return promise
}