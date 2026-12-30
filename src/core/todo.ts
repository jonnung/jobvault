// 남은 에이전트 일을 데이터에서 계산한다. 버튼 실행(서버)과 대화 실행(스킬)이 같은 결과를 보도록, 할 일을 프롬프트로 넘기지 않고 여기서 센다.
//   신규 공고 조사(find-jobs): 검색 인자 정하기 → 대기열 공고 판단 → 새 공고 회사 조사(적합도 상위) → 출퇴근
//   기존 공고 업데이트(update-jobs): 바뀐 공고 다시 읽기 → 회사 소스 빈자리 → 출퇴근
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { z } from 'zod'
import * as s from '../shared/schema/index.ts'
import { abs, readJson } from './store.ts'
import { loadJobs } from './ops.ts'
import { listInbox, type InboxItem } from './inbox.ts'
import { FIT_LOW } from '../shared/fit.ts'
import { isOpen } from '../shared/jobState.ts'
import { commuteAddress } from '../shared/commute.ts'
import { currentPrefsKey } from './prefsKey.ts'
import { listSkills } from './skills.ts'
import { refreshTargets } from './refreshTargets.ts'
import { healTargets } from './heal.ts'

export type Task = 'find-jobs' | 'update-jobs'

// 한 실행에서 하는 양. 실제 속도와 사용량을 보고 바꾼다
// 공고 찾기의 공고 수 상한은 data/settings.json search.limitPerRun(기본 30)이 정한다
export const LIMITS = { companiesPerSource: 15, commute: 30, commuteBacklog: 10, reread: 20, refreshJobs: 80, fitForResearch: FIT_LOW, rescore: 40 }
const DAY = 24 * 60 * 60 * 1000

export type CompanyTodo = { id: string; name: string; skill: string; reason: 'missing' | 'stale' | 'retry' }
export type Todo = {
  task: Task
  queryNeeded: string[] // 검색 인자를 (다시) 정해야 하는 공고 소스
  manualSources: string[] // 서버가 미리 모으지 못해(list.ts 없음) 에이전트가 읽는 공고 소스. 스킬의 읽기 스크립트(read.ts)가 있으면 버튼 실행에서도 그것으로 읽는다
  judge: InboxItem[]
  reread: { id: string; title: string; fields: string[] }[]
  heal: { skill: string; script: string; count: number; kinds: string[]; input: string | null; message: string }[] // 이번 실행에서 난 스크립트 고장 신호(auto-heal 스킬)
  companies: CompanyTodo[]
  companiesLeft: Record<string, number> // 소스마다 이번 상한 뒤에 남은 회사 수
  commute: { id: string; name: string; address: string }[]
  agentNeeded: boolean
  refresh: { sources: number; jobs: number; left: number } | null // 공고 업데이트의 기계 단계가 다시 읽을 양(미리 보기)
}

function readOpt<T>(root: string, rel: string, schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }): T | null {
  const p = abs(root, rel)
  if (!existsSync(p)) return null
  const r = schema.safeParse(readJson(p))
  return r.success ? (r.data as T) : null
}

function loadCompanies(root: string): s.Company[] {
  const dir = join(root, 'companies')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => s.company.safeParse(readJson(join(dir, f)))).filter((r) => r.success).map((r) => r.data!)
}

// 소스 기록: research에 없으면, 그 소스로 남긴 출처(sources[].skill)를 「조사함」으로 본다(예전 데이터)
function entryOf(c: s.Company, skill: string): { at: string; status: s.ResearchEntry['status']; failures: number } | null {
  const e = c.research[skill]
  if (e) return e
  const src = c.sources.filter((x) => x.skill === skill).map((x) => x.accessedAt).sort().pop()
  return src ? { at: `${src}T00:00:00+09:00`, status: 'ok', failures: 0 } : null
}

export function needResearch(c: s.Company, skill: string, hot: boolean, now: number): CompanyTodo['reason'] | null {
  const e = entryOf(c, skill)
  if (!e) return 'missing'
  const age = now - Date.parse(e.at)
  if (e.status === 'ok') return hot && age > 30 * DAY ? 'stale' : null
  if (e.status === 'not-found') return age > 90 * DAY ? 'stale' : null
  if (e.status === 'login-required') return 'retry'
  if (e.status === 'failed') return e.failures < 3 || age > 30 * DAY ? 'retry' : null
  return null
}

export function computeTodo(root: string, repoRoot: string, task: Task, opts: { runId?: string | null; skip?: string[]; ids?: string[] | null } = {}): Todo {
  const now = Date.now()
  const conf = readOpt<s.Sources>(root, 'sources.json', s.sources)
  const on = (name: string) => conf?.skills[name]?.enabled ?? false
  const skills = listSkills(repoRoot)
  const hasScript = (sk: (typeof skills)[number], file: string) => existsSync(join(sk.dir, 'scripts', file))
  const key = currentPrefsKey(root)
  const sourceSkills = skills.filter((x) => x.kind === 'source' && on(x.name) && !(opts.skip ?? []).includes(x.name))
  const companySkills = skills.filter((x) => x.kind === 'company' && on(x.name) && !(opts.skip ?? []).includes(x.name)).map((x) => x.name)

  const queryNeeded = task === 'find-jobs'
    ? sourceSkills.filter((x) => hasScript(x, 'list.ts') && conf?.skills[x.name]?.query?.prefsKey !== key).map((x) => x.name)
    : []
  const manualSources = task === 'find-jobs' ? sourceSkills.filter((x) => !hasScript(x, 'list.ts')).map((x) => x.name) : []
  // 대기열은 오래된 것부터 실행당 상한만큼만 판단한다. 남은 것은 다음 실행이 먼저 처리한다
  const perRun = readOpt<z.infer<typeof s.settings>>(root, 'settings.json', s.settings)?.search.limitPerRun ?? 30
  const judge = task === 'find-jobs' ? listInbox(root).slice(0, perRun) : listInbox(root)

  const jobs = loadJobs(root).filter((j) => j.mergedInto === null)
  const apps = existsSync(join(root, 'applications'))
    ? readdirSync(join(root, 'applications')).filter((f) => /^A-\d+\.json$/.test(f)).map((f) => readJson(join(root, 'applications', f)) as { jobId?: string | null; companyId?: string; stage?: string })
    : []
  const activeApp = new Set(apps.filter((a) => a.stage !== 'closed').map((a) => a.companyId).filter(Boolean) as string[])

  // 바뀐 공고 다시 읽기: 마감일과 마감 여부 말고 다른 칸이 바뀌었고 아직 다시 읽지 않은 것
  const reread = task === 'update-jobs'
    ? jobs.filter((j) => j.change && j.change.rereadAt === null && j.change.fields.some((f) => f !== '마감일' && f !== '마감 여부'))
      .map((j) => ({ id: j.id, title: j.title, fields: j.change!.fields }))
      // 주요 업무나 전형 칸이 생기기 전에 더한 공고: 제외하지 않았고 열린 것만 다시 읽어 채운다
      .concat(jobs.filter((j) => (j.duties === null || j.hiring === null) && j.triage !== 'skipped' && isOpen(j) && !(j.change && j.change.rereadAt === null))
        .map((j) => ({ id: j.id, title: j.title, fields: [...(j.duties === null ? ['주요 업무'] : []), ...(j.hiring === null ? ['전형'] : [])] })))
      .slice(0, LIMITS.reread)
    : []

  // 회사 조사 대상
  const companies = loadCompanies(root)
  const byId = new Map(companies.map((c) => [c.id, c]))
  let pool: { c: s.Company; hot: boolean; rank: number }[]
  let commutePool: s.Company[]
  let commuteLater: s.Company[] = []
  if (task === 'find-jobs') {
    // 이번 실행에서 새로 더한 공고의 회사. 회사 조사는 적합도가 「따져 볼 만함」(FIT_LOW) 이상인 공고의 회사만, 출퇴근은 모두
    const fresh = jobs.filter((j) => opts.runId && j.runId === opts.runId).sort((a, b) => (b.fit?.score ?? -1) - (a.fit?.score ?? -1))
    const ids = [...new Set(fresh.filter((j) => (j.fit?.score ?? 0) >= LIMITS.fitForResearch).map((j) => j.companyId))]
    pool = ids.map((id, i) => ({ c: byId.get(id)!, hot: true, rank: i })).filter((x) => x.c)
    commutePool = [...new Set(fresh.map((j) => j.companyId))].map((id) => byId.get(id)).filter((c): c is s.Company => Boolean(c))
    // 전에 재지 못한 회사도 조금씩 다시 잰다. 관심, 보류, 적합도 높은 순
    const rank = { interested: 0, later: 1, new: 2, skipped: 3 } as const
    const older = jobs.filter((j) => j.triage !== 'skipped' && isOpen(j)).sort((a, b) => rank[a.triage] - rank[b.triage] || (b.fit?.score ?? -1) - (a.fit?.score ?? -1))
    commuteLater = [...new Set(older.map((j) => j.companyId))].map((id) => byId.get(id)).filter((c): c is s.Company => Boolean(c))
  } else {
    const scoped = opts.ids?.length ? new Set(opts.ids) : null
    const live = jobs.filter((j) => (scoped ? scoped.has(j.id) : j.triage !== 'skipped' && isOpen(j)))
    const hotIds = new Set([...live.filter((j) => j.triage === 'interested').map((j) => j.companyId), ...activeApp])
    const ids = [...new Set(live.map((j) => j.companyId).concat(scoped ? [] : [...activeApp]))]
    pool = ids.map((id) => ({ c: byId.get(id)!, hot: hotIds.has(id), rank: hotIds.has(id) ? 0 : 1 })).filter((x) => x.c).sort((a, b) => a.rank - b.rank)
    commutePool = pool.map((p) => p.c)
  }
  const todoCompanies: CompanyTodo[] = []
  const companiesLeft: Record<string, number> = {}
  for (const skill of companySkills) {
    const need = pool.map((p) => ({ p, reason: needResearch(p.c, skill, p.hot, now) })).filter((x) => x.reason)
    const take = task === 'find-jobs' ? need : need.slice(0, LIMITS.companiesPerSource)
    for (const x of take) todoCompanies.push({ id: x.p.c.id, name: x.p.c.name, skill, reason: x.reason! })
    companiesLeft[skill] = need.length - take.length
  }

  // 출퇴근: 출발지가 있고, 주소는 있는데 시간이 없는 회사. 회사 주소가 비었으면 공고의 근무지를 쓴다
  const prefs = readOpt<z.infer<typeof s.preferences>>(root, 'profile/preferences.json', s.preferences)
  const toMeasure = (list: s.Company[]) => list.flatMap((c) => {
    if (!prefs?.commute.from || c.commute?.from === prefs.commute.from) return []
    const address = commuteAddress(c.address.text, jobs.filter((j) => j.companyId === c.id).map((j) => j.location.text))
    return address ? [{ id: c.id, name: c.name, address }] : []
  })
  const commuteNow = toMeasure(commutePool)
  const nowIds = new Set(commuteNow.map((c) => c.id))
  const commute = [...commuteNow, ...toMeasure(commuteLater).filter((c) => !nowIds.has(c.id)).slice(0, LIMITS.commuteBacklog)].slice(0, LIMITS.commute)

  // 출퇴근은 에이전트가 아니라 기계 단계(scripts/commute.ts)가 잰다
  const heal = opts.runId ? healTargets(repoRoot, { runId: opts.runId }).map((t) => ({ skill: t.skill, script: t.script, count: t.count, kinds: t.kinds, input: t.sample.input, message: t.sample.message })) : []
  const agentNeeded = queryNeeded.length + manualSources.length + judge.length + reread.length + todoCompanies.length + heal.length > 0
  const rt = task === 'update-jobs' ? refreshTargets(root, opts.ids ?? null, now) : null
  const refresh = rt ? { sources: rt.targets.length, jobs: new Set(rt.targets.map((t) => t.job.id)).size, left: rt.left } : null
  return { task, queryNeeded, manualSources, judge, reread, companies: todoCompanies, companiesLeft, commute, heal, agentNeeded, refresh }
}
