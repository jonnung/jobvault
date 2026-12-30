// data/ 전체를 검사한다. 스킬이 무엇을 시켰든, 맞고 틀림은 여기서 정한다.
import { readSeenItems, SEEN_FILE } from './seenStore.ts'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { z } from 'zod'
import { collections, singles, allowedExtras, resumeFile } from '../shared/layout.ts'
import * as s from '../shared/schema/index.ts'
import { walk, formatJson } from './store.ts'
import { normalizeUrl, sameTitle } from './normalize.ts'

export type Issue = {
  level: 'error' | 'warning'
  file: string // data/ 기준 경로
  path: string // 파일 안 위치(예: sources.0.url). 파일 전체면 ''
  message: string
  hint?: string
}

type Loaded = { file: string; kind: string; data: unknown }

const REVIEW_ITEM_MAX = 200 // 회사 장단점 한 줄이 이보다 길면 원문을 옮겼을 수 있다

function zodIssues(file: string, err: z.ZodError): Issue[] {
  return err.issues.map((i) => ({
    level: 'error' as const,
    file,
    path: i.path.map(String).join('.'),
    message: i.message,
  }))
}

function parseFile(root: string, file: string): { data?: unknown; issue?: Issue; raw?: string } {
  let raw: string
  try {
    raw = readFileSync(join(root, file), 'utf8')
  } catch (e) {
    return { issue: { level: 'error', file, path: '', message: `읽지 못했습니다: ${(e as Error).message}` } }
  }
  try {
    return { data: JSON.parse(raw), raw }
  } catch (e) {
    return { issue: { level: 'error', file, path: '', message: `JSON 문법이 틀렸습니다: ${(e as Error).message}`, hint: '쉼표, 따옴표, 괄호 짝을 확인해 주세요' } }
  }
}

export type CheckOptions = { onlyFiles?: string[] }

export type CheckResult = { issues: Issue[]; checkedFiles: number; formatDrift: string[] }

export function check(root: string, opts: CheckOptions = {}): CheckResult {
  const issues: Issue[] = []
  const formatDrift: string[] = []

  if (!existsSync(root)) {
    return { issues: [{ level: 'error', file: '', path: '', message: 'data 폴더가 없습니다', hint: 'pnpm jv init 으로 만드세요' }], checkedFiles: 0, formatDrift }
  }

  const files = walk(root)
  const loaded: Loaded[] = []

  for (const file of files) {
    if (file.endsWith('/')) continue // .lock/, .history/
    if (allowedExtras.some((re) => re.test(file))) continue

    const single = singles.find((x) => x.path === file)
    const rm = resumeFile.exec(file)
    const slash = file.lastIndexOf('/')
    const dir = slash >= 0 ? file.slice(0, slash) : ''
    const name = slash >= 0 ? file.slice(slash + 1) : file
    const coll = collections.find((c) => c.dir === dir)

    let schema: z.ZodType | undefined
    let kind = ''
    let expectId: string | null = null

    if (single) {
      schema = single.schema
      kind = single.name
    } else if (rm) {
      schema = s.resume
      kind = 'resume'
      expectId = rm[1] ?? null
    } else if (coll && coll.filePattern.test(name)) {
      schema = coll.schema
      kind = coll.name
      expectId = coll.idFromFile(name)
    } else {
      issues.push({ level: 'error', file, path: '', message: '정해진 자리가 아닌 파일입니다', hint: '지우거나 정해진 폴더와 이름 규칙(J-0001.json 등)에 맞춰 옮겨 주세요' })
      continue
    }

    const parsed = parseFile(root, file)
    if (parsed.issue) {
      issues.push(parsed.issue)
      continue
    }
    const res = schema.safeParse(parsed.data)
    if (!res.success) {
      issues.push(...zodIssues(file, res.error))
      continue
    }
    if (parsed.raw !== undefined && parsed.raw !== formatJson(parsed.data)) formatDrift.push(file)
    if (expectId !== null) {
      const id = (parsed.data as { id?: unknown }).id
      if (id !== expectId) {
        issues.push({ level: 'error', file, path: 'id', message: `파일 이름(${expectId})과 안의 id(${String(id)})가 다릅니다`, hint: '둘을 같게 맞춰 주세요' })
      }
    }
    loaded.push({ file, kind, data: parsed.data })
  }

  for (const single of singles) {
    if (single.required && !files.includes(single.path)) {
      issues.push({ level: 'error', file: single.path, path: '', message: '꼭 있어야 하는 파일이 없습니다', hint: 'pnpm jv init 을 다시 실행하세요' })
    }
  }

  if (files.includes(SEEN_FILE)) {
    const { bad } = readSeenItems(root)
    if (bad.length > 0) issues.push({ level: 'warning', file: SEEN_FILE, path: '', message: `읽을 수 없는 줄이 있습니다(${bad.slice(0, 5).join(', ')}번 줄${bad.length > 5 ? ' 외' : ''})`, hint: '그 줄은 건너뜁니다. 다음에 공고를 뺄 때 파일이 다시 정리됩니다' })
  }

  issues.push(...crossChecks(root, loaded))

  const only = opts.onlyFiles
  const filtered = only && only.length > 0
    ? issues.filter((i) => only.includes(i.file) || i.file === '')
    : issues
  return { issues: filtered, checkedFiles: loaded.length, formatDrift }
}

function crossChecks(root: string, loaded: Loaded[]): Issue[] {
  const out: Issue[] = []
  const byKind = (k: string) => loaded.filter((l) => l.kind === k)
  const jobs = byKind('jobs').map((l) => ({ file: l.file, d: l.data as s.Job }))
  const companies = byKind('companies').map((l) => ({ file: l.file, d: l.data as s.Company }))
  const apps = byKind('applications').map((l) => ({ file: l.file, d: l.data as s.Application }))
  const resumes = byKind('resume').map((l) => l.data as { id: string; file: string | null })
  const resumeIds = new Set(resumes.map((r) => r.id))
  const companyIds = new Set(companies.map((c) => c.d.id))
  const jobIds = new Set(jobs.map((j) => j.d.id))
  const mergedOf = new Map(jobs.map((j) => [j.d.id, j.d.mergedInto]))

  for (const r of byKind('resume')) {
    const d = r.data as { id: string; file: string | null }
    if (d.file && !existsSync(join(root, 'resumes', d.id, d.file))) {
      out.push({ level: 'error', file: r.file, path: 'file', message: `이력서 파일 ${d.file}이 폴더에 없습니다` })
    }
  }

  // 기본 이력서는 하나다
  const sources = byKind('resume').filter((r) => (r.data as z.infer<typeof s.resume>).isSource === true)
  const [first, second] = sources
  if (first && second) {
    out.push({ level: 'error', file: second.file, path: 'isSource', message: '기본 이력서가 둘 이상입니다', hint: `${first.file}과(와) ${second.file} 중 하나만 기본으로 남기세요` })
  }

  // 공고
  const urlOwner = new Map<string, string>()
  for (const { file, d } of jobs) {
    if (!companyIds.has(d.companyId)) {
      out.push({ level: 'error', file, path: 'companyId', message: `회사 ${d.companyId}의 파일(companies/${d.companyId}.json)이 없습니다`, hint: 'pnpm jv company upsert 로 회사를 먼저 만드세요' })
    }
    if (d.mergedInto !== null) {
      const target = d.mergedInto
      if (target === d.id) {
        out.push({ level: 'error', file, path: 'mergedInto', message: '공고가 자기 자신에게 합쳐져 있습니다', hint: `pnpm jv job set ${d.id} 로 mergedInto를 null로 되돌려 주세요` })
      } else if (!jobIds.has(target)) {
        out.push({ level: 'error', file, path: 'mergedInto', message: `합쳐진 대상 공고 ${target}가 없습니다` })
      } else if (mergedOf.get(target) != null) {
        out.push({ level: 'error', file, path: 'mergedInto', message: `합쳐진 대상 공고 ${target}도 ${mergedOf.get(target)}에 합쳐져 있습니다(합치기 사슬)`, hint: `mergedInto를 ${mergedOf.get(target)}로 바꿔 주세요` })
      }
      continue // 흡수된 공고는 중복 검사에서 뺀다
    }
    for (const dup of d.possibleDuplicateOf) {
      if (dup === d.id) out.push({ level: 'error', file, path: 'possibleDuplicateOf', message: '중복 후보에 자기 자신이 들어 있습니다' })
      else if (!jobIds.has(dup)) out.push({ level: 'error', file, path: 'possibleDuplicateOf', message: `중복 후보 공고 ${dup}가 없습니다` })
      else if (mergedOf.get(dup) != null) out.push({ level: 'warning', file, path: 'possibleDuplicateOf', message: `중복 후보 공고 ${dup}는 이미 ${mergedOf.get(dup)}에 합쳐졌습니다`, hint: `pnpm jv job set ${d.id} 로 possibleDuplicateOf의 ${dup}를 ${mergedOf.get(dup)}로 바꾸거나 빼 주세요` })
    }
    const seenHere = new Set<string>()
    d.sources.forEach((src, i) => {
      const key = normalizeUrl(src.url)
      if (seenHere.has(key)) out.push({ level: 'error', file, path: `sources.${i}.url`, message: '같은 출처 주소가 이 공고에 두 번 있습니다' })
      seenHere.add(key)
      const owner = urlOwner.get(key)
      if (owner && owner !== d.id) {
        out.push({ level: 'error', file, path: `sources.${i}.url`, message: `같은 원문 주소가 공고 ${owner}에도 있습니다`, hint: `pnpm jv job merge ${owner} ${d.id} 로 합치세요` })
      } else {
        urlOwner.set(key, d.id)
      }
    })
    if (d.deadline.rolling && d.deadline.date !== null) {
      out.push({ level: 'warning', file, path: 'deadline', message: '상시 채용인데 마감일도 적혀 있습니다' })
    }
    if (d.experience.min !== null && d.experience.max !== null && d.experience.min > d.experience.max) {
      out.push({ level: 'error', file, path: 'experience', message: '경력 최소가 최대보다 큽니다' })
    }
  }

  // 같은 회사, 같은 직무명인데 따로 있는 공고
  const live = jobs.filter((j) => j.d.mergedInto === null)
  for (let i = 0; i < live.length; i++) {
    for (let k = i + 1; k < live.length; k++) {
      const a = live[i]!
      const b = live[k]!
      if (a.d.companyId !== b.d.companyId) continue
      if (!sameTitle(a.d.title, b.d.title, companies.find((c) => c.d.id === a.d.companyId)?.d.name ?? '')) continue
      const known = a.d.possibleDuplicateOf.includes(b.d.id) || b.d.possibleDuplicateOf.includes(a.d.id)
      if (!known) {
        out.push({ level: 'warning', file: b.file, path: 'title', message: `같은 회사의 같은 직무명 공고 ${a.d.id}가 따로 있습니다`, hint: `같은 공고면 pnpm jv job merge ${a.d.id} ${b.d.id}` })
      }
    }
  }

  // 회사
  for (const { file, d } of companies) {
    for (const key of ['pros', 'cons'] as const) {
      d[key].forEach((line, i) => {
        if (line.length > REVIEW_ITEM_MAX) {
          out.push({ level: 'warning', file, path: `${key}.${i}`, message: `한 줄이 ${line.length}자로 깁니다. 리뷰 원문을 옮기지 않고 요약해 주세요` })
        }
      })
    }
  }

  // 지원
  for (const { file, d } of apps) {
    if (!companyIds.has(d.companyId)) out.push({ level: 'error', file, path: 'companyId', message: `회사 ${d.companyId}의 파일이 없습니다` })
    if (d.jobId !== null && !jobIds.has(d.jobId)) out.push({ level: 'error', file, path: 'jobId', message: `공고 ${d.jobId}가 없습니다` })
    if (d.stage !== 'preparing' && d.appliedAt === null) {
      out.push({ level: 'error', file, path: 'appliedAt', message: '지원한 뒤 단계인데 지원일이 없습니다' })
    }
    if (d.stage === 'closed' && d.result === null) {
      out.push({ level: 'error', file, path: 'result', message: '끝난 지원인데 결과가 없습니다', hint: '탈락, 철회, 오퍼 수락 등 결과를 적어 주세요' })
    }
    if (d.stage !== 'closed' && d.result !== null && d.result.outcome !== 'offer-accepted') {
      out.push({ level: 'error', file, path: 'stage', message: '결과가 적혀 있는데 단계가 끝남(closed)이 아닙니다' })
    }
    d.documents.forEach((doc, i) => {
      if (doc.resumeId !== null && !resumeIds.has(doc.resumeId)) {
        out.push({ level: 'error', file, path: `documents.${i}.resumeId`, message: `이력서 ${doc.resumeId}가 없습니다` })
      }
      if (doc.file !== null && !existsSync(join(root, 'applications', d.id, doc.file))) {
        out.push({ level: 'error', file, path: `documents.${i}.file`, message: `낸 서류 사본 ${doc.file}이 applications/${d.id}/ 폴더에 없습니다` })
      }
      if (doc.kind === 'resume' && doc.file === null) {
        out.push({ level: 'warning', file, path: `documents.${i}.file`, message: '낸 이력서의 사본 파일이 없습니다. 나중에 이력서를 고치면 그때 낸 내용을 알 수 없습니다' })
      }
    })
  }

  return out
}
