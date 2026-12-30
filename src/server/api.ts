import { importJob, importRequest } from './importJob.ts'
import { PostingError } from './fetchPosting.ts'
import { preset } from '../shared/schema/misc.ts'
// 화면에서 고친 것을 저장하는 길. 모두 core/ops 를 거쳐 규격 검사 뒤에 쓴다. 누가 바꿨는지는 user.
// 요청 몸체와 주소의 값은 라우트마다 zod 스키마로 입구에서 검사하고, 맞지 않으면 400으로 돌려보낸다
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { Hono, Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import * as ops from '../core/ops.ts'
import { abs, today } from '../core/store.ts'
import { listSkills } from '../core/skills.ts'
import { jobId, applicationId, resumeId, isoDate } from '../shared/schema/common.ts'
import { readRunLog } from './runlog.ts'
import { parseCareerInput, checkCareerSite } from './careers.ts'
import { computeTodo } from '../core/todo.ts'
import { siteIcon } from './icons.ts'
import { measureCommuteDetail, measuringCompanies } from './commute.ts'
import { startResearch, detectBrowser, detectAgents, startAgentRun, stopRun, RunError, enabledSkills, checkLogin, openLoginPage, TASKS, AGENT_IDS, invalidateAgents } from './runner.ts'
import { approveLocalSkill, revokeLocalSkill, localOverrides, trustedSkill, ApprovalMismatch } from './healApproval.ts'
import { resolveModelConfig, readModelSettings, DEFAULTS } from './model/config.ts'
import { readKey, hasKey, writeKey } from './model/keys.ts'
import { listModels, modelListErrorText } from './model/models.ts'
import { limiterFor } from './model/limiter.ts'
import { ModelError } from './model/client.ts'
import { openModel } from './model/factory.ts'

const BY = 'user'

// 올리는 파일 한 개의 상한. 이력서와 포트폴리오 PDF를 넉넉히 담는 크기다
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024

// 입구 검사에 실패한 요청. onError 가 400으로 바꾼다
export class BadRequest extends Error {
  readonly issues: { path: string; message: string }[]
  constructor(message: string, issues: { path: string; message: string }[] = []) {
    super(message)
    this.issues = issues
  }
}

function parsed<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value)
  if (r.success) return r.data
  throw new BadRequest(`${what}: 요청 값이 맞지 않습니다`, r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })))
}

async function body<T>(c: Context, schema: z.ZodType<T>, what: string): Promise<T> {
  let raw: unknown
  try {
    const text = await c.req.text()
    raw = text.trim() === '' ? {} : JSON.parse(text)
  } catch {
    throw new BadRequest(`${what}: JSON 몸체를 읽지 못했습니다`)
  }
  return parsed(schema, raw, what)
}

const param = <T>(c: Context, name: string, schema: z.ZodType<T>, what: string): T => parsed(schema, c.req.param(name), what)

// ---------------------------------------------------------------- 요청 스키마

const anyObject = z.record(z.string(), z.unknown())
const skillName = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '스킬 이름 형식이 아닙니다')
const shortText = z.string().max(500)

const mergeBody = z.strictObject({ absorb: jobId })
const dismissBody = z.strictObject({ other: jobId })
const attachBody = z.strictObject({ resumeId, submittedAt: isoDate.optional() })
const docIndex = z.coerce.number().int().min(0).max(10_000)
const singleName = z.enum(ops.singleNames as [ops.SingleName, ...ops.SingleName[]])
const docFields = z.object({
  kind: z.enum(['portfolio', 'cover-letter', 'answer', 'other', 'resume']).optional(),
  label: shortText.optional(),
  submittedAt: z.union([isoDate, z.literal('')]).optional(),
})
const resumeFields = z.object({
  label: shortText.optional(),
  date: z.union([isoDate, z.literal('')]).optional(),
  isSource: z.enum(['true', 'false']).optional(),
  note: z.string().max(5000).optional(),
})
const enabledBody = z.strictObject({ enabled: z.boolean() })
const watchBody = z.strictObject({ input: z.string().trim().min(1, '회사 이름이나 채용 페이지 주소를 적어 주세요').max(2000) })
const watchName = z.string().min(1).max(200)
const companyId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, '회사 id 형식이 아닙니다')
const loginCheckBody = z.strictObject({ kind: z.enum(['source', 'company']) })
const loginOpenBody = z.strictObject({ skill: skillName })
const agentId = z.enum(AGENT_IDS)
const modelKeyBody = z.strictObject({ provider: z.enum(['openai-compatible', 'anthropic', 'openai']), key: z.string().nullable() })
const modelModelsBody = z.strictObject({ provider: z.enum(['openai-compatible', 'anthropic', 'openai']), baseUrl: z.string().nullable() })
const researchRun = z.object({
  agent: agentId.optional(),
  preset: preset.optional(),
  task: z.enum(['find-jobs', 'update-jobs']),
  ids: z.array(jobId).max(500).optional(),
  skipLogin: z.array(skillName).max(100).optional(),
})
const agentRun = z.object({
  agent: agentId.optional(),
  preset: preset.optional(),
  task: z.enum(TASKS),
  skills: z.array(skillName).max(100).optional(),
  target: z.string().max(500).nullable().optional(),
  note: z.string().nullable().optional().transform((v) => (typeof v === 'string' ? v.slice(0, 8000) : null)),
  skipLogin: z.array(skillName).max(100).optional(),
  ids: z.array(jobId).max(500).optional(), // rescore-jobs 의 고른 공고. 없으면 낡은 공고 전부
})
const runIdParam = z.string().regex(/^RUN-\d{8}-\d{6}(-\d+)?$/, '실행 id 형식이 아닙니다')
const todoQuery = z.object({
  task: z.enum(['find-jobs', 'update-jobs']).default('find-jobs'),
  ids: z.string().max(20_000).optional(),
})
const approveBody = z.strictObject({ sha: z.string().regex(/^[0-9a-f]{64}$/, '지문 형식이 아닙니다') })

// ---------------------------------------------------------------- 파일 올리기

// ops 와 같은 규칙으로 파일 이름을 다듬고, 같은 이름이 이미 있으면 -2, -3 을 붙인다(덮어쓰지 않는다)
export function uniqueFileName(dir: string, raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? 'file'
  const cleaned = base.replace(/[^\p{L}\p{N}._ -]+/gu, '_').trim()
  const name = cleaned.length > 0 && cleaned !== 'resume.json' && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file'
  if (!existsSync(join(dir, name))) return name
  const dot = name.lastIndexOf('.')
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let n = 2; n < 10_000; n++) {
    const next = `${stem}-${n}${ext}`
    if (!existsSync(join(dir, next))) return next
  }
  return `${stem}-${Date.now()}${ext}`
}

async function fileFrom(c: Context): Promise<{ fields: Record<string, string>; file: { name: string; bytes: Uint8Array } | null }> {
  const form = await c.req.parseBody()
  const fields: Record<string, string> = {}
  let file: { name: string; bytes: Uint8Array } | null = null
  for (const [k, v] of Object.entries(form)) {
    if (typeof v === 'string') fields[k] = v
    else if (v instanceof File && v.size > 0) {
      if (v.size > UPLOAD_MAX_BYTES) throw new BadRequest('파일이 너무 큽니다(20MB까지)')
      file = { name: v.name, bytes: new Uint8Array(await v.arrayBuffer()) }
    }
  }
  return { fields, file }
}

const uploadLimit = bodyLimit({
  maxSize: UPLOAD_MAX_BYTES + 1024 * 1024, // 양식 칸의 여유
  onError: (c) => c.json({ ok: false, message: '파일이 너무 큽니다(20MB까지)' }, 413),
})

function watchEntries(root: string): { name: string; careersUrl: string | null }[] {
  const p = abs(root, 'watchlist.json')
  if (!existsSync(p)) return []
  try { return (JSON.parse(readFileSync(p, 'utf8')) as { companies?: { name: string; careersUrl: string | null }[] }).companies ?? [] } catch { return [] }
}

const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }

export function mountWriteApi(app: Hono, root: string, repoRoot: string) {
  // 입구 검사와 규격 오류는 400과 이유, 그 밖은 500
  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.json({ ok: false, message: err.message, issues: err.issues }, 400)
    if (err instanceof ops.ValidationError) return c.json({ ok: false, message: err.message, issues: err.issues }, 400)
    return c.json({ ok: false, message: err.message }, 500)
  })

  app.patch('/api/jobs/:id', async (c) => {
    ops.setJob(root, param(c, 'id', jobId, '공고 id'), await body(c, anyObject, '공고 고치기'), BY)
    return c.json({ ok: true })
  })
  app.post('/api/jobs/viewed-all', (c) => c.json({ ok: true, count: ops.markAllViewed(root, BY) }))
  app.post('/api/jobs/:id/viewed', (c) => {
    ops.markViewed(root, param(c, 'id', jobId, '공고 id'), BY)
    return c.json({ ok: true })
  })
  app.post('/api/jobs/:id/merge', async (c) => {
    const { absorb } = await body(c, mergeBody, '공고 합치기')
    ops.mergeJobs(root, param(c, 'id', jobId, '공고 id'), absorb, BY)
    return c.json({ ok: true })
  })
  app.post('/api/jobs/:id/dismiss-duplicate', async (c) => {
    const { other } = await body(c, dismissBody, '중복 아님')
    ops.dismissDuplicate(root, param(c, 'id', jobId, '공고 id'), other, BY)
    return c.json({ ok: true })
  })

  app.post('/api/applications', async (c) => c.json({ ok: true, ...ops.addApplication(root, await body(c, anyObject, '지원 기록'), BY) }))
  app.patch('/api/applications/:id', async (c) => {
    ops.setApplication(root, param(c, 'id', applicationId, '지원 id'), await body(c, anyObject, '지원 고치기'), BY)
    return c.json({ ok: true })
  })
  app.post('/api/applications/:id/resume', async (c) => {
    const b = await body(c, attachBody, '이력서 붙이기')
    ops.attachResume(root, param(c, 'id', applicationId, '지원 id'), b.resumeId, b.submittedAt ?? today(), BY)
    return c.json({ ok: true })
  })
  app.delete('/api/applications/:id/documents/:index', (c) => {
    ops.removeAppDocument(root, param(c, 'id', applicationId, '지원 id'), param(c, 'index', docIndex, '서류 번호'), BY)
    return c.json({ ok: true })
  })
  app.post('/api/applications/:id/documents', uploadLimit, async (c) => {
    const id = param(c, 'id', applicationId, '지원 id')
    const { fields, file } = await fileFrom(c)
    const f = parsed(docFields, fields, '서류 붙이기')
    const named = file ? { ...file, name: uniqueFileName(abs(root, `applications/${id}`), file.name) } : null
    ops.addAppDocument(root, id, { kind: f.kind ?? 'other', label: f.label || file?.name || '서류', submittedAt: f.submittedAt || today() }, named, BY)
    return c.json({ ok: true })
  })

  // 설정 한 덩어리를 통째로 바꾼다
  app.put('/api/singles/:name', async (c) => {
    const name = singleName.safeParse(c.req.param('name'))
    if (!name.success) return c.json({ ok: false, message: '모르는 설정입니다' }, 404)
    ops.setSingle(root, name.data, await body(c, anyObject, name.data), BY)
    // 설정의 model 이 바뀌면 에이전트 목록이 달라진다(캐시를 비운다)
    if (name.data === 'settings') invalidateAgents()
    return c.json({ ok: true })
  })
  // 설정의 일부 칸만 바꾼다(준 칸만 덮고 나머지는 그대로)
  app.patch('/api/singles/:name', async (c) => {
    const name = singleName.safeParse(c.req.param('name'))
    if (!name.success) return c.json({ ok: false, message: '모르는 설정입니다' }, 404)
    ops.patchSingle(root, name.data, await body(c, anyObject, name.data), BY)
    if (name.data === 'settings') invalidateAgents()
    return c.json({ ok: true })
  })

  app.post('/api/resumes', uploadLimit, async (c) => {
    const { fields, file } = await fileFrom(c)
    const f = parsed(resumeFields, fields, '이력서 올리기')
    const r = ops.addResume(root, { label: f.label || file?.name || '이력서', date: f.date || today(), isSource: f.isSource === 'true', note: f.note ?? '' }, file, BY)
    return c.json({ ok: true, ...r })
  })

  // 기본 이력서를 바꾼다(기본 판은 하나)
  app.post('/api/resumes/:id/default', (c) => {
    ops.setDefaultResume(root, param(c, 'id', resumeId, '이력서 id'), BY)
    return c.json({ ok: true })
  })

  app.post('/api/sources/:skill', async (c) => {
    const { enabled } = await body(c, enabledBody, '조사 소스')
    ops.setSourceEnabled(root, param(c, 'skill', skillName, '스킬'), enabled, BY)
    return c.json({ ok: true })
  })

  // 회사 채용 사이트: 입력 하나(회사 이름 또는 채용 페이지 주소). 주소면 바로 열린 공고 수를 확인한다
  app.post('/api/watchlist', async (c) => {
    const { input } = await body(c, watchBody, '회사 채용 사이트')
    let entry
    try { entry = parseCareerInput(root, input) } catch { return c.json({ ok: false, message: '주소를 읽지 못했습니다' }, 400) }
    const r = ops.addWatch(root, entry, BY)
    if (r.action === 'added' && entry.careersUrl) checkCareerSite(root, repoRoot, entry.name, entry.careersUrl)
    return c.json({ ok: true, ...r, name: entry.name })
  })
  app.patch('/api/watchlist/:name', async (c) => {
    const { enabled } = await body(c, enabledBody, '회사 채용 사이트')
    ops.updateWatch(root, param(c, 'name', watchName, '회사 이름'), { enabled }, BY)
    return c.json({ ok: true })
  })
  // 에이전트가 찾은 주소를 쓰기로 한다
  app.post('/api/watchlist/:name/confirm', (c) => {
    const name = param(c, 'name', watchName, '회사 이름')
    ops.updateWatch(root, name, { confirmSuggested: true }, BY)
    const w = watchEntries(root).find((x) => x.name === name)
    if (w?.careersUrl) checkCareerSite(root, repoRoot, name, w.careersUrl)
    return c.json({ ok: true })
  })
  app.post('/api/watchlist/:name/check', (c) => {
    const name = param(c, 'name', watchName, '회사 이름')
    const w = watchEntries(root).find((x) => x.name === name)
    if (!w?.careersUrl) return c.json({ ok: false, message: '채용 페이지 주소가 없습니다' }, 400)
    checkCareerSite(root, repoRoot, name, w.careersUrl)
    return c.json({ ok: true })
  })
  app.delete('/api/watchlist/:name', (c) => {
    ops.removeWatch(root, param(c, 'name', watchName, '회사 이름'), BY)
    return c.json({ ok: true })
  })

  // 출퇴근 경로 그리기(실제 선로와 걷는 길). 시간만 잰 회사에 사용자가 누를 때만
  app.post('/api/companies/:id/commute', (c) => {
    const id = companyId.safeParse(c.req.param('id'))
    if (!id.success || !existsSync(abs(root, `companies/${id.data}.json`))) return c.json({ ok: false, message: '회사를 찾지 못했습니다' }, 404)
    return c.json({ ok: true, ...measureCommuteDetail(root, repoRoot, id.data) })
  })
  app.get('/api/commute/measuring', (c) => c.json(measuringCompanies()))

  app.get('/api/skills', (c) => c.json(listSkills(repoRoot).map(({ dir: _d, ...rest }) => rest)))

  // 조사 사이트 아이콘(스킬 폴더의 icon 파일, 없으면 처음 한 번 사이트에서 받아 .cache/icons 에 둔다). <img> 가 불러 머리글을 붙일 수 없어 GET 으로 둔다
  app.get('/api/skills/:name/icon', async (c) => {
    const found = listSkills(repoRoot).find((x) => x.name === c.req.param('name'))
    const skill = found ? trustedSkill(repoRoot, found) : null
    if (!skill?.icon || !skill.site) return c.body(null, 404)
    const got = await siteIcon(repoRoot, skill.name, skill.site)
    if (!got) return c.body(null, 404)
    return c.body(new Uint8Array(got.body), 200, { 'content-type': got.type, 'cache-control': 'max-age=86400', 'x-content-type-options': 'nosniff' })
  })

  // 내 이력서와 낸 서류 파일 열기(읽기 전용, data 폴더 안만)
  app.get('/api/files/*', (c) => {
    let rel: string
    try { rel = decodeURIComponent(c.req.path.replace(/^\/api\/files\//, '')) } catch { return c.text('열 수 없는 파일입니다', 404) }
    const m = /^(resumes\/CV-\d{4,}|applications\/A-\d{4,})\/([^/\\]+)$/.exec(rel)
    if (!m || m[2] === '.' || m[2] === '..' || rel.endsWith('.json')) return c.text('열 수 없는 파일입니다', 404)
    const p = abs(root, rel)
    if (!existsSync(p) || !statSync(p).isFile()) return c.text('파일이 없습니다', 404)
    return c.body(readFileSync(p), 200, { 'Content-Type': MIME[extname(p).toLowerCase()] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' })
  })
}

// ---------------------------------------------------------------- 에이전트 실행

export function mountRunApi(app: Hono, root: string, repoRoot: string) {
  // 아래 세 GET 은 프로세스를 띄우거나 data 전체를 읽는다. app.ts 가 x-jobvault 머리글을 요구한다
  app.get('/api/agents', (c) => c.json(detectAgents(c.req.query('fresh') === '1', root)))
  // 조사 미리 보기: 기계 단계와 에이전트가 할 일의 양
  app.get('/api/todo', (c) => {
    const q = parsed(todoQuery, { task: c.req.query('task'), ids: c.req.query('ids') }, '조사 미리 보기')
    const ids = parsed(z.array(jobId), (q.ids ?? '').split(',').filter(Boolean), '공고 id')
    return c.json(computeTodo(root, repoRoot, q.task, { ids: ids.length ? ids : null }))
  })
  app.get('/api/browser', (c) => c.json(detectBrowser(c.req.query('fresh') === '1')))

  // ---------------------------------------------------------------- AI 모델 직접 호출(docs/model-mode.md §5)
  // 키 값은 어떤 응답에도 넣지 않는다. 저장된 키 여부는 keySet 으로만 본다
  app.get('/api/model', (c) => {
    const cfg = resolveModelConfig(readModelSettings(root))
    if (!cfg) return c.json({ config: null, keySet: false, limiter: null })
    return c.json({ config: cfg, keySet: hasKey(cfg.provider), limiter: limiterFor(cfg).state })
  })
  app.put('/api/model/key', async (c) => {
    const b = await body(c, modelKeyBody, '모델 키')
    const key = b.key === null ? null : b.key.trim()
    writeKey(b.provider, key === null || key === '' ? null : key)
    invalidateAgents()
    return c.json({ ok: true, keySet: hasKey(b.provider) })
  })

  // 모델 목록 받기: 공급자에게 물어 볼 수 있는 모델 id 들. 키가 필요한 공급자(anthropic, openai)인데 키가 없으면 거절한다.
  // 오류 글에 키 값이 섞일 수 있으니 응답에서 '*' 로 가린다(키 값은 어떤 응답에도 넣지 않는다).
  app.post('/api/model/models', async (c) => {
    const b = await body(c, modelModelsBody, '모델 목록')
    const baseUrl = b.provider === 'openai-compatible' ? (b.baseUrl ?? '').trim() : DEFAULTS[b.provider].baseUrl
    if (baseUrl === null || baseUrl === '') return c.json({ ok: false, error: '서버 주소를 넣어 주세요' }, 400)
    const key = readKey(b.provider)
    if ((b.provider === 'anthropic' || b.provider === 'openai') && key === null) {
      return c.json({ ok: false, error: '키를 먼저 저장해 주세요' }, 400)
    }
    try {
      const models = await listModels(b.provider, baseUrl, key)
      return c.json({ ok: true, models })
    } catch (e) {
      const text = modelListErrorText(e)
      const error = key !== null ? text.split(key).join('***') : text
      return c.json({ ok: false, error })
    }
  })

  // 연결 시험(§5): 작은 callJson 한 번을 실제로 보내고 { ok, ms, error? } 로 돌려준다. 실행 기록을 만들지 않는다.
  // 키가 필요한 공급자(anthropic, openai)인데 키가 없으면 호출 전에 거절한다.
  // ModelError 의 글에 저장된 키 값이 섞일 수 있으니 응답에서 '*' 로 가린다(키 값은 어떤 응답에도 넣지 않는다).
  app.post('/api/model/test', async (c) => {
    const opened = openModel(root)
    if (!opened) return c.json({ ok: false, ms: 0, error: '설정 › AI 모델에서 공급자와 모델을 정해 주세요' }, 400)
    const { cfg, client } = opened
    const key = hasKey(cfg.provider) ? readKey(cfg.provider) : null
    if ((cfg.provider === 'anthropic' || cfg.provider === 'openai') && key === null) {
      return c.json({ ok: false, ms: 0, error: '키를 저장해 주세요' }, 400)
    }
    const started = Date.now()
    try {
      await client.callJson({
        label: '연결 시험',
        system: '너는 연결 시험에 답한다. 요청한 JSON만 낸다.',
        user: '{"ok": true} 를 그대로 내라.',
        schema: z.strictObject({ ok: z.boolean() }),
        schemaName: 'connection_test',
        maxTokens: 200,
        signal: AbortSignal.timeout(60_000),
      })
      return c.json({ ok: true, ms: Date.now() - started })
    } catch (e) {
      const ms = Date.now() - started
      if (e instanceof ModelError) {
        const text = `${e.kind}: ${e.message}`
        const error = key !== null ? text.split(key).join('***') : text
        return c.json({ ok: false, ms, error })
      }
      // ModelError 밖의 실패는 kind 를 붙일 수 없으니 일반적인 문구로
      return c.json({ ok: false, ms, error: '요청 실패' })
    }
  })

  // 실행 기록을 사람이 읽을 줄로(화면이 진행 중에 몇 초마다 다시 읽는다)
  app.get('/api/runs/:id/log', (c) => {
    const lines = readRunLog(root, c.req.param('id'))
    return lines ? c.json({ lines }) : c.json({ error: '실행 기록이 없습니다' }, 404)
  })

  // 로그인이 필요한 켜진 스킬의 로그인 상태를 확인한다
  app.post('/api/login-check', async (c) => {
    const { kind } = await body(c, loginCheckBody, '로그인 확인')
    const list = enabledSkills(root, repoRoot, kind).filter((s) => s.needs.includes('login'))
    const result = list.map((s) => {
      const status = checkLogin(s, repoRoot)
      ops.setLoginStatus(root, s.name, status, 'system')
      return { name: s.name, label: s.label, status }
    })
    return c.json({ ok: true, result })
  })

  app.post('/api/login-open', async (c) => {
    const { skill } = await body(c, loginOpenBody, '로그인 창 열기')
    const s = listSkills(repoRoot).find((x) => x.name === skill)
    if (!s) return c.json({ ok: false, message: '모르는 스킬입니다' }, 404)
    return c.json({ ok: openLoginPage(s, repoRoot) })
  })

  app.post('/api/runs', async (c) => {
    const raw = await body(c, z.object({ task: z.string() }).passthrough(), '실행')
    try {
      if (raw.task === 'import-job') {
        const result = await importJob(root, repoRoot, parsed(importRequest, raw, 'URL로 공고 추가'))
        return c.json({ ok: true, ...result })
      }
      if (raw.task === 'find-jobs' || raw.task === 'update-jobs') {
        const b = parsed(researchRun, raw, '실행')
        const r = startResearch({ root, repoRoot, agent: b.agent, preset: b.preset, task: b.task, ids: b.ids, skipLogin: b.skipLogin ?? [] })
        return c.json({ ok: true, ...r })
      }
      const b = parsed(agentRun, raw, '실행')
      const r = startAgentRun({ root, repoRoot, agent: b.agent, preset: b.preset, task: b.task, skills: b.skills, target: b.target ?? null, note: b.note, skipLogin: b.skipLogin ?? [], ids: b.ids })
      return c.json({ ok: true, ...r })
    } catch (e) {
      if (e instanceof PostingError) return c.json({ ok: false, code: e.code, message: e.message }, 422)
      if (e instanceof RunError) return c.json({ ok: false, code: e.code, message: e.message }, 409)
      throw e
    }
  })

  app.post('/api/runs/:id/stop', (c) => {
    stopRun(root, param(c, 'id', runIdParam, '실행 id'))
    return c.json({ ok: true })
  })

  // ---------------------------------------------------------------- 고친 스크립트 승인
  // 에이전트가 고친 판(.agents/skills.local/)은 사람이 차이를 보고 승인해야 기계 단계가 쓴다(healApproval.ts)
  app.get('/api/heal/overrides', (c) => c.json(localOverrides(repoRoot)))
  app.post('/api/heal/:skill/approve', async (c) => {
    const { sha } = await body(c, approveBody, '고친 판 승인')
    try {
      return c.json({ ok: true, ...approveLocalSkill(repoRoot, param(c, 'skill', skillName, '스킬'), sha) })
    } catch (e) {
      if (e instanceof ApprovalMismatch) return c.json({ ok: false, message: e.message }, 409)
      throw e
    }
  })
  app.post('/api/heal/:skill/revoke', (c) => {
    revokeLocalSkill(repoRoot, param(c, 'skill', skillName, '스킬'))
    return c.json({ ok: true })
  })
}
