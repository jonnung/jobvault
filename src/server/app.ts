// 로컬 서버. 127.0.0.1에만 붙는다.
import { companyIcon } from './icons.ts'
import type { createUpdater } from './updates.ts'
type Updater = ReturnType<typeof createUpdater>
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { serveStatic } from '@hono/node-server/serve-static'
import type { Vault, VaultEvent } from './vault.ts'
import { mountWriteApi, mountRunApi } from './api.ts'
import { profileBasisAt } from '../shared/fitFreshness.ts'
import { fitStatus } from '../shared/fitStatus.ts'
import type { Job } from '../shared/schema/index.ts'

export const APP_NAME = 'jobvault'

// GET 이지만 부수 효과가 있는 요청: 에이전트와 브라우저 확인(프로세스를 띄운다), 조사 미리 보기(data 전체를 읽는다), 고친 판 목록(git diff 를 돌린다)
const SIDE_EFFECT_GET = [/^\/api\/agents$/, /^\/api\/browser$/, /^\/api\/todo$/, /^\/api\/heal\//]

// tailscale serve 같은 프록시 뒤에서 쓸 때 더 허용할 호스트 이름(쉼표로 여럿). 기본은 비어 있다
const EXTRA_HOSTS = (process.env.JOBVAULT_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean)

// 이번에 켜진 서버를 가리키는 값과, 지금 붙어 있는 화면 수(실행 스크립트가 창을 새로 열지 정할 때 쓴다)
const BOOT = `${Date.now()}`
let liveClients = 0
export const connectedClients = () => liveClients

export function createApp(vault: Vault, opts: { webDir: string; version: string; repoRoot: string; updater?: Updater }) {
  const app = new Hono()

  // 다른 웹사이트가 이 서버로 요청을 보내지 못하게 한다.
  // 1) 주소가 127.0.0.1이나 localhost가 아니면 거절(DNS rebinding 막기)
  // 2) 읽기가 아닌 요청은 jobvault 화면이 붙이는 머리글이 있어야 한다(CSRF 막기. 이 머리글은 다른 사이트가 붙이면 사전 확인에서 막힌다).
  //    GET 이라도 프로세스를 띄우거나 data 전체를 읽는 요청(SIDE_EFFECT_GET)은 같은 머리글을 요구한다
  app.use('/api/*', async (c, next) => {
    const host = (c.req.header('host') ?? '').replace(/:\d+$/, '')
    if (host !== '127.0.0.1' && host !== 'localhost' && !EXTRA_HOSTS.includes(host)) return c.json({ ok: false, message: '허용하지 않은 주소입니다' }, 403)
    const needsHeader = c.req.method !== 'GET' || SIDE_EFFECT_GET.some((re) => re.test(c.req.path))
    if (needsHeader && c.req.header('x-jobvault') !== '1') return c.json({ ok: false, message: 'jobvault 화면에서 보낸 요청이 아닙니다' }, 403)
    await next()
  })
  mountWriteApi(app, vault.root, opts.repoRoot)
  mountRunApi(app, vault.root, opts.repoRoot)

  app.get('/api/health', (c) => c.json({ app: APP_NAME, version: opts.version, root: vault.root, boot: BOOT, clients: liveClients, pid: process.pid }))

  app.get('/api/state', (c) => {
    const state = vault.snapshot()
    const { me, career, preferences } = state.singles
    const basis = profileBasisAt([me, career, preferences])
    const fitStatuses = Object.fromEntries(Object.entries(state.jobs).map(([id, job]) => [id, fitStatus(job as Job, basis)]))
    return c.json({ ...state, fitStatuses })
  })

  // 회사 아이콘(홈페이지의 파비콘, 처음 한 번 받아 .cache 에 둔다). <img> 가 불러 머리글을 붙일 수 없어 GET 으로 둔다
  app.get('/api/companies/:id/icon', async (c) => {
    const company = vault.snapshot().companies[c.req.param('id')] as { homepage?: string | null } | undefined
    const got = company ? await companyIcon(opts.repoRoot, company.homepage ?? null) : null
    if (!got) return c.body(null, 404)
    return c.body(new Uint8Array(got.body), 200, { 'content-type': got.type, 'cache-control': 'max-age=86400', 'x-content-type-options': 'nosniff' })
  })

  // 새 판: 하루 한 번 확인한 결과, 지금 확인, 받기(서버가 꺼졌다 새 판으로 다시 켜진다)
  const updater = opts.updater
  app.get('/api/update', (c) => c.json(updater?.info() ?? null))
  app.post('/api/update/check', async (c) => c.json(updater ? await updater.check() : null))
  app.post('/api/update/apply', async (c) => {
    if (!updater) return c.json({ ok: false, message: '이 서버에서는 받을 수 없습니다' }, 409)
    const r = await updater.apply()
    return r.ok ? c.json({ ok: true }) : c.json({ ok: false, message: r.reason }, 409)
  })

  app.get('/api/events', (c) =>
    streamSSE(c, async (stream) => {
      const queue: VaultEvent[] = []
      let wake: (() => void) | null = null
      const off = vault.subscribe((e) => {
        queue.push(e)
        wake?.()
      })
      liveClients++
      stream.onAbort(() => {
        liveClients--
        off()
        wake?.()
      })
      // boot: 서버가 새로 켜졌는지 화면이 알아보는 값. retry: 끊기면 1초 뒤 다시 붙는다
      await stream.writeSSE({ event: 'hello', data: JSON.stringify({ boot: BOOT }), retry: 1000 })
      while (!stream.aborted) {
        if (queue.length === 0) {
          // 30초마다 살아 있음을 알린다(연결이 끊긴 것을 화면이 알 수 있게)
          await new Promise<void>((resolve) => {
            wake = resolve
            setTimeout(resolve, 30_000)
          })
          wake = null
          if (queue.length === 0 && !stream.aborted) await stream.writeSSE({ event: 'ping', data: '{}' })
          continue
        }
        const e = queue.shift()!
        await stream.writeSSE({ event: e.kind, data: JSON.stringify(e) })
      }
    }),
  )

  // 빌드된 화면
  if (existsSync(opts.webDir)) {
    app.use('/assets/*', serveStatic({ root: opts.webDir }))
    app.use('/fonts/*', serveStatic({ root: opts.webDir }))
    // 없는 화면 파일은 404로 답한다(첫 페이지 HTML을 돌려주면 브라우저가 스크립트로 읽다가 화면이 하얘진다)
    app.get('/assets/*', (c) => c.text('not found', 404))
    app.get('/fonts/*', (c) => c.text('not found', 404))
    const index = join(opts.webDir, 'index.html')
    app.get('*', (c) => c.html(readFileSync(index, 'utf8')))
  } else {
    app.get('*', (c) => c.text('화면이 아직 빌드되지 않았습니다. ./jobvault 로 실행하면 알아서 빌드합니다.', 503))
  }

  return app
}
