// 모델 API 키 파일(docs/model-mode.md §3.2). settings.json·data 폴더·저장소에는 키를 두지 않는다.
// 키 값은 로그나 오류 문구에 넣지 않는다.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Provider } from './config.ts'

const FILE_MODE = 0o600
const DIR_MODE = 0o700

export function keysPath(): string {
  return process.env.JOBVAULT_KEYS_FILE && process.env.JOBVAULT_KEYS_FILE.length > 0
    ? process.env.JOBVAULT_KEYS_FILE
    : join(homedir(), '.config', 'jobvault', 'keys.json')
}

// 읽지 못하거나 모양이 다르면 키가 없는 것으로 본다. 오류에 키 값을 넣지 않는다
function readKeysFile(): Partial<Record<Provider, string>> {
  const path = keysPath()
  if (!existsSync(path)) return {}
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Partial<Record<Provider, string>> = {}
    for (const [k, v] of Object.entries(raw)) {
      if ((k === 'openai-compatible' || k === 'anthropic' || k === 'openai') && typeof v === 'string') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function readKey(provider: Provider): string | null {
  return readKeysFile()[provider] ?? null
}

export function hasKey(provider: Provider): boolean {
  return readKey(provider) !== null
}

// 임시 파일에 쓴 뒤 이름과 권한을 바꾼다(원자적 쓰기). null이면 그 공급자의 키를 지운다.
// 지운 뒤 파일이 비면 지운다(파일 자체를 남기지 않는다)
export function writeKey(provider: Provider, key: string | null): void {
  const path = keysPath()
  const next = readKeysFile()
  if (key === null) delete next[provider]
  else next[provider] = key
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  if (Object.keys(next).length === 0) {
    // 빈 키 파일은 남기지 않는다
    try {
      if (existsSync(path)) rmSync(path)
    } catch { /* 못 지웠을 뿐, 키가 새지 않는다 */ }
    return
  }
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: FILE_MODE })
  chmodSync(tmp, FILE_MODE) // umask가 깎아도 0600이 되게
  renameSync(tmp, path)
}