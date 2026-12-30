// 서버에 저장하는 요청. 결과는 실시간 알림으로도 돌아오므로 화면은 따로 상태를 고치지 않아도 된다
export class ApiError extends Error {
  readonly issues: { path: string; message: string }[]
  readonly status: number | null
  constructor(message: string, issues: { path: string; message: string }[] = [], status: number | null = null) {
    super(message)
    this.issues = issues
    this.status = status
  }
}

type ApiBody = { ok?: boolean; message?: string; error?: string; issues?: { path: string; message: string }[] }

// 모든 요청에 x-jobvault 머리글을 붙인다. 부수 효과가 있는 GET(에이전트, 브라우저 확인, 조사 미리 보기, 고친 판 목록)은 서버가 이 머리글을 요구한다
async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const isForm = body instanceof FormData
  const res = await fetch(url, {
    method,
    headers: { 'x-jobvault': '1', ...(isForm || body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: isForm ? body : body === undefined ? undefined : JSON.stringify(body),
  })
  const data = (await res.json().catch(() => ({}))) as ApiBody
  if (!res.ok || data.ok === false) throw new ApiError(data.error ?? data.message ?? `${method === 'GET' ? '읽지' : '저장하지'} 못했습니다(${res.status})`, data.issues ?? [], res.status)
  return data as T
}

export type UpdateInfo = { current: string; latest: string | null; behind: number; checkedAt: string | null; canApply: boolean; blocker: string | null; error: string | null }

export const api = {
  update: () => call<UpdateInfo | null>('GET', '/api/update'),
  checkUpdate: () => call<UpdateInfo | null>('POST', '/api/update/check'),
  applyUpdate: () => call<{ ok: true }>('POST', '/api/update/apply'),
  importJob: (input: { url: string } | { retryJobId: string }) =>
    call<{ jobId: string; created: boolean; warning: string | null; id: string | null }>('POST', '/api/runs', { task: 'import-job', ...input }),
  patchJob: (id: string, patch: Record<string, unknown>) => call('PATCH', `/api/jobs/${id}`, patch),
  mergeJobs: (keep: string, absorb: string) => call('POST', `/api/jobs/${keep}/merge`, { absorb }),
  markViewed: (id: string) => call('POST', `/api/jobs/${id}/viewed`),
  dismissDuplicate: (id: string, other: string) => call('POST', `/api/jobs/${id}/dismiss-duplicate`, { other }),
  addApplication: (body: Record<string, unknown>) => call<{ id: string; action: 'created' | 'existing' }>('POST', '/api/applications', body),
  patchApplication: (id: string, patch: Record<string, unknown>) => call('PATCH', `/api/applications/${id}`, patch),
  attachResume: (id: string, resumeId: string, submittedAt: string) => call('POST', `/api/applications/${id}/resume`, { resumeId, submittedAt }),
  removeDocument: (id: string, index: number) => call('DELETE', `/api/applications/${id}/documents/${index}`),
  addDocument: (id: string, form: FormData) => call('POST', `/api/applications/${id}/documents`, form),
  putSingle: (name: string, body: Record<string, unknown>) => call('PUT', `/api/singles/${name}`, body),
  // 일부 칸만 바꾼다(준 칸만 덮고 나머지는 그대로)
  patchSingle: (name: string, partial: Record<string, unknown>) => call('PATCH', `/api/singles/${name}`, partial),
  addResume: (form: FormData) => call<{ id: string }>('POST', '/api/resumes', form),
  setDefaultResume: (id: string) => call('POST', `/api/resumes/${id}/default`),
  setSource: (skill: string, enabled: boolean) => call('POST', `/api/sources/${skill}`, { enabled }),
  addCareer: (input: string) => call<{ action: 'added' | 'exists'; name: string }>('POST', '/api/watchlist', { input }),
  setCareerEnabled: (name: string, enabled: boolean) => call('PATCH', `/api/watchlist/${encodeURIComponent(name)}`, { enabled }),
  confirmCareer: (name: string) => call('POST', `/api/watchlist/${encodeURIComponent(name)}/confirm`),
  checkCareer: (name: string) => call('POST', `/api/watchlist/${encodeURIComponent(name)}/check`),
  todo: (task: 'find-jobs' | 'update-jobs', ids?: string[]) => call<Todo>('GET', `/api/todo?task=${task}${ids?.length ? `&ids=${ids.join(',')}` : ''}`),
  markAllViewed: () => call('POST', '/api/jobs/viewed-all'),
  removeWatch: (name: string) => call('DELETE', `/api/watchlist/${encodeURIComponent(name)}`),
  skills: () => call<SkillInfo[]>('GET', '/api/skills'),
  browser: (fresh = false) => call<BrowserInfo>('GET', `/api/browser${fresh ? '?fresh=1' : ''}`),
  agents: (fresh = false) => call<AgentInfo[]>('GET', `/api/agents${fresh ? '?fresh=1' : ''}`),
  model: () => call<ModelInfo>('GET', '/api/model'),
  setModelKey: (provider: string, key: string | null) => call<{ ok: true; keySet: boolean }>('PUT', '/api/model/key', { provider, key }),
  testModel: () => call<{ ok: boolean; ms: number; error?: string }>('POST', '/api/model/test', {}),
  listModels: (provider: string, baseUrl: string | null) => call<{ ok: true; models: string[] }>('POST', '/api/model/models', { provider, baseUrl }),
  measureCommute: (companyId: string) => call<{ started: boolean }>('POST', `/api/companies/${companyId}/commute`, {}),
  commuteMeasuring: () => call<string[]>('GET', '/api/commute/measuring'),
  startRun: (body: { preset?: import('../../shared/presets.ts').Tier; agent: string; task: string; target?: string | null; note?: string | null; ids?: string[]; skipLogin?: string[] }) => call<{ id: string }>('POST', '/api/runs', body),
  stopRun: (id: string) => call('POST', `/api/runs/${id}/stop`),
  // 기록 파일이 아직 없으면(404) 빈 목록, 그 밖의 실패는 오류를 던진다
  runLog: async (id: string) => {
    const res = await fetch(`/api/runs/${encodeURIComponent(id)}/log`)
    if (res.status === 404) return []
    if (!res.ok) throw new ApiError(`실행 기록을 읽지 못했습니다(${res.status})`, [], res.status)
    return ((await res.json()) as { lines: LogLine[] }).lines
  },
  loginCheck: (kind: 'source' | 'company') => call<{ result: { name: string; label: string; status: 'ok' | 'login_required' | 'unknown' }[] }>('POST', '/api/login-check', { kind }),
  loginOpen: (skill: string) => call<{ ok: boolean }>('POST', '/api/login-open', { skill }),
  // 에이전트가 고친 스크립트(.agents/skills.local/): 목록과 원본과의 차이, 승인(보여 준 지문 sha 를 그대로 보낸다), 승인 거두기
  healOverrides: () => call<HealOverride[]>('GET', '/api/heal/overrides'),
  approveHeal: (skill: string, sha: string) => call<{ ok: true }>('POST', `/api/heal/${encodeURIComponent(skill)}/approve`, { sha }),
  revokeHeal: (skill: string) => call('POST', `/api/heal/${encodeURIComponent(skill)}/revoke`),
}

export type HealOverride = { skill: string; sha: string | null; approved: boolean; approvedAt: string | null; changedSinceApproval: boolean; files: string[]; diff: string }

export type Todo = {
  task: 'find-jobs' | 'update-jobs'
  queryNeeded: string[]
  manualSources: string[]
  judge: { file: string; skill: string; url: string; title: string }[]
  reread: { id: string; title: string; fields: string[] }[]
  companies: { id: string; name: string; skill: string; reason: string }[]
  companiesLeft: Record<string, number>
  commute: { id: string; name: string }[]
  agentNeeded: boolean
  refresh: { sources: number; jobs: number; left: number } | null
}

export type LogLine = { kind: 'say' | 'tool' | 'error' | 'done'; text: string; detail?: string }

export type BrowserInfo = { installed: boolean; version: string | null; path: string | null }


export type ModelInfo = { config: ModelConfigInfo | null; keySet: boolean; limiter: { limit: number; max: number; active: number; queued: number; inflightTokens: number } | null }

export type ModelConfigInfo = { provider: 'openai-compatible' | 'anthropic' | 'openai'; baseUrl: string; model: string; maxConcurrent: number; maxInflightTokens: number; requestsPerMinute: number | null; timeoutMs: number }

export type AgentInfo = { id: 'claude-code' | 'codex' | 'model'; label: string; installed: boolean; version: string | null; auth: 'subscription' | 'free-plan' | 'api-key' | 'logged-out' | 'unknown'; plan: string | null; ready: boolean; note: string }

export type SkillInfo = {
  name: string
  description: string
  kind: 'source' | 'company' | 'helper'
  label: string
  summary: string
  icon: boolean
  site: string | null
  needs: string[]
  loginCheck: string | null
  local: boolean
}

// 오류를 사람이 읽을 한 문장으로
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const first = e.issues[0]
    return first ? `${e.message} (${first.path || '전체'}: ${first.message})` : e.message
  }
  return (e as Error).message
}
