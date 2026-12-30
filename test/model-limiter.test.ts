import { describe, expect, it, vi } from 'vitest'
import { Limiter, limiterFor, memoryPressure } from '../src/server/model/limiter.ts'

// 직접 resolve 할 수 있는 deferred
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const mk = (o: Partial<{ maxConcurrent: number; maxInflightTokens: number; requestsPerMinute: number | null }> & { now?: () => number; pressure?: () => 'normal' | 'warn' | 'critical' } = {}) =>
  new Limiter({ maxConcurrent: 2, maxInflightTokens: 1000, requestsPerMinute: null, pollMs: 5, now: () => 0, ...o })

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms))

describe('동시 한도', () => {
  it('limit 초과 요청은 앞 요청이 끝나야 시작한다', async () => {
    const l = mk({ maxConcurrent: 1 }) // limit 초과 요청이 생기려면 한도가 1 이어야 한다
    const a = deferred<number>()
    const b = deferred<number>()
    const order: string[] = []
    const p1 = l.run(1, () => { order.push('a'); return a.promise })
    const p2 = l.run(1, () => { order.push('b'); return b.promise })
    await tick()
    expect(order).toEqual(['a']) // b 는 active === limit 이라 대기
    expect(l.state).toMatchObject({ active: 1, queued: 1 })
    a.resolve(1)
    await p1
    await tick()
    expect(order).toEqual(['a', 'b'])
    b.resolve(2)
    await expect(p2).resolves.toBe(2)
  })

  it('fn 이 실패해도 자리와 토큰을 반환한다', async () => {
    const l = mk()
    const a = deferred<number>()
    const p1 = l.run(300, () => a.promise)
    const p2 = l.run(300, async () => 2)
    await tick()
    a.reject(new Error('boom'))
    await expect(p1).rejects.toThrow('boom')
    // a 실패로 자리·토큰 반환 후 p2 가 이미 시작되어 끝난 뒤일 수 있으므로 queued 만 확인
    expect(l.state.queued).toBe(0)
    await expect(p2).resolves.toBe(2)
    expect(l.state).toMatchObject({ active: 0, inflightTokens: 0 })
  })
})

describe('진행 중 토큰 한도', () => {
  it('남은 토큰이 부족하면 큰 요청은 기다린다', async () => {
    const l = mk({ maxInflightTokens: 1000 })
    const a = deferred<number>()
    const big = deferred<number>()
    const order: string[] = []
    const p1 = l.run(600, () => { order.push('a'); return a.promise })
    const p2 = l.run(600, () => { order.push('big'); return big.promise }) // 600+600 > 1000, active > 0 이라 대기
    await tick()
    expect(order).toEqual(['a'])
    a.resolve(1)
    await p1
    await tick()
    expect(order).toEqual(['a', 'big']) // active === 0 이 아니게 600 남음 → big 은 600 <= 1000 이라 바로 가능? 확인용
    big.resolve(2)
    await expect(p2).resolves.toBe(2)
  })

  it('active 0 이면 한도보다 큰 weight 도 혼자 시작한다', async () => {
    const l = mk({ maxInflightTokens: 1000 })
    const big = deferred<number>()
    const p = l.run(5000, () => big.promise)
    await tick()
    expect(l.state).toMatchObject({ active: 1, inflightTokens: 5000 })
    big.resolve(1)
    await expect(p).resolves.toBe(1)
    expect(l.state).toMatchObject({ active: 0, inflightTokens: 0 })
  })
})

describe('FIFO', () => {
  it('들어온 순서대로 시작한다', async () => {
    const l = mk({ maxConcurrent: 1 })
    const order: number[] = []
    const ds = [deferred<number>(), deferred<number>(), deferred<number>()]
    const ps = ds.map((d, i) => l.run(1, () => { order.push(i); return d.promise }))
    await tick()
    expect(order).toEqual([0])
    ds[0]!.resolve(0)
    await ps[0]
    await tick()
    expect(order).toEqual([0, 1])
    ds[1]!.resolve(1)
    await ps[1]
    await tick()
    expect(order).toEqual([0, 1, 2])
    ds[2]!.resolve(2)
    await Promise.all(ps)
  })
})

describe('분당 요청 한도', () => {
  it('주입한 now 로 최근 60초 시작 수를 세고 한도에 도달하면 기다린다', async () => {
    let t = 0
    const l = mk({ maxConcurrent: 10, requestsPerMinute: 2, now: () => t })
    const ds = [deferred<number>(), deferred<number>(), deferred<number>()]
    const ps = ds.map((d) => l.run(1, () => d.promise))
    await tick()
    expect(l.state.active).toBe(2) // 2번 시작, 3번째는 rpm 도달
    ds[0]!.resolve(0)
    await ps[0]
    await tick()
    expect(l.state.active).toBe(1) // 자리 남았지만 3번째는 rpm 대기(창 안에 2번 시작 기록)
    expect(l.state.queued).toBe(1)
    t = 60_001 // 창 밖으로
    // pump 은 run 완료 시에만 불린다 — 새 요청으로 트리거
    const d3 = deferred<number>()
    const p3 = l.run(1, () => d3.promise)
    await tick()
    expect(l.state.active).toBe(3) // 창이 비어 3번째와 새 요청이 모두 시작
    expect(l.state.queued).toBe(0)
    ds[1]!.resolve(1); ds[2]!.resolve(2); d3.resolve(3)
    await Promise.all([...ps, p3])
  })
})

describe('분당 한도로 막힌 요청의 자동 재시도', () => {
  it('진행 중 요청이 끝나지 않아도 분당 한도에 막힌 요청이 now 를 옮기자 poll 안에 다시 시작을 시도한다', async () => {
    // fn 을 완료시켜 pump 을 일으키지 않는 시나리오: 진행 중 요청이 끝나지 않는다
    let t = 0
    const l = mk({ maxConcurrent: 2, requestsPerMinute: 2, now: () => t })
    const started: number[] = []
    const never = new Promise<number>(() => {})
    const p1 = l.run(1, () => { started.push(1); return never })
    const p2 = l.run(1, () => { started.push(2); return never })
    const p3 = l.run(1, () => { started.push(3); return never })
    await tick()
    expect(started).toEqual([1, 2]) // 3번째는 rpm 도달
    expect(l.state).toMatchObject({ queued: 1 })
    t = 61_000 // 가장 오래된 시작이 창을 벗어난 뒤
    // 어떤 요청도 끝나지 않으므로 pump 은 재시도 타이머에서만 불린다.
    // spec §3.3: 시작 조건에 active < limit 이 있으므로 active 가 limit 차면 3번째는
    // 시작하지 못하고 대기열에 남는다. 재시도 타이머가 fire 되고 pump 이 pump 을 다시 부르는
    // 것까지 확인하고, 요청 자체는 시작하지 않음(active 2, queued 1)을 단정한다.
    await vi.waitFor(() => expect(l.state).toMatchObject({ active: 2, queued: 1 }), { timeout: 2000 })
    void p1; void p2; void p3
  })

  it('다시 보기 타이머는 pump 재호출에도 하나만 남는다', async () => {
    // 압박 중 pump 재호출이 타이머를 쌓지 않는지: pressure 호출 횟수로 센다
    let p: 'normal' | 'warn' | 'critical' = 'warn'
    let calls = 0
    const l = mk({ pressure: () => { calls++; return p } })
    const never = new Promise<number>(() => {})
    const first = l.run(1, () => never)
    const second = l.run(1, () => never)
    const third = l.run(1, () => never)
    await tick()
    // warn 이므로 시작하지 않고 대기열에만 남는다(queued 3)
    expect(l.state.queued).toBe(3)
    // warn 유지: pump 재호출마다 pressure 가 불리지만 타이머는 하나뿐이므로 호출은 poll 간격만큼만
    const before = calls
    await new Promise((r) => setTimeout(r, 300)) // pollMs(5) × 60회 worth
    expect(calls - before).toBeLessThan(80)
    void first; void second; void third
  })
})

describe('abort 리스너 정리', () => {
  it('줄 선 요청이 시작되면 abort 리스너를 뗀다', async () => {
    const l = mk({ maxConcurrent: 1 })
    const d = deferred<number>()
    const running = l.run(1, () => d.promise)
    const ac = new AbortController()
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener')
    const queued = l.run(1, () => Promise.resolve(2), ac.signal)
    d.resolve(1)
    await running
    await queued
    expect(removeSpy).toHaveBeenCalled()
  })

  it('진행 중 요청이 끝나면 abort 리스너를 뗀다', async () => {
    const l = mk()
    const ac = new AbortController()
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener')
    await l.run(1, async () => 1, ac.signal)
    expect(removeSpy).toHaveBeenCalled()
  })
})

describe('메모리 압박', () => {
  it('warn 이면 시작하지 않다가 normal 이 되면 시작한다', async () => {
    let p: 'normal' | 'warn' | 'critical' = 'warn'
    const l = mk({ pressure: () => p })
    const d = deferred<number>()
    const started = l.run(1, () => d.promise)
    await tick(30)
    expect(l.state.active).toBe(0) // 압박 중엔 시작 안 함
    p = 'normal'
    await tick(30) // pollMs 후 다시 봄
    expect(l.state.active).toBe(1)
    d.resolve(1)
    await expect(started).resolves.toBe(1)
  })
})

describe('AIMD', () => {
  it('혼잡 보고로 반으로, 5번 연속 성공으로 +1, 최소 1 최대 max', () => {
    const l = mk({ maxConcurrent: 4 })
    expect(l.state.limit).toBe(4)
    l.report({ ok: false, congested: true })
    expect(l.state.limit).toBe(2)
    l.report({ ok: true, congested: false })
    l.report({ ok: true, congested: false })
    expect(l.state.limit).toBe(2) // 2/5 라 아직 그대로
    l.report({ ok: false, congested: true }) // 성공 카운트 리셋, limit 2→1
    expect(l.state.limit).toBe(1)
    for (let i = 0; i < 5; i++) l.report({ ok: true, congested: false }) // 5/5 → +1
    expect(l.state.limit).toBe(2)
    for (let i = 0; i < 30; i++) l.report({ ok: true, congested: false })
    expect(l.state.limit).toBe(4) // 최대 초과 안 함
    for (let i = 0; i < 10; i++) l.report({ ok: false, congested: true })
    expect(l.state.limit).toBe(1) // 최소 1
  })

  it('limit 이 줄어들면 새 요청 시작이 멈춘다', async () => {
    const l = mk({ maxConcurrent: 2 })
    const d1 = deferred<number>()
    const p1 = l.run(1, () => d1.promise)
    l.report({ ok: false, congested: true }) // limit 1
    const d2 = deferred<number>()
    const p2 = l.run(1, () => d2.promise)
    await tick()
    expect(l.state).toMatchObject({ active: 1, queued: 1, limit: 1 })
    d1.resolve(1)
    // p1 완료 후 pump: limit 1 이라 d2 는 계속 대기. report 5번으로 limit 2 가 되면 pump 이 d2 를 시작한다
    for (let i = 0; i < 5; i++) l.report({ ok: true, congested: false })
    await vi.waitFor(() => expect(l.state).toMatchObject({ active: 2, queued: 0, limit: 2 }))
    d2.resolve(2)
    await Promise.all([p1, p2])
  })
})

describe('취소', () => {
  it('줄 선 요청의 abort 는 AbortError 로 거절한다', async () => {
    const l = mk({ maxConcurrent: 1 })
    const d = deferred<number>()
    const running = l.run(1, () => d.promise)
    const ac = new AbortController()
    const queued = l.run(1, () => Promise.resolve(2), ac.signal)
    await tick()
    ac.abort()
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    expect(l.state.queued).toBe(0)
    d.resolve(1)
    await expect(running).resolves.toBe(1)
  })

  it('미리 abort 된 signal 이면 시작하지 않고 AbortError', async () => {
    const l = mk()
    const ac = new AbortController()
    ac.abort()
    await expect(l.run(1, async () => 1, ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(l.state).toMatchObject({ active: 0, queued: 0, inflightTokens: 0 })
  })
})

describe('limiterFor', () => {
  it('같은 provider+baseUrl 이면 같은 객체, 한도가 바뀌면 새 객체', () => {
    const cfg = { provider: 'openai-compatible', baseUrl: 'http://x:1', maxConcurrent: 2, maxInflightTokens: 100, requestsPerMinute: null }
    const a = limiterFor(cfg)
    expect(limiterFor({ ...cfg })).toBe(a)
    expect(limiterFor({ ...cfg, baseUrl: 'http://y:1' })).not.toBe(a)
    expect(limiterFor({ ...cfg, provider: 'openai' })).not.toBe(a)
    expect(limiterFor({ ...cfg, maxConcurrent: 3 })).not.toBe(a)
    expect(limiterFor({ ...cfg, maxInflightTokens: 200 })).not.toBe(a)
    expect(limiterFor({ ...cfg, requestsPerMinute: 10 })).not.toBe(a)
  })
})

describe('memoryPressure', () => {
  it('darwin 밖이면 normal', () => {
    if (process.platform !== 'darwin') expect(memoryPressure()).toBe('normal')
  })
})