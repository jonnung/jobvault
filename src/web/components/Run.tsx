import { registeredJobs } from '../../core/notify.ts'
import { presets, savedTier, tiers, tierLabels, type Tier } from '../../shared/presets.ts'
// 에이전트 실행: 고르기 창(로그인 확인 포함)과 진행 표시
import { createContext, useId, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { X, CaretUp, MagnifyingGlass, Pause, Info, CheckCircle, WarningCircle, ArrowSquareOut, ArrowClockwise, LockSimple, ChatText, Wrench } from '@phosphor-icons/react'
import type { Run, VaultState } from '../lib/types.ts'
import { api, type AgentInfo, type BrowserInfo, type LogLine, type Todo } from '../lib/api.ts'
import { Badge } from './ui.tsx'
import { runStatusLabel, runStatusTone } from '../lib/labels.ts'
import { useSave, SaveStatus } from './forms.tsx'

export type RunTask = 'find-jobs' | 'update-jobs' | 'rescore-jobs' | 'import-resume' | 'update-application' | 'prep-application'
type Request = { task: RunTask; target?: string | null; ids?: string[]; note?: string | null }

const TASK_TITLE: Record<RunTask | 'import-job' | 'research-company' | 'commute', string> = {
  'research-company': '회사 조사',
  commute: '출퇴근',
  'find-jobs': '새 공고 찾기',
  'update-jobs': '공고 업데이트',
  'import-job': 'URL 공고 평가·회사 조사',
  'rescore-jobs': '적합도 다시 매기기',
  'import-resume': '이력서 읽기',
  'update-application': '지원 기록 채우기',
  'prep-application': '지원 준비',
}

const Ctx = createContext<(r: Request) => void>(() => {})
export const useRunAgent = () => useContext(Ctx)

export function RunProvider({ state, children }: { state: VaultState | null; children: ReactNode }) {
  const [req, setReq] = useState<Request | null>(null)
  return (
    <Ctx.Provider value={setReq}>
      {children}
      {req && state ? <RunDialog req={req} state={state} onClose={() => setReq(null)} /> : null}
    </Ctx.Provider>
  )
}

function RunDialog({ req, state, onClose }: { req: Request; state: VaultState; onClose: () => void }) {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null)
  const [choices, setChoices] = useState(() => ({ codex: savedTier('codex', state.singles.settings), 'claude-code': savedTier('claude-code', state.singles.settings) }))
  const [agent, setAgent] = useState<AgentInfo['id']>(state.singles.settings?.defaultAgent ?? 'claude-code')
  const [login, setLogin] = useState<{ name: string; label: string; status: string }[] | null>(null)
  const [skip, setSkip] = useState<string[]>([])
  const [checking, setChecking] = useState(false)
  const save = useSave()
  const needsLoginCheck = req.task === 'update-jobs' || req.task === 'find-jobs'
  const [todo, setTodo] = useState<Todo | null>(null)
  useEffect(() => {
    if (req.task === 'find-jobs' || req.task === 'update-jobs') void api.todo(req.task, req.ids).then(setTodo).catch(() => setTodo(null))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const needsBrowser = req.task !== 'rescore-jobs' && req.task !== 'import-resume' && req.task !== 'update-application' && req.task !== 'prep-application'
  const browser = useBrowser()
  const noBrowser = needsBrowser && browser.info !== null && !browser.info.installed
  const sourceOn = Object.entries(state.singles.sources?.skills ?? {}).some(([k, v]) => v.enabled && k.startsWith('source-'))
  const noSource = req.task === 'find-jobs' && !sourceOn

  useEffect(() => {
    void api.agents().then(setAgents).catch((e) => save.run(() => Promise.reject(e)))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const recheck = async () => {
    setChecking(true)
    try {
      const r = await api.loginCheck(req.task === 'update-jobs' ? 'company' : 'source')
      setLogin(r.result)
    } catch (e) {
      setLogin([])
      save.run(() => Promise.reject(e))
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => { if (needsLoginCheck) void recheck() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const blocked = (login ?? []).filter((l) => l.status === 'login_required' && !skip.includes(l.name))
  const enabledSources = Object.entries(state.singles.sources?.skills ?? {}).filter(([, v]) => v.enabled).map(([k]) => k)

  return (
    <div className="ui-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section className="ui-dialog ui-dialog--lg" role="dialog" aria-modal="true" aria-labelledby="run-title">
        <div className="ui-dialog__head">
          <h2 className="ui-dialog__title" id="run-title">{TASK_TITLE[req.task]}</h2>
          <button type="button" className="ui-dialog__close" aria-label="닫기" onClick={onClose}><X size={18} /></button>
        </div>
        <div className="ui-dialog__body" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <RunPreview req={req} state={state} todo={todo} />

          {needsLoginCheck && (checking || (login && login.length > 0)) ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span style={{ font: '500 13px/20px var(--font-sans)', color: 'var(--text-2)' }}>로그인이 필요한 곳</span>
              {checking ? <span className="app-saved"><span className="ui-spinner" aria-hidden />ego lite에서 로그인 상태를 확인하는 중</span> : null}
              {(login ?? []).map((l) => (
                <div className="app-todo__row" key={l.name} style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-md)' }}>
                  {l.status === 'ok' ? <CheckCircle size={20} color="var(--success)" aria-hidden /> : <WarningCircle size={20} color="var(--warning)" aria-hidden />}
                  <div className="app-todo__what"><span className="app-todo__title">{l.label}</span><span className="app-todo__meta">{l.name}</span></div>
                  {l.status === 'ok' ? <Badge tone="success">로그인됨</Badge> : skip.includes(l.name) ? <Badge>이번에는 뺌</Badge> : (
                    <>
                      <Badge tone="warning">{l.status === 'login_required' ? '로그인 필요' : '확인 못 함'}</Badge>
                      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => void save.run(() => api.loginOpen(l.name), 'ego lite에 로그인 창을 열었습니다. 직접 로그인한 뒤 다시 확인을 눌러 주세요')}><ArrowSquareOut size={14} aria-hidden />로그인 창 열기</button>
                      <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setSkip([...skip, l.name])}>빼고 조사</button>
                    </>
                  )}
                </div>
              ))}
              {login && login.some((l) => l.status !== 'ok') ? <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" style={{ alignSelf: 'flex-start' }} onClick={() => void recheck()}><ArrowClockwise size={14} aria-hidden />로그인했습니다, 다시 확인</button> : null}
              <span className="app-saved"><LockSimple size={14} aria-hidden />비밀번호는 jobvault와 에이전트가 받지 않습니다. 로그인은 ego lite 창에서 직접 합니다.</span>
            </div>
          ) : null}

          {noBrowser ? <BrowserCheck info={browser.info} onRecheck={browser.recheck} /> : null}
          <AgentPicker agents={agents} agent={agent} onPick={setAgent} onRecheck={() => void api.agents(true).then(setAgents)} onSettings={onClose} />
          {agent !== 'model' && <PresetPicker agent={agent} value={choices[agent]} onPick={(tier) => setChoices({ ...choices, [agent]: tier })} />}
          <span className="app-saved">선택은 이번 실행에만 적용됩니다.</span>

          <div className="ui-alert" role="note">
            <Info size={20} aria-hidden />
            <div className="ui-alert__body"><div className="ui-alert__text">{needsBrowser ? '사이트는 ego lite로 읽고, ' : ''}에이전트는 이 저장소의 스킬로 일해 결과를 data 폴더에 씁니다. 에이전트가 읽는 내용은 그 에이전트를 만든 회사의 서비스로 전달됩니다.</div></div>
          </div>
        </div>
        <div className="ui-dialog__foot">
          <span style={{ marginRight: 'auto' }}><SaveStatus state={save.state} /></span>
          <button type="button" className="ui-btn ui-btn--secondary" onClick={onClose}>취소</button>
          <button type="button" className="ui-btn ui-btn--primary" disabled={!agents?.some((a) => a.ready && a.id === agent) || checking || blocked.length > 0 || noBrowser || noSource}
            onClick={() => void save.run(async () => { await api.startRun({ agent, preset: agent === 'model' ? undefined : choices[agent], task: req.task, target: req.target ?? null, note: req.note ?? null, ids: req.ids, skipLogin: skip }); onClose() }, '시작했습니다')}>
            {blocked.length > 0 ? '로그인이 필요합니다' : '시작'}
          </button>
        </div>
      </section>
    </div>
  )
}

const PHASE_LABEL: Record<string, string> = {
  prepare: '검색 조건 정하기', collect: '사이트 읽기', refresh: '공고 다시 확인', judge: '공고 고르기',
  reread: '바뀐 공고 다시 읽기', company: '회사 조사', commute: '출퇴근',
}
const stepName = (s: Run['steps'][number]) => {
  const phase = s.phase ? PHASE_LABEL[s.phase] : null
  const who = s.skill === 'jobs' || s.skill === s.phase ? null : s.skill.replace(/^source-/, '')
  return [phase, who].filter(Boolean).join(', ') || s.skill
}

// 진행 중이거나 방금 끝난 조사를 화면 아래에 고정해 보여 준다. 누르면 단계와 에이전트 기록이 펼쳐진다
export function RunDock({ state }: { state: VaultState }) {
  const runs = Object.values(state.runs).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  const latest = runs[0]
  const [hidden, setHidden] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const save = useSave()
  if (!latest || hidden === latest.id) return null
  const finishedLongAgo = latest.finishedAt && Date.now() - Date.parse(latest.finishedAt) > 10 * 60_000
  if (latest.status !== 'running' && finishedLongAgo) return null
  const running = latest.status === 'running'
  const total = latest.steps.length
  const done = latest.steps.filter((s) => s.status === 'done' || s.status === 'failed' || s.status === 'skipped').length
  const added = registeredJobs(latest.steps)
  const now = latest.steps.findLast((s) => s.status === 'running') ?? latest.steps.at(-1)
  const nowText = now ? [stepName(now), now.note].filter(Boolean).join(': ') : '준비하고 있습니다'
  const title = TASK_TITLE[latest.task as RunTask] ?? latest.task
  return (
    <section className="app-dock" aria-label="조사 진행" data-open={open ? 'true' : undefined}>
      {total > 0 ? <div className="app-dock__progress" role="progressbar" aria-label="끝난 단계" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} style={{ ['--_v' as string]: done / total }} /> : null}
      {open ? (
        <div className="app-dock__detail" id="run-detail">
          <ExecutionInfo run={latest} />
          <StepRows run={latest} />
          <RunLog runId={latest.id} running={running} />
          {latest.errors.length > 0 ? <ul className="app-issues">{latest.errors.slice(0, 5).map((e, i) => <li key={i}>{e}</li>)}</ul> : null}
        </div>
      ) : null}
      <div className="app-dock__bar">
        <button type="button" className="app-dock__toggle" aria-expanded={open} aria-controls="run-detail" onClick={() => setOpen((o) => !o)}>
          {running ? <span role="status" className="app-dock__state"><span className="ui-spinner" aria-hidden /><span className="ui-sr-only">진행 중</span></span> : <Badge tone={runStatusTone[latest.status]}>{runStatusLabel[latest.status]}</Badge>}
          <span className="app-dock__title">{title}</span>
          <span className="app-dock__now">{running ? nowText : latest.task === 'find-jobs' ? `단계 ${done}/${total}, 새로 더한 공고 ${added}건` : `단계 ${done}/${total}`}</span>
          {running && total > 0 ? <span className="app-dock__count">{done}/{total}</span> : null}
          <CaretUp size={16} className="app-dock__caret" aria-hidden />
          <span className="ui-sr-only">{open ? '자세히 접기' : '자세히 보기'}</span>
        </button>
        <SaveStatus state={save.state} />
        {running
          ? <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => void save.run(() => api.stopRun(latest.id), '멈췄습니다')}><Pause size={14} aria-hidden />멈추기</button>
          : <button type="button" className="ui-btn ui-btn--ghost ui-btn--icon ui-btn--sm" aria-label="닫기" onClick={() => setHidden(latest.id)}><X size={14} /></button>}
      </div>
    </section>
  )
}

function StepRows({ run }: { run: Run }) {
  if (run.steps.length === 0) return null
  const label = { pending: '기다림', running: '하는 중', done: '끝남', failed: '실패', skipped: '건너뜀' } as const
  const tone = { pending: 'neutral', running: 'info', done: 'success', failed: 'danger', skipped: 'neutral' } as const
  return (
    <ol className="app-steps">
      {run.steps.map((s, i) => (
        <li className="app-steps__row" key={`${s.phase ?? ''}-${s.skill}-${i}`}>
          <span className="app-steps__name">{stepName(s)}</span>
          <span><Badge tone={tone[s.status]}>{label[s.status]}</Badge></span>
          <span className="app-steps__note">{s.note || (s.phase === 'collect' ? `수집 ${s.added}건` : s.added || s.updated ? `더함 ${s.added}, 고침 ${s.updated}` : '')}</span>
        </li>
      ))}
    </ol>
  )
}

const AUTH_BADGE = {
  subscription: ['success', '구독 로그인됨'],
  'free-plan': ['warning', '무료 계정'],
  'api-key': ['warning', 'API 키 로그인'],
  'logged-out': ['warning', '로그인 필요'],
  unknown: ['warning', '확인 못 함'],
} as const

// 설치 안내 문서. 설치 명령과 로그인 방법은 서버가 note에 적어 준다
const INSTALL_DOC: Record<string, string> = { 'claude-code': 'https://docs.claude.com/claude-code', codex: 'https://github.com/openai/codex' }

// 이 컴퓨터의 에이전트 고르기. 하네스는 설치돼 있고 로그인된 것만, 모델 직접 호출은 설정이 된 것만 고를 수 있다
export function AgentPicker({ agents, agent, onPick, onRecheck, onSettings, legend = '어떤 에이전트로 할까요?' }: { agents: AgentInfo[] | null; agent: string; onSettings?: () => void; onPick: (id: AgentInfo['id']) => void; onRecheck: () => void; legend?: string }) {
  const name = useId()
  const openSettings = () => {
    onSettings?.()
    window.location.hash = '#/sources'
    requestAnimationFrame(() => document.getElementById('model-settings')?.scrollIntoView())
  }
  return (
    <fieldset className="ui-selectable-card-group">
      <legend>{legend}</legend>
      {agents === null ? <div className="ui-skeleton" style={{ height: 64 }} /> : agents.map((a) => {
        const badge = a.id === 'model'
          ? (a.ready ? (['success', '준비됨'] as const) : (['warning', '설정 필요'] as const))
          : a.installed ? AUTH_BADGE[a.auth] : (['neutral', '찾지 못함'] as const)
        const [tone, text] = badge
        return (
          <label className="ui-selectable-card" key={a.id}>
            <input className="ui-selectable-card__input" type="radio" name={name} value={a.id} checked={agent === a.id} disabled={!a.ready} onChange={() => onPick(a.id)} />
            <span className="ui-selectable-card__body">
              <span className="ui-selectable-card__head">{a.label} <Badge tone={tone}>{text}</Badge></span>
              <span className="ui-selectable-card__desc">{a.id === 'model' ? [!a.ready && a.plan, !a.ready && a.version, a.note].filter(Boolean).join(' · ') : [a.version ? `버전 ${a.version}` : null, a.ready ? null : a.note].filter(Boolean).join('. ')}{!a.installed && INSTALL_DOC[a.id] ? <> <a className="app-link-text" href={INSTALL_DOC[a.id]} target="_blank" rel="noreferrer noopener">설치 안내</a></> : null}{a.id === 'model' ? <> <a className="app-link-text" href="#/sources" onClick={openSettings}>설정 열기</a></> : null}</span>
            </span>
            <span className="ui-selectable-card__mark" aria-hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg></span>
          </label>
        )
      })}
      {agents && agents.some((a) => !a.ready) ? (
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" style={{ gridColumn: '1 / -1', justifySelf: 'start' }} onClick={onRecheck}><ArrowClockwise size={14} aria-hidden />{agents.filter((a) => a.id !== 'model').some((a) => a.installed) ? '로그인했습니다, 다시 확인' : '설치했습니다, 다시 확인'}</button>
      ) : null}
    </fieldset>
  )
}

// 에이전트가 하는 일을 실시간으로: 말, 쓴 도구, 오류. 진행 중에는 1.5초마다 다시 읽는다
export function RunLog({ runId, running }: { runId: string; running: boolean }) {
  const [lines, setLines] = useState<LogLine[] | null>(null)
  const box = useRef<HTMLOListElement>(null)
  const stick = useRef(true) // 맨 아래를 보고 있을 때만 새 줄을 따라 내려간다

  useEffect(() => {
    let alive = true
    const load = () => void api.runLog(runId).then((l) => { if (alive) setLines(l) })
    load()
    if (!running) return () => { alive = false }
    const t = setInterval(load, 1500)
    return () => { alive = false; clearInterval(t) }
  }, [runId, running])

  useEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [lines])

  if (lines === null) return null
  const icon = { say: <ChatText size={16} aria-hidden />, tool: <Wrench size={16} aria-hidden />, error: <WarningCircle size={16} aria-hidden />, done: <CheckCircle size={16} aria-hidden /> }
  return (
    <section className="app-runlog" aria-label="에이전트가 하는 일">
      <div className="app-runlog__head">
        <span>에이전트가 하는 일</span>
        {running ? <span className="app-runlog__live">실시간</span> : null}
      </div>
      {lines.length === 0 ? <p className="app-runlog__empty">{running ? '에이전트가 준비하고 있습니다' : '남은 기록이 없습니다'}</p> : (
        <ol className="app-runlog__list" ref={box} aria-live="polite"
          onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24 }}>
          {lines.map((l, i) => (
            <li className={`app-runlog__line app-runlog__line--${l.kind}`} key={i}>
              <span className="app-runlog__icon">{icon[l.kind]}</span>
              <div className="app-runlog__body">
                <span className="app-runlog__text">{l.text}</span>
                {l.detail ? <code className="app-runlog__detail">{l.detail}</code> : null}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

// ego lite 확인. 공고와 회사 조사, 출퇴근 재기에 꼭 필요하다. 없으면 설치 방법을 보인다
export function useBrowser() {
  const [info, setInfo] = useState<BrowserInfo | null>(null)
  const load = (fresh: boolean) => void api.browser(fresh).then(setInfo).catch(() => setInfo({ installed: false, version: null, path: null }))
  useEffect(() => { load(false) }, [])
  return { info, recheck: () => load(true) }
}

export function BrowserCheck({ info, onRecheck }: { info: BrowserInfo | null; onRecheck: () => void }) {
  if (info === null) return <div className="ui-skeleton" style={{ height: 56 }} />
  if (info.installed) {
    return (
      <div className="app-browser">
        <CheckCircle size={20} color="var(--success)" aria-hidden />
        <span><b>ego lite</b> 설치됨{info.version ? ` (버전 ${info.version})` : ''}</span>
      </div>
    )
  }
  return (
    <div className="ui-alert ui-alert--warning" role="alert">
      <WarningCircle size={20} aria-hidden />
      <div className="ui-alert__body">
        <div className="ui-alert__title">ego lite가 없습니다</div>
        <div className="ui-alert__text">공고와 회사 조사, 출퇴근 재기는 ego lite 브라우저로 사이트를 읽습니다. 화면 보기와 지원 관리는 없어도 됩니다.</div>
        <ol className="app-steps">
          <li><a href="https://lite.ego.app/" target="_blank" rel="noreferrer noopener">lite.ego.app</a>에서 설치 파일을 받아 설치합니다.</li>
          <li>ego lite를 열고 처음 설정을 끝냅니다.</li>
          <li>아래 「설치했습니다, 다시 확인」을 누릅니다. 그래도 안 보이면 <code>./jobvault</code>를 다시 켭니다.</li>
        </ol>
        <div><button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={onRecheck}><ArrowClockwise size={14} aria-hidden />설치했습니다, 다시 확인</button></div>
      </div>
    </div>
  )
}

// 실행 전에 무엇을 얼마나 하는지 보인다
function RunPreview({ req, state, todo }: { req: Request; state: VaultState; todo: Todo | null }) {
  const [skills, setSkills] = useState<{ name: string; label: string }[]>([])
  useEffect(() => { void api.skills().then(setSkills).catch(() => {}) }, [])
  const enabled = Object.entries(state.singles.sources?.skills ?? {}).filter(([, v]) => v.enabled).map(([k]) => k)
  const search = state.singles.settings?.search ?? { sort: 'latest', limitPerSite: 30, limitPerRun: 30 }
  const careers = (state.singles.watchlist?.companies ?? []).filter((c) => c.enabled && c.careersUrl).length
  const label = (name: string) => skills.find((s) => s.name === name)?.label ?? name.replace(/^(source|company)-/, '')
  if (req.task === 'find-jobs') {
    const jobSources = enabled.filter((k) => k.startsWith('source-') && k !== 'source-career-pages')
    const careerOn = enabled.includes('source-career-pages')
    return (
      <div className="app-preview">
        {jobSources.length === 0 && !careerOn
          ? <p>켠 공고 소스가 없습니다. <a className="app-link-text" href="#/sources">조사 설정</a>에서 먼저 켜 주세요.</p>
          : <p>공고 소스 {jobSources.length}곳{careerOn ? `, 회사 채용 사이트 ${careers}곳` : ''}. {search.sort === 'popular' ? '인기순' : '최신순'}, 새 공고 {search.limitPerRun}건까지(켠 사이트가 나눠 읽습니다).</p>}
        {todo && todo.queryNeeded.length > 0 ? <p className="app-muted">처음이거나 찾는 조건이 바뀌어서, 에이전트가 먼저 {todo.queryNeeded.map(label).join(', ')}의 검색 조건을 정합니다.</p> : null}
        {todo && todo.judge.length > 0 ? <p className="app-muted">지난번에 읽어 두고 고르지 못한 공고 {todo.judge.length}건도 이번에 고릅니다.</p> : null}
        {jobSources.length + (careerOn ? 1 : 0) > 0 ? <p className="app-muted">사이트 수와 공고 수에 따라 보통 10~40분 걸립니다. 공고를 고르고 적합도를 매기는 데 에이전트 구독 사용량을 씁니다. 도중에 멈춰도 그때까지 찾은 공고는 남습니다.</p> : null}
      </div>
    )
  }
  if (req.task === 'update-jobs') {
    if (!todo) return <div className="ui-skeleton" style={{ height: 48 }} />
    const bySkill = new Map<string, number>()
    for (const c of todo.companies) bySkill.set(c.skill, (bySkill.get(c.skill) ?? 0) + 1)
    const rows = [
      todo.refresh ? `공고 ${todo.refresh.jobs}건 다시 확인${todo.refresh.left ? `(남은 출처 ${todo.refresh.left}곳은 다음에)` : ''}` : null,
      ...[...bySkill].map(([k, n]) => `${label(k)} ${n}곳 조사${todo.companiesLeft[k] ? `(남은 ${todo.companiesLeft[k]}곳)` : ''}`),
      todo.commute.length ? `출퇴근 ${todo.commute.length}곳` : null,
      todo.reread.length ? `바뀐 공고 ${todo.reread.length}건 다시 읽기` : null,
    ].filter(Boolean)
    return (
      <div className="app-preview">
        {rows.length > 0 ? <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul> : <p>지금 다시 확인할 공고나 조사할 회사가 없습니다. 24시간 안에 확인한 공고는 건너뜁니다.</p>}
        <p className="app-muted">공고 다시 확인과 출퇴근 재기는 에이전트 없이 합니다. 에이전트는 바뀐 공고 다시 읽기와 회사 조사가 있을 때만 띄웁니다.</p>
      </div>
    )
  }
  if (req.task === 'rescore-jobs') {
    return (
      <div className="app-preview">
        {req.ids?.length
          ? <p>고른 공고 {req.ids.length}건의 적합도를 지금 이력으로 다시 매깁니다.</p>
          : <>
            <p>적합도가 낡은 공고를 지금 이력으로 다시 매깁니다.</p>
            <p className="app-muted">40건씩 나누어 마지막 공고까지 자동으로 진행합니다.</p>
          </>}
      </div>
    )
  }
  if (req.task === 'update-application' && req.note) {
    return (
      <div className="app-preview">
        <p>이 내용을 읽고 지원 기록의 단계, 다음 일정, 기록, 결과를 채웁니다.</p>
        <blockquote className="app-preview__quote">{req.note}</blockquote>
      </div>
    )
  }
  if (req.task === 'prep-application') {
    return (
      <div className="app-preview">
        <p>이 공고의 요건과 내 이력을 맞춰, 강조할 경험과 부족한 점, 면접에서 물을 것을 정리합니다. 이력에 있는 사실만 씁니다.</p>
        <p className="app-muted">이미 만든 준비 메모가 있으면 새로 만든 것으로 바뀝니다.</p>
      </div>
    )
  }
  return null
}

export function PresetPicker({ agent, value, onPick }: { agent: keyof typeof presets; value: Tier; onPick: (tier: Tier) => void }) {
  const name = useId()
  return (
    <fieldset className="ui-selectable-card-group">
      <legend>판단에 쓰는 모델</legend>
      {tiers.map((tier) => {
        const item = presets[agent][tier]
        return (
          <label className="ui-selectable-card" key={tier}>
            <input type="radio" className="ui-selectable-card__input" name={name} value={tier} checked={value === tier} onChange={() => onPick(tier)} />
            <span className="ui-selectable-card__body">
              <span className="ui-selectable-card__head">{tierLabels[tier]} · {item.label}</span>
              <span className="ui-selectable-card__desc">
                {'effort' in item && `추론 ${item.effort} · Standard · `}
                {tier === 'precise' ? '복잡한 분석과 정밀한 판단' : agent === 'codex' ? '일상적인 조사와 사용량 절약' : '일상적인 공고 조사와 대량 처리'}
              </span>
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}

const agentNames = { codex: 'Codex CLI', 'claude-code': 'Claude Code', model: 'AI 모델 직접 호출', other: '기타' }
function executionTitle(run: Run) {
  const e = run.execution
  return [agentNames[run.agent], e?.provider, e?.preset && tierLabels[e.preset], e?.model, e?.effort].filter(Boolean).join(' / ')
}

function ExecutionInfo({ run }: { run: Run }) {
  const e = run.execution
  const labels = { input: '입력', cachedInput: '캐시 입력', cacheWrite: '캐시 쓰기', output: '출력', reasoning: '추론' }
  return (
    <div style={{ overflowWrap: 'anywhere' }}>
      <div>{executionTitle(run)}</div>
      {e?.reportedModels?.length ? <div>CLI 보고 모델 · {e.reportedModels.join(', ')}</div> : null}
      {e?.usage && <div>토큰 · {Object.entries(e.usage).map(([k, n]) => `${labels[k as keyof typeof labels]} ${n.toLocaleString()}`).join(' · ')}</div>}
    </div>
  )
}

export function RunHistory({ state }: { state: VaultState }) {
  const [limit, setLimit] = useState(10)
  const runs = Object.values(state.runs).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  if (!runs.length) return <span className="app-saved">아직 실행 기록이 없습니다.</span>
  return <>
    {runs.slice(0, limit).map((r) => (
      <details key={r.id} style={{ paddingBlock: 10, borderBottom: '1px solid var(--border)' }}>
        <summary style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}>
          {new Date(r.startedAt).toLocaleString()} · {TASK_TITLE[r.task as RunTask] ?? r.task} · {executionTitle(r)} <Badge tone={runStatusTone[r.status]}>{runStatusLabel[r.status]}</Badge>
        </summary>
        <p>{r.id} · 시작 {new Date(r.startedAt).toLocaleString()} {r.finishedAt && `· 종료 ${new Date(r.finishedAt).toLocaleString()}`}</p>
        <ExecutionInfo run={r} />
        <StepRows run={r} />
        {r.errors.map((error, i) => <p key={i}>{error}</p>)}
      </details>
    ))}
    {runs.length > limit && <button className="ui-btn ui-btn--secondary" onClick={() => setLimit(limit + 10)}>더 보기</button>}
  </>
}
