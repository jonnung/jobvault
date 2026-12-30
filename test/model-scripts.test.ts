import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runScript, lastJsonLine } from '../src/server/model/scripts.ts'

let dir: string
const makeScript = (name: string, body: string): string => {
  dir ??= mkdtempSync(join(tmpdir(), 'jv-model-scripts-'))
  const path = join(dir, name)
  writeFileSync(path, body)
  return path
}

const opts = (o: { timeoutMs?: number; signal?: AbortSignal } = {}) => ({
  cwd: dir,
  timeoutMs: o.timeoutMs ?? 5000,
  signal: o.signal ?? new AbortController().signal,
})

describe('runScript', () => {
  it('표준 출력의 마지막 JSON 줄을 읽는다', async () => {
    const file = makeScript(
      'ok.mjs',
      'console.log("읽는 중…");\nconsole.log(JSON.stringify({ ok: true, n: 42 }));\nconsole.log("끝");\n',
    )
    const r = await runScript(file, [], opts())
    expect(r.json).toEqual({ ok: true, n: 42 })
    expect(r.code).toBe(0)
    expect(r.raw).toContain('"ok":true')
  })

  it('JSON이 없는 출력이면 json은 null', async () => {
    const file = makeScript('plain.mjs', 'console.log("hello");\n')
    const r = await runScript(file, [], opts())
    expect(r.json).toBeNull()
    expect(r.code).toBe(0)
  })

  it('시간 초과하면 죽이고 code는 null', async () => {
    const file = makeScript('slow.mjs', 'setTimeout(() => {}, 10_000);\n')
    const r = await runScript(file, [], opts({ timeoutMs: 200 }))
    expect(r.code).toBeNull()
  })

  it('abort하면 죽고 끝나고 code는 null', async () => {
    // SIGKILL 은 프로세스가 죽을 때까지 즉시 오지 않는다. 자식이 표시를 쓸 때까지 setImmediate 로 기다렸다가(정해진 시간 기다림 없음) abort 한다
    const marker = join(dir, 'alive.txt')
    const file = makeScript(
      'slow2.mjs',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '1');\nsetTimeout(() => {}, 10_000);\n`,
    )
    const ac = new AbortController()
    const done = runScript(file, [], opts({ signal: ac.signal }))
    for (let i = 0; i < 10_000 && !existsSync(marker); i++) await new Promise((r) => setImmediate(r))
    expect(existsSync(marker)).toBe(true)
    ac.abort()
    const r = await done
    expect(r.code).toBeNull()
  })

  it('실패한 프로세스는 stderr를 raw로 보여 준다', async () => {
    const file = makeScript('fail.mjs', 'console.error(" boom ");\nprocess.exit(3);\n')
    const r = await runScript(file, [], opts())
    expect(r.code).toBe(3)
    expect(r.raw).toContain('boom')
  })
})

describe('lastJsonLine', () => {
  it('배열 줄도 읽는다', () => {
    expect(lastJsonLine('noise\n[1, 2]\n')).toEqual([1, 2])
  })

  it('JSON이 아닌 { 줄은 건너뛴다', () => {
    expect(lastJsonLine('{not json}\n{"a":1}\n')).toEqual({ a: 1 })
  })
})