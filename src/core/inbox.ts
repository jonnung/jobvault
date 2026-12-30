// 수집기가 읽어 둔 공고 상세의 대기열(data/inbox/<스킬>-<공고 번호>.json).
// 실행과 묶지 않는다. 실행이 실패하거나 멈춰도 남아 있다가, 에이전트가 jv job add(더함)나 jv seen add(뺌)로 판단하면 지워진다
import { existsSync, readdirSync, rmSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { abs, readJson } from './store.ts'
import { normalizeUrl } from './normalize.ts'

export type InboxItem = { file: string; skill: string; site: string; url: string; title: string; collectedAt: string }

// 병렬 수집기의 반올림 합이 실행 상한을 넘지 않도록 한다. read.ts 소스는 뒤에서 남은 몫을 쓴다.
export function collectionLimits(room: number, perSite: number, collectors: number, manual: number): number[] {
  const total = collectors + manual
  return Array.from({ length: collectors }, (_, i) => Math.min(perSite, Math.floor(room / total) + (i < room % total ? 1 : 0)))
}

export function inboxDir(root: string): string {
  return abs(root, 'inbox')
}

// 수집기가 쓴 파일이라 모양을 믿지 않는다. 읽는 칸만 느슨하게 확인하고, 모르는 칸은 그대로 둔다
const looseText = z.string().optional().catch(undefined)
const inboxFile = z.looseObject({
  skill: looseText,
  site: looseText,
  collectedAt: looseText,
  listItem: z.looseObject({ url: looseText, title: looseText }).optional().catch(undefined),
  detail: z.looseObject({ title: looseText }).nullable().optional().catch(undefined),
})

// 대기열 파일 하나를 읽는다. 깨졌으면(JSON 문법, 모양) 경고를 남기고 null. 파일 하나 때문에 대기열 전체가 멈추지 않게 한다
function readInboxFile(dir: string, f: string): z.infer<typeof inboxFile> | null {
  let raw: unknown
  try {
    raw = readJson(join(dir, f))
  } catch (e) {
    console.warn(`대기열 파일 inbox/${f}을 읽지 못해 건너뜁니다: ${(e as Error).message}`)
    return null
  }
  const r = inboxFile.safeParse(raw)
  if (!r.success) {
    console.warn(`대기열 파일 inbox/${f}의 모양이 틀려 건너뜁니다`)
    return null
  }
  return r.data
}

export function listInbox(root: string): InboxItem[] {
  const dir = inboxDir(root)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json') && statSync(join(dir, f)).isFile())
    .flatMap((f) => {
      const d = readInboxFile(dir, f)
      if (d === null) return []
      return [{ file: `inbox/${f}`, skill: d.skill ?? '', site: d.site ?? '', url: d.listItem?.url ?? '', title: d.detail?.title ?? d.listItem?.title ?? '', collectedAt: d.collectedAt ?? '' }]
    })
    .filter((x) => x.url)
}

export function inboxKeys(root: string): Set<string> {
  return new Set(listInbox(root).map((x) => normalizeUrl(x.url)))
}

export function writeInbox(root: string, name: string, body: unknown): string {
  mkdirSync(inboxDir(root), { recursive: true })
  writeFileSync(join(inboxDir(root), name), JSON.stringify(body, null, 2) + '\n')
  return `inbox/${name}`
}

// 대기열에 수집기가 읽어 둔 상세(공고를 더할 때 첫 지문을 남기려고 쓴다)
export function inboxDetail(root: string, url: string): { detail: Record<string, unknown>; collectedAt: string } | null {
  const key = normalizeUrl(url)
  const it = listInbox(root).find((x) => normalizeUrl(x.url) === key)
  if (!it) return null
  const d = readInboxFile(inboxDir(root), it.file.slice('inbox/'.length))
  if (!d?.detail || d.detail.ok === false) return null
  return { detail: d.detail, collectedAt: d.collectedAt ?? '' }
}

// 판단이 끝난 공고를 대기열에서 지운다(같은 주소면 꼴이 달라도)
export function removeFromInbox(root: string, url: string): void {
  const key = normalizeUrl(url)
  for (const it of listInbox(root)) if (normalizeUrl(it.url) === key) rmSync(abs(root, it.file), { force: true })
}

// 예전 판(실행마다 폴더를 만들던 때)의 남은 폴더를 지운다
export function removeLegacyInboxDirs(root: string): void {
  const dir = inboxDir(root)
  if (!existsSync(dir)) return
  for (const f of readdirSync(dir)) if (/^RUN-/.test(f) && statSync(join(dir, f)).isDirectory()) rmSync(join(dir, f), { recursive: true, force: true })
}
