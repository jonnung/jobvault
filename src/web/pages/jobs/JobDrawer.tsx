// 공고 상세 서랍
import { useEffect, useState } from 'react'
import { X, CheckCircle, WarningCircle } from '@phosphor-icons/react'
import { SourceTag } from '../../components/SiteIcon.tsx'
import { jobFlags } from '../../components/JobFlags.tsx'
import { HiringSteps } from '../../components/Hiring.tsx'
import { Drawer, DSection, PeekLink, DecisionStrip } from '../../components/Drawer.tsx'
import { Badge, Chips } from '../../components/ui.tsx'
import { useSave, useDebounced, SaveStatus } from '../../components/forms.tsx'
import { ApplyOriginalButton, AppliedAsk } from '../../components/ApplyButtons.tsx'
import { useRunAgent } from '../../components/Run.tsx'
import { KeyHint, TRIAGE_OPTS, useTriage, type TriageApi } from '../../components/JobTriage.tsx'
import { Commute } from '../../components/CommuteLazy.tsx'
import { api, errorText } from '../../lib/api.ts'
import { href } from '../../lib/router.ts'
import { appForJob } from '../../lib/apply.ts'
import { daysUntil, experienceText, monthDay, monthDayTime, relativeIso } from '../../lib/format.ts'
import { employmentLabel, remoteLabel, verdictText, verdictTone } from '../../lib/labels.ts'
import { placeLine, stationAccess, routeText } from '../../lib/access.ts'
import { fitLevel, type FitLevel } from '../../../shared/fit.ts'
import { basisAt, fitIsStale } from '../../lib/freshness.ts'
import type { Job, VaultState } from '../../lib/types.ts'

const FIT_TONE: Record<FitLevel, 'good' | 'none' | 'warn'> = { high: 'good', mid: 'none', low: 'warn' }

// 두 목록을 나란히 둘지: 길이가 비슷할 때만. 많이 다르면 짧은 쪽 아래가 비어 보여서 위아래로 쌓는다
function sideBySide(a: number, b: number): boolean {
  return a > 0 && b > 0 && Math.max(a, b) <= Math.min(a, b) * 1.6 + 1
}

// 목록에서 연 상세의 이전, 다음. at은 목록에서 몇 번째인지(0부터, 목록에 없으면 -1)
type JobNav = { at: number; total: number; go: (delta: 1 | -1) => void }

// 공고 상세. 맨 위는 「지원할까?」에 답하는 판단 띠(적합도, 마감, 출퇴근, 회사 평판),
// 그 아래로 판단 근거, 하는 일, 자격, 회사를 읽는 차례로 둔다. 분류와 지원은 머리에 있어 어디서든 누른다
// triage를 받으면 그 쪽(공고 목록)이 분류와 이유 묻기를 맡고, 안 받으면(겹쳐 열린 서랍) 이 서랍이 직접 한다
export function JobDrawer({ receipt, job, state, onClose, level, triage: outer, nav }: { receipt?: Awaited<ReturnType<typeof api.importJob>> | null; job: Job; state: VaultState; onClose: () => void; level?: number; triage?: TriageApi; nav?: JobNav }) {
  const own = useTriage()
  const triage = outer ?? own
  const company = state.companies[job.companyId]
  const flags = jobFlags(job)
  const changeFields = flags.isUp ? job.change!.fields : null
  const run = useRunAgent()
  const basis = basisAt(state)
  // 열어 보면 NEW와 UP을 끈다. 바뀐 곳은 이 창을 여는 동안 보인다
  useEffect(() => {
    if (flags.isNew || flags.isUp) void api.markViewed(job.id).catch(() => {})
  }, [job.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const soon = job.deadline.date ? daysUntil(job.deadline.date) : null
  const limit = state.singles.preferences?.commute.maxMinutes ?? null
  const cm = company?.commute ?? null
  const rep = company?.verdicts.reputation
  const place = placeLine(job.location.text, company)
  const facts = ([
    ['경력', experienceText(job.experience)],
    ['고용 형태', employmentLabel[job.employmentType]],
    ['근무', remoteLabel[job.remote]],
    ['연봉', job.salaryText],
  ] as const).filter(([, v]) => v && v !== '—')
  return (
    <>
    <Drawer onClose={onClose} level={level} labelledBy={`job-title-${job.id}`} focusKey={job.id}>
      <header className="app-dhead">
        <div className="app-dhead__line">
          {job.sources.map((s) => <SourceTag key={s.url} site={s.site} href={s.url} />)}
          {flags.isClosed ? <Badge>마감</Badge> : null}
          {changeFields ? <Badge tone="info">바뀐 곳: {changeFields.join(', ')}</Badge> : null}
          <span style={{ flex: 1 }} />
          {nav ? (
            <span className="app-dnav" role="group" aria-label="목록에서 이동">
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" aria-keyshortcuts="ArrowLeft" title="이전 공고 (←)" disabled={nav.at === 0 || nav.total === 0} onClick={() => nav.go(-1)}><KeyHint>←</KeyHint>이전</button>
              {nav.at >= 0 ? <span className="app-dnav__pos">{nav.at + 1} / {nav.total}</span> : null}
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" aria-keyshortcuts="ArrowRight" title="다음 공고 (→)" disabled={nav.at === nav.total - 1 || nav.total === 0} onClick={() => nav.go(1)}>다음<KeyHint>→</KeyHint></button>
            </span>
          ) : null}
          <button type="button" className="ui-drawer__close" aria-label="상세 닫기" onClick={onClose}><X size={20} /></button>
        </div>
        <h3 className="app-dhead__title" id={`job-title-${job.id}`}>{job.title}</h3>
        <p className="app-dhead__sub">
          <PeekLink item={{ kind: 'company', id: job.companyId }} href={href('companies', job.companyId)}>{company?.name ?? job.companyId}</PeekLink>
          {place ? `, ${place}` : ''}
        </p>
        {job.sources.some(x => x.skill === 'source-ninehire' || x.skill === 'source-url') || receipt || Object.values(state.runs).some(r => r.importJobId === job.id) ?
          <ImportStatus key={job.id} job={job} state={state} receipt={receipt} /> : null}
        <CheckedLine job={job} />
        <div className="app-dhead__actions">
          <TriageControl job={job} triage={triage} showStatus={!outer} />
          <span style={{ flex: 1 }} />
          <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => run({ task: 'rescore-jobs', ids: [job.id] })}>적합도 다시 매기기</button>
          <ApplyButton key={job.id} job={job} state={state} />
        </div>
      </header>
      <div className="ui-drawer__body app-dbody">
        <DecisionStrip label="지원 판단" cells={[
          job.fit ? { k: '적합도', v: job.fit.score, tone: FIT_TONE[fitLevel(job.fit.score)], sub: fitIsStale(job, basis) ? '지금 이력보다 먼저 매김' : job.fit.gaps.length ? `걸리는 점 ${job.fit.gaps.length}개` : '걸리는 점 없음' } : { k: '적합도', v: '—', sub: '아직 매기지 않음' },
          job.deadline.date
            ? { k: '마감', v: soon !== null && soon < 0 ? '지남' : soon === 0 ? '오늘' : `${soon}`, unit: soon !== null && soon > 0 ? '일 남음' : undefined, tone: soon !== null && soon <= 7 ? 'warn' : 'none', sub: monthDay(job.deadline.date) }
            : { k: '마감', v: job.deadline.rolling ? '상시' : '—', sub: job.deadline.rolling ? '채용 시 마감' : '적혀 있지 않음' },
          cm ? { k: '출퇴근', v: cm.minutes, unit: '분', tone: limit !== null && cm.minutes > limit ? 'warn' : 'none', sub: stationAccess(company) ?? routeText(cm.route) } : { k: '출퇴근', v: '—', sub: '아직 재지 않음' },
          rep && rep.value !== 'unknown' ? { k: '회사 평판', v: verdictText('reputation', rep.value), tone: rep.value === 'good' ? 'good' : rep.value === 'weak' ? 'bad' : 'none', sub: rep.why } : { k: '회사 평판', v: '—', sub: company?.researchedAt ? '정보 없음' : '아직 조사 전' },
        ]} />
        {job.fit && (job.fit.reasons.length > 0 || job.fit.gaps.length > 0) ? (
          <div className="app-why">
            {job.fit.reasons.length > 0 ? <ul className="app-reasons app-reasons--plus" aria-label="맞는 점">{job.fit.reasons.map((r) => <li key={r}><CheckCircle size={16} className="ui-icon" aria-hidden />{r}</li>)}</ul> : null}
            {job.fit.gaps.length > 0 ? <ul className="app-reasons app-reasons--minus" aria-label="걸리는 점">{job.fit.gaps.map((r) => <li key={r}><WarningCircle size={16} className="ui-icon" aria-hidden />{r}</li>)}</ul> : null}
          </div>
        ) : null}

        <div className="app-read">
          {job.summary ? <p className="app-dlead">{job.summary}</p> : null}
          {facts.length > 0 ? <dl className="app-inline-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl> : null}
          <DSection title="전형"><HiringSteps hiring={job.hiring} /></DSection>
          <DSection title="하는 일">
            {job.duties === null ? <p className="app-muted">아직 읽지 않았습니다. 다음 「공고 업데이트」 때 채웁니다.</p>
              : job.duties.length === 0 ? <p className="app-muted">공고에 따로 적혀 있지 않습니다.</p>
              : <ul className="app-dlist">{job.duties.map((r) => <li key={r}>{r}</li>)}</ul>}
          </DSection>
          {job.requirements.length > 0 || job.preferred.length > 0 ? (
            <div className={sideBySide(job.requirements.length, job.preferred.length) ? 'app-pair' : 'app-stack'}>
              <DSection title="자격 요건">{job.requirements.length ? <ul className="app-dlist">{job.requirements.map((r) => <li key={r}>{r}</li>)}</ul> : <p className="app-muted">적혀 있지 않습니다.</p>}</DSection>
              <DSection title="우대 사항">{job.preferred.length ? <ul className="app-dlist">{job.preferred.map((r) => <li key={r}>{r}</li>)}</ul> : <p className="app-muted">적혀 있지 않습니다.</p>}</DSection>
            </div>
          ) : null}
          {job.stack.length > 0 ? <DSection title="기술"><Chips items={job.stack} /></DSection> : null}
        </div>

        {company ? (
          <section className="app-dcompany" aria-labelledby={`co-${job.id}`}>
            <div className="app-dsec__head">
              <h4 className="app-dsec__title" id={`co-${job.id}`}>{company.name}</h4>
              <PeekLink className="app-dsec__more" item={{ kind: 'company', id: company.id }} href={href('companies', company.id)}>회사 정보 전체 보기</PeekLink>
            </div>
            {company.summary ? <p className="app-dnote">{company.summary}</p> : null}
            <div className="app-dco__verdicts">
              {([['성장성', 'growth'], ['평판', 'reputation'], ['복지', 'benefits']] as const).map(([k, kind]) => { const v = company.verdicts[kind]; return (
                <span key={k} title={v.why || undefined}>{k} <Badge tone={verdictTone[v.value]}>{verdictText(kind, v.value)}</Badge></span>
              ) })}
            </div>
            <Commute company={company} state={state} />
          </section>
        ) : null}

        <div className="app-note-sec"><NoteEditor key={job.id} job={job} /></div>
      </div>
    </Drawer>
    {outer ? null : own.askNode}
    </>
  )
}


function NoteEditor({ job }: { job: Job }) {
  const [text, setText] = useState(job.note)
  const save = useSave()
  const push = useDebounced((v) => void save.run(() => api.patchJob(job.id, { note: v }), `jobs/${job.id}.json에 저장했습니다`))
  return (
    <div className="ui-field">
      <label className="ui-field__label" htmlFor={`note-${job.id}`}>내 메모</label>
      <textarea className="ui-input app-note" id={`note-${job.id}`} value={text} placeholder="지원 전에 할 일, 궁금한 점" onChange={(e) => { setText(e.target.value); push(e.target.value) }} />
      <div className="ui-field__help"><SaveStatus state={save.state} /></div>
    </div>
  )
}

function TriageControl({ job, triage, showStatus }: { job: Job; triage: TriageApi; showStatus: boolean }) {
  // 고른 분류를 다시 누르면 분류 전으로 돌린다
  return (
    <div className="app-triage">
      <div className="app-triage__btns" role="group" aria-label="이 공고를 어떻게 할까요">
        {TRIAGE_OPTS.map(([v, label, Icon, key]) => (
          <button type="button" key={v} className="ui-btn ui-btn--secondary ui-btn--sm app-triage__btn" data-kind={v} aria-pressed={job.triage === v} aria-keyshortcuts={key} title={`${label} (${key})`} onClick={(e) => triage.pick(job, v, e.currentTarget.getBoundingClientRect())}>
            <Icon size={16} weight={job.triage === v ? 'fill' : 'regular'} aria-hidden />{label}{showStatus ? null : <KeyHint>{key.toUpperCase()}</KeyHint>}
          </button>
        ))}
      </div>
      {showStatus ? <SaveStatus state={triage.save.state} /> : null}
    </div>
  )
}

function ApplyButton({ job, state }: { job: Job; state: VaultState }) {
  const [later, setLater] = useState(false)
  const existing = appForJob(Object.values(state.applications), job.id)
  if (!existing) return <ApplyOriginalButton job={job} />
  if (existing.stage === 'preparing' && !later) return <AppliedAsk app={existing} onLater={() => setLater(true)} />
  return <a className="ui-btn ui-btn--primary" href={href('applications', existing.id)}>지원 기록 보기</a>
}

// 언제 찾았고 언제 마지막으로 다시 읽었나. 출처가 여럿이면 가장 먼저 찾은 때와 가장 최근에 확인한 때
function CheckedLine({ job }: { job: Job }) {
  const ts = (iso: string | null) => (iso ? Date.parse(iso) : NaN)
  const found = Math.min(...job.sources.map((s) => ts(s.foundAt)).filter(Number.isFinite))
  const checked = Math.max(...job.sources.map((s) => Math.max(ts(s.checkedAt), ts(s.lastSeenAt))).filter(Number.isFinite))
  if (!Number.isFinite(found)) return null
  const foundIso = new Date(found).toISOString()
  const again = Number.isFinite(checked) && checked - found > 60 * 60 * 1000
  const detail = job.sources.map((s) => `${s.site}: ${monthDayTime(s.foundAt)} 찾음${s.checkedAt ? `, ${monthDayTime(s.checkedAt)} 다시 읽음` : ''}`).join('\n')
  return (
    <p className="app-dhead__meta" title={detail}>
      {monthDay(foundIso)} 찾음{again ? `, ${relativeIso(new Date(checked).toISOString())} 다시 확인` : ', 아직 다시 확인하지 않음'}
    </p>
  )
}


function ImportStatus({ job, state, receipt }: {
  job: Job; state: VaultState; receipt?: Awaited<ReturnType<typeof api.importJob>> | null
}) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const latest = Object.values(state.runs).filter(r => r.importJobId === job.id)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id, undefined, { numeric: true }))[0]
  const running = latest?.status === 'running'
  const failed = latest && !running && latest.status !== 'done'
  const notice = message ?? receipt?.warning
  const needsRetry = failed || !job.fit || !!notice || !latest
  async function retry() {
    setBusy(true)
    try {
      const result = await api.importJob({ retryJobId: job.id })
      setMessage(result.warning ?? (result.id ? '' : '미완료 작업이 없습니다.'))
    } catch (e) {
      setMessage(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return <div className="app-toolbar" role="status">
    <span>{receipt ? receipt.created ? '신규 공고' : '기존 공고' : '공고'} {job.id}</span>
    {running ? '평가·조사 중…' : <>
      {failed ? latest.errors[0] || '평가·조사를 마치지 못했습니다.' : null}
      {notice}
      {needsRetry ? <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={busy} onClick={retry}>
        미완료 평가·조사 재시도
      </button> : null}
    </>}
  </div>
}
