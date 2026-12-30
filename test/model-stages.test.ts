import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { ModelError } from '../src/server/model/client.ts'
import { forEachItem, step, type StageCtx } from '../src/server/model/stages.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'

let root: string
const actor = 'agent:model'

const ctx = (over: Partial<StageCtx> = {}): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId: null,
  actor,
  client: new FakeModelClient({ responses: [] }),
  log: () => {},
  signal: new AbortController().signal,
  ...over,
})

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-stages-')), 'data')
  ops.initVault(root)
})

describe('step', () => {
  it('runId가 없으면 아무것도 안 한다', () => {
    // runId가 없으면 stepRun을 호출조차 하지 않는다(실행 기록이 없으므로 터질 자리가 없음)
    expect(() => step(ctx(), { skill: 'find-jobs', phase: 'prepare', status: 'running' })).not.toThrow()
  })

  it('runId가 있으면 stepRun에 남긴다', () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['source-saramin'] }, actor)
    step(ctx({ runId: id }), { skill: 'source-saramin', phase: 'prepare', status: 'done', added: 2 })
    const run = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    expect(run.steps).toContainEqual({ phase: 'prepare', skill: 'source-saramin', status: 'done', added: 2, updated: 0, note: '' })
  })

  it('stepRun 실패는 던지지 않고 log로 남긴다', () => {
    const logs: string[] = []
    // 없는 runId → stepRun이 ValidationError를 던진다
    expect(() => step(ctx({ runId: 'RUN-20261210-000000', log: (t) => logs.push(t) }), { skill: 'find-jobs', phase: null, status: 'done' })).not.toThrow()
    expect(logs.some((l) => l.startsWith('단계 기록 실패'))).toBe(true)
  })
})

describe('forEachItem', () => {
  it('ModelError·ValidationError는 로그에 남기고 다음 항목으로 넘어간다', async () => {
    const logs: string[] = []
    const done: number[] = []
    const r = await forEachItem(ctx({ log: (t) => logs.push(t) }), '테스트', [1, 2, 3], async (n) => {
      if (n === 2) throw new ModelError('output', '출력이 나빴음')
      if (n === 3) throw new ops.ValidationError('공고', [{ path: 'id', message: '없음' }])
      done.push(n)
    })
    expect(r).toEqual({ ok: 1, failed: 2, stopped: null })
    expect(done).toEqual([1])
    expect(logs[0]).toBe('테스트 실패: 출력이 나빴음')
    expect(logs[1]).toMatch(/^테스트 실패: .*규격에 맞지 않아 쓰지 않았습니다$/)
  })

  it('연속 5번 실패하면 멈추고 breaker로 끝낸다', async () => {
    const logs: string[] = []
    let calls = 0
    const r = await forEachItem(ctx({ log: (t) => logs.push(t) }), '테스트', [1, 2, 3, 4, 5, 6], async () => {
      calls++
      throw new ModelError('network', '연결 실패')
    })
    expect(r).toEqual({ ok: 0, failed: 5, stopped: 'breaker' })
    expect(calls).toBe(5)
    expect(logs.at(-1)).toBe('연속 5번 실패해 테스트 을 멈춥니다. 남은 1건은 다음 실행에서 합니다')
  })

  it('성공이 섞이면 연속 실패 카운트가 리셋된다', async () => {
    let calls = 0
    const r = await forEachItem(ctx(), '테스트', Array.from({ length: 12 }, (_, i) => i), async (n) => {
      calls++
      if (n !== 4) throw new ModelError('output', '오류')
    })
    // 0~3 실패, 4 성공(리셋), 5~9 실패 → 10에서 breaker
    expect(r).toEqual({ ok: 1, failed: 9, stopped: 'breaker' })
    expect(calls).toBe(10)
  })

  it('ctx.signal이 abort면 멈추고 abort로 끝낸다', async () => {
    const ac = new AbortController()
    const done: number[] = []
    const r = await forEachItem(ctx({ signal: ac.signal }), '테스트', [1, 2, 3], async (n) => {
      done.push(n)
      ac.abort()
    })
    expect(r).toEqual({ ok: 1, failed: 0, stopped: 'abort' })
    expect(done).toEqual([1])
  })

  it('ModelError kind aborted는 실패로 세지 않고 abort로 끝낸다', async () => {
    const r = await forEachItem(ctx(), '테스트', [1, 2, 3], async () => {
      throw new ModelError('aborted', '취소됨')
    })
    expect(r).toEqual({ ok: 0, failed: 0, stopped: 'abort' })
  })

  it('그 밖의 예외(프로그램 오류)는 그대로 던진다', async () => {
    await expect(forEachItem(ctx(), '테스트', [1], async () => {
      throw new TypeError('bug')
    })).rejects.toThrow(TypeError)
  })
})
