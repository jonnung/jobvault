// 회사 조사 파이프라인(docs/model-mode.md §3.7). 회사 소스 하나(블라인드·잡플래닛·공개 정보)로 글을 모으고 소스 기록을 남긴다.
// 이 회사 모든 소스 기록이 모이면 판정을 합쳐(upsertCompany) 다시 쓴다.
// 스크립트 실행(run)·로그인 확인(checkLogin)·페이지 읽기(fetchPage)는 deps 로 바꿀 수 있다(시험에서 가짜로 바꾼다).
import { readdirSync } from 'node:fs'
import type * as s from '../../../shared/schema/index.ts'
import { z } from 'zod'
import * as ops from '../../../core/ops.ts'
import { abs, readJson } from '../../../core/store.ts'
import { listSkills, type SkillInfo } from '../../../core/skills.ts'
import type { CompanyTodo } from '../../../core/todo.ts'
import { skillScript } from '../../healApproval.ts'
import { checkLogin } from '../../runner.ts'
import { ModelError } from '../client.ts'
import { COMMON_RULES, clip, skillSection } from '../prompts.ts'
import { type ScriptRunner, runScript } from '../scripts.ts'
import { type StageCtx, forEachItem, step } from '../stages.ts'

export type ResearchDeps = {
  run?: ScriptRunner
  checkLogin?: (skill: SkillInfo, repoRoot: string) => 'ok' | 'login_required' | 'unknown'
  fetchPage?: (url: string, signal: AbortSignal) => Promise<string | null>
}

export type ResearchStatus = 'ok' | 'not-found' | 'login-required' | 'failed'

const READING_SCRIPT_TIMEOUT_MS = 180_000 // read.ts 3분 상한(블라인드·잡플래닛 검색/페이지)
const HOMEPAGE_TIMEOUT_MS = 10_000
const HOMEPAGE_MAX_BYTES = 1024 * 1024 // 1MB 상한
const PAGE_CLIP = 20_000 // 웹에서 읽은 글은 부분마다 clip

// 링크 고르기(company-blind·company-jobplanet 의 --search 결과): 서버가 links 안에 있을 때만 쓴다
const linkPickOutput = z.strictObject({ url: z.string().nullable() })

// 소스 하나의 메모: 링크 고르기와 같은 출력 모양을 쓴다(웹에서 읽은 글 → 판정 재료)
const noteOutput = z.strictObject({ status: z.enum(['ok', 'not-found']), note: z.string() })

// 판정 합치기(mergeCompany)의 출력. 서버가 채울 수 있는 값(id, 출처, 시각, 좌표)은 묻지 않는다
const mergeOutput = z.strictObject({
  summary: z.string(),
  industry: z.array(z.string()),
  size: z.strictObject({ employees: z.int().nullable(), asOf: z.string().nullable() }),
  funding: z.string().nullable(),
  founded: z.int().nullable(),
  addressText: z.string().nullable(),
  homepage: z.string().nullable(),
  verdicts: z.strictObject({
    growth: z.strictObject({ value: z.enum(['good', 'ok', 'weak', 'unknown']), why: z.string(), sourceUrls: z.array(z.string()) }),
    reputation: z.strictObject({ value: z.enum(['good', 'ok', 'weak', 'unknown']), why: z.string(), sourceUrls: z.array(z.string()) }),
    benefits: z.strictObject({ value: z.enum(['good', 'ok', 'weak', 'unknown']), why: z.string(), sourceUrls: z.array(z.string()) }),
  }),
  benefits: z.array(z.string()),
  pros: z.array(z.string()),
  cons: z.array(z.string()),
  askInInterview: z.array(z.string()),
  newSources: z.array(z.strictObject({ title: z.string(), url: z.string(), skill: z.string() })),
})

// http(s) 주소만 남긴다. 읽지 못하는 값은 버린다
function httpUrls(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const u of list) {
    if (typeof u !== 'string') continue
    try {
      const parsed = new URL(u)
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') out.push(parsed.toString())
    } catch {
      // 주소가 아닌 값은 버린다
    }
  }
  return out
}

// HTML 에서 script·style 을 걷고 태그를 없앤 뒤 글만 남긴다(homepage 첫 쪽 읽기용)
function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// 기본 페이지 읽기: fetch 10초 상한, 본문 1MB 상한. 실패하면 null
const defaultFetchPage: NonNullable<ResearchDeps['fetchPage']> = async (url, signal) => {
  const timer = new AbortController()
  const onAbort = () => timer.abort()
  if (signal.aborted) timer.abort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const t = setTimeout(() => timer.abort(), HOMEPAGE_TIMEOUT_MS)
  try {
    const res = await fetch(url, { signal: timer.signal, redirect: 'follow' })
    if (!res.ok) return null
    const reader = res.body?.getReader()
    if (!reader) return null
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > HOMEPAGE_MAX_BYTES) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
    const buf = new Uint8Array(total)
    let at = 0
    for (const c of chunks) {
      buf.set(c, at)
      at += c.byteLength
    }
    const charset = /charset=["']?([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1] ?? 'utf-8'
    const text = new TextDecoder(charset).decode(buf)
    return htmlToText(text)
  } catch {
    return null
  } finally {
    clearTimeout(t)
    signal.removeEventListener('abort', onAbort)
  }
}

// 스킬 needs 에 login 이 있고 로그인 확인이 필요하면 login_required. 그 밖에는 null
async function loginRequired(ctx: StageCtx, skill: string, info: SkillInfo | undefined, deps: ResearchDeps): Promise<boolean> {
  if (!info?.needs.includes('login')) return false
  const check = deps.checkLogin ?? checkLogin
  if (!check) return false
  return check(info, ctx.repoRoot) === 'login_required'
}

// read.ts --search 결과에서 links 의 회사 페이지 주소를 고르는 모델 호출. 서버는 고른 url 이 links 안에 있을 때만 쓴다
async function pickCompanyUrl(ctx: StageCtx, skill: string, name: string, searchJson: unknown): Promise<string | null> {
  const system = [COMMON_RULES, skillSection(ctx.repoRoot, skill, '순서')].join('\n\n')
  const user = [`회사 이름: ${name}`, `### 검색 결과\n${clip(JSON.stringify(searchJson), 12000)}`, 'links 안의 회사 페이지 주소를 하나 고른다. 없으면 null.'].join('\n\n')
  const out = await ctx.client.callJson({
    label: `링크 고르기 ${skill} ${name}`,
    system,
    user,
    schema: linkPickOutput,
    schemaName: 'link_pick_output',
    maxTokens: 1000,
    signal: ctx.signal,
  })
  if (out.url === null) return null
  const links: string[] = []
  const collect = (v: unknown) => {
    if (typeof v === 'string') links.push(v)
    else if (Array.isArray(v)) v.forEach(collect)
    else if (v && typeof v === 'object') Object.values(v).forEach(collect)
  }
  collect(searchJson)
  return links.includes(out.url) ? out.url : null
}

// 웹에서 읽은 글(페이지 JSON·homepage 글) → 소스 메모. 링크 고르기와 같은 system, 자료만 user 로 준다
async function readNote(ctx: StageCtx, system: string, name: string, page: unknown): Promise<z.infer<typeof noteOutput>> {
  const user = [`회사 이름: ${name}`, `### 읽은 글\n${clip(JSON.stringify(page), PAGE_CLIP)}`].join('\n\n')
  return ctx.client.callJson({
    label: `메모 ${name}`,
    system,
    user,
    schema: noteOutput,
    schemaName: 'company_note_output',
    maxTokens: 2000,
    signal: ctx.signal,
  })
}

// company-public 의 메모 호출. 웹 조사의 결과 글과 주소, 혹은 homepage 첫 쪽을 자료로 준다
async function publicNote(ctx: StageCtx, system: string, name: string, material: { text?: string; urls?: string[] }): Promise<z.infer<typeof noteOutput>> {
  const out = await readNote(ctx, system, name, material)
  const srcs = httpUrls(material.urls)
  out.note = srcs.length === 0 ? out.note.trim() : `${out.note.trim()}\n출처: ${srcs.join(', ')}`
  return out
}

// company-blind·company-jobplanet: 검색 → 링크 고르기 → 페이지 읽기 → 메모
async function researchViaScript(ctx: StageCtx, todo: CompanyTodo, deps: ResearchDeps): Promise<ResearchStatus> {
  const run = deps.run ?? runScript
  const file = skillScript(ctx.repoRoot, todo.skill, 'scripts/read.ts')
  if (file === null) {
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: 'failed', note: '읽기 스크립트가 없습니다' }, ctx.actor)
    return 'failed'
  }
  const search = await run(file, ['--search', todo.name], { cwd: ctx.repoRoot, timeoutMs: READING_SCRIPT_TIMEOUT_MS, signal: ctx.signal })
  if (search.json === null || (typeof search.json === 'object' && search.json !== null && 'ok' in search.json && (search.json as Record<string, unknown>).ok === false)) {
    const obj = typeof search.json === 'object' && search.json !== null ? search.json as Record<string, unknown> : {}
    const status = obj.status === 'login_required' ? 'login-required' : 'failed'
    const note = typeof obj.message === 'string' ? obj.message : ''
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status, note }, ctx.actor)
    return status
  }
  const url = await pickCompanyUrl(ctx, todo.skill, todo.name, search.json)
  if (url === null) {
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: 'not-found', note: '' }, ctx.actor)
    return 'not-found'
  }
  const page = await run(file, ['--url', url], { cwd: ctx.repoRoot, timeoutMs: READING_SCRIPT_TIMEOUT_MS, signal: ctx.signal })
  if (page.json === null || (typeof page.json === 'object' && page.json !== null && 'ok' in page.json && (page.json as Record<string, unknown>).ok === false)) {
    const obj = typeof page.json === 'object' && page.json !== null ? page.json as Record<string, unknown> : {}
    const status = obj.status === 'login_required' ? 'login-required' : 'failed'
    const note = typeof obj.message === 'string' ? obj.message : ''
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status, note }, ctx.actor)
    return status
  }
  const system = [COMMON_RULES, skillSection(ctx.repoRoot, todo.skill, '순서'), skillSection(ctx.repoRoot, 'research-company', '웹에서 읽은 글')].join('\n\n')
  const note = await readNote(ctx, system, todo.name, page.json)
  ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: note.status, note: note.note }, ctx.actor)
  return note.status
}

// 이 회사 공고들의 제목·근무지·요약(복지·근무지 관련 자료). company-public 에 준다
function companyJobs(root: string, companyId: string): { title: string; location: string; summary: string }[] {
  const dir = abs(root, 'jobs')
  const out: { title: string; location: string; summary: string }[] = []
  try {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.json')) continue
      const job = readJson(abs(dir, file)) as { companyId?: unknown; title?: unknown; location?: { text?: unknown }; summary?: unknown }
      if (job.companyId !== companyId) continue
      out.push({
        title: typeof job.title === 'string' ? job.title : '',
        location: typeof job.location?.text === 'string' ? job.location.text : '',
        summary: typeof job.summary === 'string' ? job.summary : '',
      })
    }
  } catch {
    // jobs/ 가 없거나 깨진 공고는 건너뛴다
  }
  return out
}

// company-public: 웹 조사 도구(Anthropic) → 그 글과 url 로 메모. 없으면 homepage 첫 쪽을 읽어 같은 메모 호출. 둘 다 못하면 not-found
async function researchPublic(ctx: StageCtx, todo: CompanyTodo, deps: ResearchDeps): Promise<ResearchStatus> {
  const system = [COMMON_RULES, skillSection(ctx.repoRoot, 'company-public', '찾는 것과 찾는 곳'), skillSection(ctx.repoRoot, 'company-public', '돌려줄 메모')].join('\n\n')
  const name = todo.name
  const jobs = companyJobs(ctx.root, todo.id)
  const web = ctx.client.webResearch
  if (typeof web === 'function') {
    const res = await web({
      system,
      user: [`회사 이름: ${name}`, `### 이 회사 공고들\n${clip(JSON.stringify(jobs), 12000)}`, '공개 정보로 하는 일, 규모, 성장성, 주소를 조사해 메모를 남긴다.'].join('\n\n'),
      maxTokens: 4000,
      signal: ctx.signal,
    })
    const note = await publicNote(ctx, system, name, { text: res.text, urls: res.urls })
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: note.status, note: note.note }, ctx.actor)
    return note.status
  }
  const company = readJson(abs(ctx.root, `companies/${todo.id}.json`)) as { homepage?: unknown }
  const homepage = typeof company.homepage === 'string' ? company.homepage : null
  const fetchPage = deps.fetchPage ?? defaultFetchPage
  if (homepage === null || !homepage.startsWith('https://')) {
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: 'not-found', note: '모델 실행(로컬·OpenAI)은 웹 검색을 하지 못해 공개 정보를 읽지 못함' }, ctx.actor)
    return 'not-found'
  }
  const text = await fetchPage(homepage, ctx.signal)
  if (text === null) {
    ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: 'not-found', note: '모델 실행(로컬·OpenAI)은 웹 검색을 하지 못해 공개 정보를 읽지 못함' }, ctx.actor)
    return 'not-found'
  }
  const note = await publicNote(ctx, system, name, { text, urls: [homepage] })
  ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: note.status, note: note.note }, ctx.actor)
  return note.status
}

// 회사 소스 하나를 조사한다. 스크립트·호출 예외는 status failed 로 남기고 예외를 다시 던진다(forEachItem 이 센다).
// ModelError kind 'aborted' 는 기록하지 않고 던진다
export async function researchCompany(ctx: StageCtx, todo: CompanyTodo, deps?: ResearchDeps): Promise<ResearchStatus> {
  const d: ResearchDeps = deps ?? {}
  const info = listSkills(ctx.repoRoot).find((s) => s.name === todo.skill)
  const status = async (): Promise<ResearchStatus> => {
    if (await loginRequired(ctx, todo.skill, info, d)) {
      ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: 'login-required', note: '' }, ctx.actor)
      return 'login-required'
    }
    if (todo.skill === 'company-public') return researchPublic(ctx, todo, d)
    return researchViaScript(ctx, todo, d)
  }
  try {
    return await status()
  } catch (e) {
    if (e instanceof ModelError && e.kind === 'aborted') throw e
    try {
      ops.setCompanyResearch(ctx.root, todo.id, todo.skill, { status: 'failed', note: e instanceof Error ? e.message : String(e) }, ctx.actor)
    } catch {
      // 기록 실패는 삼킨다(예외를 다시 던진다)
    }
    throw e
  }
}

// 회사 파일의 research(소스별 note) 전부와 그 회사 공고들(제목, 복지·근무지 관련 칸)을 주고 판정을 합친다
export async function mergeCompany(ctx: StageCtx, companyId: string): Promise<void> {
  const company = readJson(abs(ctx.root, `companies/${companyId}.json`)) as s.Company
  const system = [COMMON_RULES, skillSection(ctx.repoRoot, 'research-company', '순서(회사와 소스 쌍마다)'), skillSection(ctx.repoRoot, 'research-company', '판단 기준')].join('\n\n')
  const jobs = companyJobs(ctx.root, companyId)
  const user = [
    `### 회사\n${clip(JSON.stringify({ ...company, research: undefined }, null, 2), 12000)}`,
    `### 이 회사 공고들\n${clip(JSON.stringify(jobs), 12000)}`,
    '### 소스별 메모\n' +
      (Object.entries(company.research ?? {})
        .map(([skill, e]) => `- ${skill}: ${e.status} — ${e.note}`)
        .join('\n') || '(없음)'),
  ].join('\n\n')
  const out = await ctx.client.callJson({
    label: `판정 합치기 ${companyId}`,
    system,
    user,
    schema: mergeOutput,
    schemaName: 'company_merge_output',
    maxTokens: 4000,
    signal: ctx.signal,
  })
  // value 가 unknown 아닌데 sourceUrls 가 비면 unknown 으로 바꾼다. sourceUrls 는 http(s) 주소만
  const verdicts = {} as z.infer<typeof mergeOutput>['verdicts']
  for (const key of ['growth', 'reputation', 'benefits'] as const) {
    const v = out.verdicts[key]
    const sourceUrls = httpUrls(v.sourceUrls)
    verdicts[key] = { value: v.value !== 'unknown' && sourceUrls.length === 0 ? 'unknown' : v.value, why: v.why, sourceUrls }
  }
  // homepage 는 https 가 아니면 null. asOf 가 YYYY-MM-DD 가 아니면 null. founded 가 1800~2100 밖이면 null
  const homepage = typeof out.homepage === 'string' && out.homepage.startsWith('https://') ? out.homepage : null
  const asOf = typeof out.size.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(out.size.asOf) ? out.size.asOf : null
  const founded = typeof out.founded === 'number' && out.founded >= 1800 && out.founded <= 2100 ? out.founded : null
  // address 는 기존 text 를 유지하고 coords 는 기존 값을 유지한다
  const address = { text: out.addressText ?? company.address.text, coords: company.address.coords }
  // sources 는 기존 목록 뒤에 newSources(accessedAt 오늘, 회사 소스 스킬만)를 붙이되 같은 url 은 다시 넣지 않는다
  const companySkills = new Set(listSkills(ctx.repoRoot).filter((s) => s.kind === 'company').map((s) => s.name))
  const seen = new Set(company.sources.map((src) => src.url))
  const today = new Date().toISOString().slice(0, 10)
  const added: s.Company["sources"] = []
  for (const src of out.newSources) {
    if (!companySkills.has(src.skill)) continue
    const url = httpUrls([src.url])[0]
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    added.push({ title: src.title.trim(), url, accessedAt: today, skill: src.skill })
  }
  ops.upsertCompany(
    ctx.root,
    {
      id: companyId,
      name: company.name,
      summary: out.summary,
      industry: out.industry.map((s) => s.trim()).filter((s) => s !== ''),
      size: { employees: out.size.employees, asOf },
      funding: out.funding,
      founded,
      address,
      homepage,
      verdicts,
      benefits: out.benefits.map((s) => s.trim()).filter((s) => s !== ''),
      pros: out.pros.map((s) => s.trim()).filter((s) => s !== ''),
      cons: out.cons.map((s) => s.trim()).filter((s) => s !== ''),
      askInInterview: out.askInInterview.map((s) => s.trim()).filter((s) => s !== ''),
      sources: [...company.sources, ...added],
    },
    ctx.actor,
  )
}

// 소스(skill)마다 회사 조사 단계(step, running → done/failed, updated = ok 수)와 forEachItem 으로 researchCompany.
// 끝나면 이번에 소스 기록이 하나라도 'ok' 가 된 회사마다 mergeCompany(실패는 로그만)
export async function researchCompanies(ctx: StageCtx, todos: CompanyTodo[], deps?: ResearchDeps): Promise<void> {
  const bySkill = new Map<string, CompanyTodo[]>()
  for (const t of todos) {
    const list = bySkill.get(t.skill) ?? []
    list.push(t)
    bySkill.set(t.skill, list)
  }
  const merged = new Set<string>()
  for (const [skill, list] of bySkill) {
    const okIds = new Set<string>()
    step(ctx, { skill, phase: 'company', status: 'running' })
    const res = await forEachItem(ctx, `회사 조사 ${skill}`, list, async (todo) => {
      const status = await researchCompany(ctx, todo, deps)
      if (status === 'ok') {
        okIds.add(todo.id)
        merged.add(todo.id)
      }
    })
    step(ctx, { skill, phase: 'company', status: res.failed === 0 ? 'done' : 'failed', updated: okIds.size })
  }
  for (const id of merged) {
    try {
      await mergeCompany(ctx, id)
    } catch (e) {
      ctx.log(`판정 합치기 실패(${id}): ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}
