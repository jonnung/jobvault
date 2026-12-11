// 모델 호출 조절기(docs/model-mode.md §3.3). FIFO 대기열 + 동시/토큰/분당 한도 + 압박 게이트 + AIMD.
import { execFileSync } from 'node:child_process'

export type Pressure = 'normal' | 'warn' | 'critical'

// config.ts 는 따로 만들므로 구조 타입으로 받는다(의존 없음).
export type LimiterConfig = {
  provider: string
  baseUrl: string
  maxConcurrent: number
  maxInflightTokens: number
  requestsPerMinute: number | null
}

export type LimiterOptions = {
  maxConcurrent: number
  maxInflightTokens: number
  requestsPerMinute: number | null
  pressure?: () => Pressure          // 기본: memoryPressure(1초 캐시)
  now?: () => number                 // 시험용
  pollMs?: number                    // 압박·분당 한도로 기다릴 때 다시 볼 간격. 기본 2000
}

// darwin: sysctl kern.memorystatus_vm_pressure_level 1=normal 2=warn 4=critical.
// 그 밖의 OS나 실패는 normal.
export function memoryPressure(): Pressure {
  if (process.platform !== 'darwin') return 'normal'
  try {
    const level = Number.parseInt(
      execFileSync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 2000 }).trim(),
      10,
    )
    if (level === 2) return 'warn'
    if (level === 4) return 'critical'
    return 'normal'
  } catch {
    return 'normal'
  }
}

// 기본 압박 판정은 1초 동안 결과를 재사용한다(pump 마다 프로세스를 띄우는 것은 wasteful).
// 주입한 pressure 함수는 매번 부른다.
const PRESSURE_CACHE_MS = 1000
let pressureCache: { at: number; value: Pressure } | null = null
function defaultPressure(): Pressure {
  const at = Date.now()
  if (pressureCache !== null && at >= pressureCache.at && at - pressureCache.at < PRESSURE_CACHE_MS) return pressureCache.value
  const value = memoryPressure()
  pressureCache = { at, value }
  return value
}

export class AbortError extends Error {
  constructor() {
    super('취소됨')
    this.name = 'AbortError'
  }
}

const MAX_WINDOW_MS = 60_000

// 대기열 항목: 시작 조건 판정(ready), 시작(start), 결과 전달(resolve/reject).
type Queued<T> = {
  weight: number
  ready: () => boolean
  start: () => void
  resolve: (v: T) => void
  reject: (e: unknown) => void
}

export class Limiter {
  private readonly max: number
  private limit: number
  private readonly maxTokens: number
  private readonly rpm: number | null
  private readonly pressure: () => Pressure
  private readonly now: () => number
  private readonly pollMs: number

  private active = 0
  private inflightTokens = 0
  private readonly queue: Queued<unknown>[] = []
  private startedAt: number[] = []
  private consecutiveSuccess = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(o: LimiterOptions) {
    this.max = o.maxConcurrent
    this.limit = o.maxConcurrent
    this.maxTokens = o.maxInflightTokens
    this.rpm = o.requestsPerMinute
    this.pressure = o.pressure ?? defaultPressure
    this.now = o.now ?? Date.now
    this.pollMs = o.pollMs ?? 2000
  }

  get state(): { limit: number; max: number; active: number; queued: number; inflightTokens: number } {
    return { limit: this.limit, max: this.max, active: this.active, queued: this.queue.length, inflightTokens: this.inflightTokens }
  }

  // AIMD. limit 은 max 에서 시작한다.
  report(r: { ok: boolean; congested: boolean }): void {
    if (r.congested) {
      this.limit = Math.max(1, Math.floor(this.limit / 2))
      this.consecutiveSuccess = 0
      this.pump()
      return
    }
    if (r.ok) {
      this.consecutiveSuccess += 1
      if (this.consecutiveSuccess >= 5) {
        this.consecutiveSuccess = 0
        if (this.limit < this.max) {
          this.limit = Math.min(this.max, this.limit + 1)
          // pump 은 run 완료 시에만 불린다. report 시점에는 아무도 안 끝났을 수 있으므로 직접 부른다
          this.pump()
        }
      }
    }
  }

  run<T>(weight: number, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // lib 가 ES2023 이라 Promise.withResolvers 는 못 쓴다
    return new Promise<T>((resolve, reject) => {
      // 시작·끝나면 abort 리스너를 뗀다
      let detach: (() => void) | null = null
      const item: Queued<T> = {
        weight,
        // active === 0 이면 weight 가 한도보다 커도 혼자 시작한다(영원히 막히지 않게)
        ready: () => {
          if (this.inflightTokens + weight > this.maxTokens && this.active > 0) return false
          if (this.rpm !== null) {
            const cutoff = this.now() - MAX_WINDOW_MS
            while (this.startedAt.length > 0 && this.startedAt[0]! <= cutoff) this.startedAt.shift()
            if (this.startedAt.length >= this.rpm) return false
          }
          return true
        },
        start: () => {
          detach?.()
          this.startedAt.push(this.now())
          this.active += 1
          this.inflightTokens += weight
          void (async () => {
            try {
              resolve(await fn())
            } catch (e) {
              reject(e)
            } finally {
              detach?.()
              this.active -= 1
              this.inflightTokens -= weight
              this.pump()
            }
          })()
        },
        resolve,
        reject,
      }
      this.queue.push(item as Queued<unknown>)
      if (signal) {
        const onAbort = () => {
          const i = this.queue.indexOf(item as Queued<unknown>)
          if (i >= 0) {
            this.queue.splice(i, 1)
            reject(new AbortError())
          }
        }
        detach = () => signal.removeEventListener('abort', onAbort)
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pump()
    })
  }

  // FIFO(줄 선 순서): 맨 앞부터 조건을 만족하는 첫 요청을 시작한다.
  private pump(): void {
    this.stopRetry()
    // 압박 중에는 새 요청을 시작하지 않는다. 잠깐 뒤 다시 본다(진행 중 요청은 건드리지 않음)
    if (this.pressure() !== 'normal') {
      if (this.queue.length > 0) this.scheduleRetry(this.pollMs)
      return
    }
    // stalled: 맨 앞이 시작 조건을 못 만족(FIFO상 뒤 요청도 못 시작). blocked: 한도차로 자리 없음
    let stalled = false
    let blocked = false
    // rpmstalled: 맨 앞이 분당 한도 대기. active 가 limit 차도 관계없이 분당 창이 풀리는
    // 시각(또는 pollMs 중 이른 쪽)에 다시 본다. while 은 active<limit 일 때만 돌므로
    // active==limit 이면 rpmStalled 를 미리 판정해 잡는다.
    const rpmStalled = this.rpm !== null && this.startedAt.length >= this.rpm
    while (this.active < this.limit) {
      const item = this.queue[0]
      if (!item) break
      if (!item.ready()) {
        // FIFO상 맨 앞이 못 만족하면 뒤 요청도 못 시작한다. stalled: 분당 한도 대기
        stalled = true
        break
      }
      this.queue.shift()
      item.start()
    }
    // ready 를 타지 않고 끝난 경로(한도차로 자리 없음): 대기열이 남아 있으면 blocked.
    // active==limit 이고 rpmstalled 면 stalled 로 보고 분당 창 풀림 시각에 다시 본다.
    if (this.queue.length > 0 && !stalled) {
      if (this.active >= this.limit && rpmStalled) stalled = true
      else if (this.active >= this.limit) blocked = true
    }
    // 대기열이 남고 지금 못 시작하는 경우에만 다시 본다.
    // stalled: 분당 한도가 풀리는 시각(또는 pollMs, 둘 중 이른 쪽). blocked: pollMs 뒤 재시도.
    // active 가 0 이어도 stalled 타이머가 pump 을 다시 부른다(영원히 멈추지 않게)
    if (this.queue.length > 0 && (stalled || blocked)) {
      // rpmWaitMs 가 0 이하를 돌려주면 ready() 와 pump 사이 경쟁이므로 잠깐 뒤 다시 본다
      const wait = stalled ? (this.rpmWaitMs() ?? this.pollMs) : this.pollMs
      this.scheduleRetry(Math.max(1, Math.min(this.pollMs, wait)))
    }
  }

  // 분당 한도로 막혔을 때 가장 오래된 시작 기록이 60초 창을 벗어나는 때까지의 ms. 아니면 null.
  private rpmWaitMs(): number | null {
    if (this.rpm === null || this.startedAt.length < this.rpm) return null
    return this.startedAt[0]! + MAX_WINDOW_MS - this.now()
  }

  // 다시 보기 타이머는 하나만 건다(pump 가 불릴 때마다 새로 건다며 쌓이지 않게).
  // ms 는 예약 시점의 now() 기준 대기 시간이다. now() 가 앞으로 당겨져(시험처럼) 예약 당시의
  // 대기가 이미 지나갔더라도, fire 되면 pump 이 ready() 로 직접 확인하므로 문제없다.
  private scheduleRetry(ms: number): void {
    if (this.retryTimer !== null) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.pump()
    }, Math.max(0, ms))
    this.retryTimer.unref() // 서버 종료를 막지 않게 한다
  }

  private stopRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }
}

// provider+baseUrl 별로 하나. 한도가 바뀌면 새 객체.
const limiters = new Map<string, { sig: string; limiter: Limiter }>()

export function limiterFor(cfg: LimiterConfig): Limiter {
  const key = `${cfg.provider}|${cfg.baseUrl}`
  const sig = `${cfg.maxConcurrent}|${cfg.maxInflightTokens}|${cfg.requestsPerMinute ?? ''}`
  const hit = limiters.get(key)
  if (hit && hit.sig === sig) return hit.limiter
  const limiter = new Limiter({
    maxConcurrent: cfg.maxConcurrent,
    maxInflightTokens: cfg.maxInflightTokens,
    requestsPerMinute: cfg.requestsPerMinute,
  })
  limiters.set(key, { sig, limiter })
  return limiter
}