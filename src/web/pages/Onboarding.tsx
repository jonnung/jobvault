// 처음 설정: 에이전트 확인 → 이력서(올리면 바로 읽음) → 나에 대해 → 찾는 조건 → 조사할 곳
import { useEffect, useState } from 'react'
import { LockSimple, CheckCircle, WarningCircle } from '@phosphor-icons/react'
import type { VaultState } from '../lib/types.ts'
import { api, type AgentInfo } from '../lib/api.ts'
import { MeForm, PreferencesForm } from '../components/profileForms.tsx'
import { AgentPicker, RunLog, BrowserCheck, useBrowser } from '../components/Run.tsx'
import { useSave, SaveStatus } from '../components/forms.tsx'
import { useSkills } from '../components/skills/useSkills.ts'
import { SkillGrid } from '../components/skills/SkillGrid.tsx'
import { CareerSites } from '../components/skills/CareerSites.tsx'
import { saveSettings } from '../lib/settings.ts'
import { ResumeUploadBox } from './ProfileParts.tsx'

const STEPS = [
  ['준비', '에이전트와 ego lite'],
  ['이력서', '선택, 없으면 건너뜀'],
  ['나에 대해', '이름과 지금 상황'],
  ['찾는 공고', '직무, 경력, 지역'],
  ['조사할 곳', '사이트 고르기'],
] as const

export function Onboarding({ state, onDone }: { state: VaultState; onDone: () => void }) {
  const start = state.singles.me ? (state.singles.preferences ? 4 : 3) : 0
  const [step, setStep] = useState(start)
  const skills = useSkills()
  const next = () => setStep((s) => Math.min(s + 1, STEPS.length - 1))
  const prev = () => setStep((s) => Math.max(s - 1, 0))

  const [agents, setAgents] = useState<AgentInfo[] | null>(null)
  const [agent, setAgent] = useState<string>(state.singles.settings?.defaultAgent ?? 'claude-code')
  const [importRun, setImportRun] = useState<string | null>(null)
  const save = useSave()
  const agentSave = useSave() // 준비 단계 저장 알림이 다음 단계에 남지 않게 따로 둔다
  const browser = useBrowser()

  const loadAgents = (fresh: boolean) => api.agents(fresh).then((a) => {
    setAgents(a)
    const ready = a.filter((x) => x.ready)
    if (!fresh && !state.singles.settings?.defaultAgent && ready.length > 0 && !ready.some((x) => x.id === agent)) setAgent(ready[0]!.id)
  })
  useEffect(() => { void loadAgents(false) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 조사할 곳 단계에 처음 오면, 로그인이 필요 없는 공고 사이트 몇 곳을 켜 둔다(끄고 켜기는 바로 아래에서)
  const sourceSkills = (skills ?? []).filter((s) => s.kind === 'source' && s.name !== 'source-career-pages')
  const anyOn = Object.values(state.singles.sources?.skills ?? {}).some((x) => x.enabled)
  const [seeded, setSeeded] = useState(false)
  useEffect(() => {
    if (step !== 4 || seeded || skills === null) return
    setSeeded(true)
    if (anyOn) return
    // 공고가 많은 곳부터. 신입이면 신입과 인턴 공고가 많은 링커리어를 넣는다
    const prefer = state.singles.me?.stage === 'new' ? ['source-wanted', 'source-saramin', 'source-linkareer'] : ['source-wanted', 'source-saramin', 'source-jumpit']
    const open = sourceSkills.filter((s) => !s.needs.includes('login'))
    const pick = [...open.filter((s) => prefer.includes(s.name)), ...open.filter((s) => !prefer.includes(s.name))].slice(0, 3)
    void Promise.all(pick.map((s) => api.setSource(s.name, true)))
  }, [step, skills]) // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = agents?.find((a) => a.id === agent && a.ready) ?? null
  const run = importRun ? state.runs[importRun] : undefined
  const analyzing = run?.status === 'running'

  const saveAgent = () => {
    if (!chosen) return
    void agentSave.run(() => saveSettings({ defaultAgent: chosen.id })).then((ok) => { if (ok) next() })
  }

  const analyze = () => {
    if (!chosen) return
    void save.run(async () => {
      const r = await api.startRun({ agent: chosen.id, task: 'import-resume' })
      setImportRun(r.id)
    }, '이력서를 읽기 시작했습니다')
  }

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg-subtle)', padding: '40px 24px 64px', boxSizing: 'border-box' }}>
      <div style={{ maxWidth: 760, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 28 }}>
        <div className="app-brand" style={{ padding: 0 }}>
          <span className="app-brand__mark"><LockSimple size={16} weight="bold" aria-hidden /></span>
          <div><div className="app-brand__name">구직관리</div><div className="app-brand__sub">처음 설정</div></div>
        </div>

        <ol className="ui-stepper" aria-label="설정 단계">
          {STEPS.map(([title, desc], i) => (
            <li className="ui-stepper__step" key={title} data-state={i < step ? 'done' : undefined} aria-current={i === step ? 'step' : undefined}>
              <span className="ui-stepper__marker">
                <span className="ui-stepper__num" aria-hidden>{i + 1}</span>
                <svg className="ui-stepper__check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M20 6 9 17l-5-5" pathLength={1} /></svg>
              </span>
              <span className="ui-stepper__body"><span className="ui-stepper__title">{title}</span><span className="ui-stepper__desc">{desc}</span></span>
            </li>
          ))}
        </ol>

        <section style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius-xl)', padding: 32, display: 'flex', flexDirection: 'column', gap: 24 }}>
          {step === 0 ? (
            <>
              <Head title="먼저 이 컴퓨터를 확인합니다" text="조사와 이력서 읽기는 내 컴퓨터의 Claude Code나 Codex CLI가 하고, 사이트는 ego lite 브라우저로 읽습니다. 에이전트는 API 키가 아니라 구독 계정으로 로그인된 것만 씁니다." />
              <AgentPicker agents={agents} agent={agent} onPick={setAgent} onRecheck={() => void loadAgents(true)} legend="쓸 에이전트" />
              <div className="app-ready">
                <span className="app-ready__label">브라우저</span>
                <BrowserCheck info={browser.info} onRecheck={browser.recheck} />
              </div>
              <div className="app-toolbar">
                <SaveStatus state={agentSave.state} />
                <span style={{ flex: 1 }} />
                {agents !== null && !chosen ? <button type="button" className="ui-btn ui-btn--ghost" onClick={next}>에이전트 없이 계속</button> : null}
                <button type="button" className="ui-btn ui-btn--primary" disabled={!chosen} onClick={saveAgent}>다음</button>
              </div>
            </>
          ) : null}
          {step === 1 ? (
            <>
              <Head
                title="이력서가 있으면 올려 주세요"
                text={chosen
                  ? `올리면 ${chosen.label}가 바로 읽고 이름, 경력, 기술, 프로젝트를 채웁니다. 아직 없으면 건너뛰고 다음 단계에서 직접 적으면 됩니다. 이력서는 나중에 이력서 화면에서 올려도 됩니다.`
                  : '아직 없으면 건너뛰어도 됩니다. 에이전트가 없어서 지금 올리면 파일만 보관하고, 나중에 이력서 화면에서 읽게 할 수 있습니다.'} />
              {run ? <><AnalyzeStatus status={run.status} errors={run.errors} /><RunLog runId={run.id} running={run.status === 'running'} /></> : (
                <ResumeUploadBox firstTime submitLabel={chosen ? '올리고 읽기' : '올리기'} onUploaded={() => { if (chosen) analyze() }} />
              )}
              <div className="app-toolbar">
                <button type="button" className="ui-btn ui-btn--secondary" onClick={prev}>이전</button>
                <SaveStatus state={save.state} />
                <span style={{ flex: 1 }} />
                <button type="button" className={`ui-btn ${run ? 'ui-btn--primary' : 'ui-btn--secondary'}`} disabled={analyzing} onClick={next}>{analyzing ? '읽는 중입니다' : run ? '다음' : '건너뛰기'}</button>
              </div>
            </>
          ) : null}
          {step === 2 ? (
            <>
              <Head
                title={state.singles.me ? '이력서에서 읽은 내용입니다. 맞는지 봐 주세요' : '나에 대해 알려 주세요'}
                text="신입이든 경력이든 다시 시작하든 괜찮습니다. 모두 이 컴퓨터의 data 폴더에만 저장됩니다." />
              <MeForm key={state.singles.me?.updatedAt ?? 'new'} me={state.singles.me} onSaved={next} onBack={prev} submitLabel="저장하고 다음" />
            </>
          ) : null}
          {step === 3 ? (
            <>
              <Head title="어떤 공고를 찾을까요?" text="에이전트는 이 조건으로 공고를 찾고 적합도를 매깁니다. 나중에 찾는 조건 화면에서 바꿀 수 있습니다." />
              <PreferencesForm key={state.singles.preferences ? 'saved' : state.singles.me?.updatedAt ?? 'no-me'} prefs={state.singles.preferences} me={state.singles.me} onSaved={next} onBack={prev} submitLabel="저장하고 조사할 곳 고르기" />
            </>
          ) : null}
          {step === 4 ? (
            <>
              <Head title="어디서 찾을까요?" text="켜 둔 사이트에서만 공고를 찾습니다. 가고 싶은 회사가 있으면 회사 이름이나 채용 페이지 주소를 더해 두세요." />
              <SkillGrid skills={sourceSkills} state={state} loading={skills === null} empty="아직 공고 소스 스킬이 없습니다. git pull로 받으면 나타납니다." />
              <h3 className="ui-heading ui-heading--3" style={{ margin: 0 }}>회사 채용 사이트</h3>
              <CareerSites state={state} />
              <div className="app-toolbar">
                <button type="button" className="ui-btn ui-btn--secondary" onClick={prev}>이전</button>
                <span style={{ flex: 1 }} />
                {anyOn ? null : <span className="app-muted">사이트를 하나 이상 켜 주세요</span>}
                <button type="button" className="ui-btn ui-btn--primary" disabled={!state.singles.me || !state.singles.preferences || !anyOn} onClick={onDone}>시작하기</button>
              </div>
            </>
          ) : null}
        </section>
        {step === 0 ? <a className="ui-btn ui-btn--secondary" href="#/jobs">먼저 URL로 공고 추가하기</a> : null}
        <p className="app-saved" style={{ justifyContent: 'center' }}><LockSimple size={14} aria-hidden />입력한 내용은 data 폴더에만 저장됩니다. 에이전트에게 맡긴 내용은 그 에이전트 회사의 서비스로 전달됩니다</p>
      </div>
    </div>
  )
}

function AnalyzeStatus({ status, errors }: { status: string; errors: string[] }) {
  if (status === 'running') {
    return <p className="app-saved" role="status"><span className="ui-spinner" aria-hidden />이력서를 읽고 있습니다. 보통 몇 분 걸립니다.</p>
  }
  if (status === 'done') {
    return <p className="app-saved"><CheckCircle size={18} color="var(--success)" aria-hidden />다 읽었습니다. 다음 단계에서 채운 내용을 봐 주세요.</p>
  }
  return (
    <div className="ui-alert ui-alert--warning" role="alert">
      <WarningCircle size={20} aria-hidden />
      <div className="ui-alert__body"><div className="ui-alert__text">이력서를 다 읽지 못했습니다. {errors[0] ?? ''} 다음 단계에서 직접 적어도 됩니다.</div></div>
    </div>
  )
}

function Head({ title, text }: { title: string; text: string }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <h1 className="ui-heading ui-heading--1" style={{ margin: 0 }}>{title}</h1>
      <p style={{ margin: 0, color: 'var(--text-2)' }}>{text}</p>
    </div>
  )
}
