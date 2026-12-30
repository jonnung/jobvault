import { lookup } from 'node:dns/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import ipaddr from 'ipaddr.js'

export class PostingError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export const login = () => new PostingError('login-required', '로그인이 필요한 페이지입니다. 공개 공고 링크를 사용해 주세요.')
export const unreadable = () => new PostingError('unreadable', '회사명, 공고명 또는 본문을 읽지 못했습니다. 상세 페이지를 확인해 주세요.')
const blocked = () => new PostingError('blocked', '공개 HTTP(S) 주소만 허용합니다. 비공개 주소로의 이동은 차단됩니다.')

function isPublic(address: string) {
  const ip = ipaddr.parse(address)
  if (ip.range() !== 'unicast' || address === '168.63.129.16') return false
  if (ip.kind() === 'ipv4') return true
  // 현재 전역 유니캐스트 대역만 허용하고 특수 목적/문서용 대역은 제외한다.
  return (ip.toByteArray()[0]! & 0xe0) === 0x20
}

function hostname(url: URL) {
  return url.hostname.replace(/^\[|\]$/g, '')
}

function postingUrl(value: string, base?: URL) {
  const url = URL.parse(value, base)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\s\\]/.test(value)) throw blocked()
  const host = hostname(url).replace(/\.$/, '')
  if (ipaddr.isValid(host) ? !isPublic(host) : !host.includes('.') || /(^|\.)(localhost|local|internal|home\.arpa)$/.test(host)) throw blocked()
  if (/\/(login|sign-?in)(\/|$)/i.test(url.pathname)) throw login()
  return url
}

type Reply = { status: number; location?: string; html: string }

// 검증한 IP 한 개로 연결을 고정한다. Host와 TLS 인증서 검사는 원래 호스트 이름을 쓴다.
async function request(url: URL, address: string, signal: AbortSignal): Promise<Reply> {
  const family = ipaddr.IPv4.isValid(address) ? 4 : 6
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  return new Promise((resolve, reject) => {
    const req = get(url, {
      signal, family, agent: false, lookup: (_, __, done) => done(null, address, family),
      headers: { Accept: 'text/html', 'Accept-Encoding': 'identity' },
    }, (res) => {
      const status = res.statusCode ?? 0
      res.on('error', reject)
      if (status !== 200) {
        resolve({ status, location: res.headers.location, html: '' })
        res.destroy()
        return
      }
      const type = res.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
      if (type && !['text/html', 'application/xhtml+xml', 'text/plain'].includes(type)) {
        reject(new PostingError('unsupported', '웹에서 읽을 수 있는 채용 공고 상세 링크를 넣어 주세요.'))
        res.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 3_000_000) res.destroy(unreadable())
        else chunks.push(chunk)
      })
      res.on('end', () => {
        const charset = /charset=["']?([\w-]+)/i.exec(res.headers['content-type'] ?? '')?.[1]
        const bytes = Buffer.concat(chunks)
        let html: string
        try { html = new TextDecoder(charset).decode(bytes) } catch { html = bytes.toString() }
        resolve({ status, html })
      })
    })
    req.on('error', reject)
  })
}

export async function fetchPosting(value: string, send = request,
  resolve = (host: string) => lookup(host, { all: true })) {
  const original = postingUrl(value)
  let url = original
  const signal = AbortSignal.timeout(12_000)
  try {
    for (let i = 0; i <= 4; i++) {
      const ips = await resolve(hostname(url))
      if (!ips.length || ips.some(({ address }) => !isPublic(address))) throw blocked()
      const response = await send(url, (ips.find(ip => ip.family === 4) ?? ips[0]!).address, signal)
      if ([301, 302, 303, 307, 308].includes(response.status) && response.location) {
        url = postingUrl(response.location, url)
        continue
      }
      if (response.status === 401) throw login()
      if ([403, 429].includes(response.status)) throw new PostingError('access-denied', '사이트에서 접근을 차단했습니다.')
      if (response.status !== 200) throw unreadable()
      return { html: response.html, original, url }
    }
    throw unreadable()
  } catch (e) {
    if (e instanceof PostingError) throw e
    throw unreadable()
  }
}

