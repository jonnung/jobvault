// data/를 읽어 메모리에 들고 있다가, 파일이 바뀌면 그 파일만 다시 읽어 알린다.
// 규격에 안 맞는 파일은 화면에 올리지 않고 마지막으로 맞았던 내용을 유지한다.
import { statSync, existsSync, readFileSync, watch, mkdirSync, writeFileSync, readdirSync, rmSync, type FSWatcher } from 'node:fs'
import { join, sep } from 'node:path'
import type { z } from 'zod'
import { collections, singles, resumeFile } from '../shared/layout.ts'
import * as s from '../shared/schema/index.ts'
import { check, type Issue } from '../core/check.ts'
import { walk } from '../core/store.ts'

export type DocKey = { collection: string; id: string }

export type VaultEvent =
  | { kind: 'upsert'; collection: string; id: string; doc: unknown }
  | { kind: 'remove'; collection: string; id: string }
  | { kind: 'issues'; issues: Issue[] }

type Located = DocKey & { schema: z.ZodType }

const NO_CHECK = [/^runs\/RUN-\d{8}-\d{6}(-\d+)?\.log$/, /^inbox\/[^/]+\.json$/, /(^|\/)\.DS_Store$/]

// data/ 기준 경로 → 어느 묶음의 무슨 id인지
export function locate(rel: string): Located | null {
  const single = singles.find((x) => x.path === rel)
  if (single) return { collection: 'singles', id: single.name, schema: single.schema }
  const rm = resumeFile.exec(rel)
  if (rm?.[1]) return { collection: 'resumes', id: rm[1], schema: s.resume }
  const slash = rel.lastIndexOf('/')
  if (slash < 0) return null
  const dir = rel.slice(0, slash)
  const name = rel.slice(slash + 1)
  const c = collections.find((x) => x.dir === dir)
  if (!c || !c.filePattern.test(name)) return null
  const id = c.idFromFile(name)
  return id ? { collection: c.name, id, schema: c.schema } : null
}

export class Vault {
  readonly root: string
  private docs = new Map<string, Map<string, unknown>>()
  private issues: Issue[] = []
  private polling: NodeJS.Timeout | null = null
  private watcher: FSWatcher | null = null
  private listeners = new Set<(e: VaultEvent) => void>()
  private pending = new Map<string, NodeJS.Timeout>()
  private issuesTimer: NodeJS.Timeout | null = null

  constructor(root: string) {
    this.root = root
  }

  load(): void {
    this.docs.clear()
    for (const rel of walk(this.root)) {
      if (rel.endsWith('/')) continue
      this.readOne(rel)
    }
    this.issues = check(this.root).issues
  }

  snapshot() {
    const pick = (c: string) => Object.fromEntries(this.docs.get(c) ?? new Map())
    return {
      root: this.root,
      jobs: pick('jobs'),
      companies: pick('companies'),
      applications: pick('applications'),
      runs: pick('runs'),
      resumes: pick('resumes'),
      singles: pick('singles'),
      issues: this.issues,
    }
  }

  get(collection: string, id: string): unknown {
    return this.docs.get(collection)?.get(id)
  }

  subscribe(fn: (e: VaultEvent) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(e: VaultEvent) {
    for (const fn of this.listeners) fn(e)
  }

  // 맞으면 메모리를 바꾸고 true. 틀리면 그대로 두고 false
  private readOne(rel: string): { changed: boolean; removed?: boolean; key?: DocKey; doc?: unknown } {
    const loc = locate(rel)
    if (!loc) return { changed: false }
    const path = join(this.root, rel)
    const bucket = this.docs.get(loc.collection) ?? new Map<string, unknown>()
    this.docs.set(loc.collection, bucket)
    if (!existsSync(path)) {
      const had = bucket.delete(loc.id)
      return { changed: had, removed: true, key: loc }
    }
    let data: unknown
    try {
      data = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      return { changed: false } // 쓰는 중이거나 깨진 파일: 마지막 맞은 내용을 유지
    }
    const r = loc.schema.safeParse(data)
    if (!r.success) return { changed: false }
    const prev = bucket.get(loc.id)
    if (prev !== undefined && JSON.stringify(prev) !== JSON.stringify(r.data)) this.keepHistory(rel, prev)
    bucket.set(loc.id, r.data)
    return { changed: true, key: loc, doc: r.data }
  }

  // 바뀌기 전 판을 .history/<경로>/<시각>.json 으로 남긴다(파일마다 최근 20개)
  private keepHistory(rel: string, prev: unknown) {
    try {
      const dir = join(this.root, '.history', rel)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(prev, null, 2) + '\n')
      const old = readdirSync(dir).sort()
      for (const f of old.slice(0, Math.max(0, old.length - 20))) rmSync(join(dir, f), { force: true })
    } catch {
      // 이전 판을 남기지 못해도 화면 갱신은 계속한다
    }
  }

  startWatching(): void {
    if (this.watcher || this.polling || !existsSync(this.root)) return
    const changed = (filename: string | null) => {
      if (!filename) return
      const rel = filename.split(sep).join('/')
      if (rel.startsWith('.lock') || rel.startsWith('.history') || rel.endsWith('.tmp')) return
      // 같은 파일의 연속 알림은 하나로 묶는다(임시 파일 쓰기와 이름 바꾸기)
      const prev = this.pending.get(rel)
      if (prev) clearTimeout(prev)
      this.pending.set(rel, setTimeout(() => {
        this.pending.delete(rel)
        this.onFileChanged(rel)
      }, 80))
    }
    // macOS의 파일 감시 한도에 걸려도 등록 직후 화면이 갱신되어야 한다.
    const fallback = (error: NodeJS.ErrnoException) => {
      if (!['EMFILE', 'ENFILE', 'ENOSPC'].includes(error.code ?? '')) throw error
      this.watcher?.close()
      this.watcher = null
      if (this.polling) return
      console.warn('파일 감시 한도에 도달해 2초마다 변경을 확인합니다.', error.code)
      let previous = new Map<string, string>()
      const poll = () => {
        const next = new Map<string, string>()
        try {
          for (const rel of walk(this.root)) {
            if (rel.endsWith('/') || rel.endsWith('.tmp') || NO_CHECK.some(re => re.test(rel))) continue
            const stat = statSync(join(this.root, rel))
            next.set(rel, `${stat.ino}/${stat.mtimeMs}/${stat.size}`)
          }
        } catch { return } // 파일 이동 중이면 다음 주기에 확인
        for (const [rel, stamp] of next) if (previous.get(rel) !== stamp) changed(rel)
        for (const rel of previous.keys()) if (!next.has(rel)) changed(rel)
        previous = next
      }
      poll()
      this.polling = setInterval(poll, 2000).unref()
    }
    try {
      this.watcher = watch(this.root, { recursive: true }, (_event, filename) => changed(filename))
      this.watcher.on('error', fallback)
    } catch (error) { fallback(error as NodeJS.ErrnoException) }
  }

  stop(): void {
    if (this.polling) clearInterval(this.polling)
    this.polling = null
    this.watcher?.close()
    this.watcher = null
  }

  private onFileChanged(rel: string) {
    const r = this.readOne(rel)
    if (r.changed && r.key) {
      if (r.removed) this.emit({ kind: 'remove', collection: r.key.collection, id: r.key.id })
      else this.emit({ kind: 'upsert', collection: r.key.collection, id: r.key.id, doc: r.doc })
    }
    // 검사 결과에 영향이 없는 파일(실행 로그, 수집 대기열)이 바뀐 것은 다시 검사하지 않는다.
    // 에이전트 실행 중에는 runs/<id>.log 가 쉬지 않고 늘어난다. 이력서 원본과 낸 서류는 「파일이 없다」 검사에 걸리므로 거르지 않는다
    if (!r.key && NO_CHECK.some((re) => re.test(rel))) return
    // 검사는 조금 모았다가 한 번에(조사 중에는 파일이 연달아 바뀐다)
    if (this.issuesTimer) clearTimeout(this.issuesTimer)
    this.issuesTimer = setTimeout(() => {
      const next = check(this.root).issues
      // 목록이 그대로면 화면에 보내지 않는다(조사 중에는 파일이 수백 번 바뀌지만 오류는 대개 그대로다)
      if (JSON.stringify(next) === JSON.stringify(this.issues)) return
      this.issues = next
      this.emit({ kind: 'issues', issues: next })
    }, 300)
  }
}
