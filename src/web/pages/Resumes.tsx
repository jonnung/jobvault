// 이력서: 올린 판과, 그 판으로 낸 지원을 함께 본다.
// 이 사이트는 이력서를 만들거나 고치는 곳이 아니다. 「어느 판을 어디에 냈나」를 남기고, 기본 판을 적합도 재료로 쓴다
import { useEffect, useRef, useState } from 'react'
import { FileText, UploadSimple } from '@phosphor-icons/react'
import { ResumeUploadBox } from './ProfileParts.tsx'
import { useRunAgent } from '../components/Run.tsx'
import { ResumeNotice } from '../components/ResumeNotice.tsx'
import { Badge, Empty, Section } from '../components/ui.tsx'
import { Select, useSave, SaveStatus } from '../components/forms.tsx'
import { api } from '../lib/api.ts'
import { todayIso } from '../lib/format.ts'
import { monthDay } from '../lib/format.ts'
import { stageLabel, stageTone, outcomeLabel, outcomeTone } from '../lib/labels.ts'
import type { Application, Resume, VaultState } from '../lib/types.ts'

export function Resumes({ state, selectedId }: { state: VaultState; selectedId?: string | null }) {
  const run = useRunAgent()
  const resumes = Object.values(state.resumes).sort((a, b) => b.date.localeCompare(a.date))
  const hasSource = resumes.some((r) => r.isSource)
  // 지원했는데 이력서를 안 붙인 것: 여기서 바로 고른다
  const loose = Object.values(state.applications).filter((a) => a.appliedAt && !a.documents.some((d) => d.kind === 'resume'))
    .sort((a, b) => (b.appliedAt ?? '').localeCompare(a.appliedAt ?? ''))
  // 다른 화면의 이력서 이름을 눌러 왔으면 그 판으로 내린다
  useEffect(() => {
    if (selectedId) document.getElementById(`cv-${selectedId}`)?.closest('section')?.scrollIntoView({ block: 'start' })
  }, [selectedId])
  // 기본으로 단추: 기본을 바꾸고 성공하면 그 판으로 이력을 다시 채울지 묻는다
  const [ask, setAsk] = useState<Resume | null>(null)
  const makeDefault = useSave()
  const [asking, setAsking] = useState(false)
  const doMakeDefault = async (r: Resume) => {
    if (asking) return
    setAsking(true)
    const ok = await makeDefault.run(() => api.setDefaultResume(r.id), '기본 이력서를 바꿨습니다')
    setAsking(false)
    if (ok) setAsk(r)
  }
  return (
    <>
      <div className="app-head">
        <div className="app-head__text">
          <h2 className="ui-heading ui-heading--1">이력서</h2>
        </div>
        <div className="app-head__actions">
          {hasSource ? <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => run({ task: 'import-resume' })}>기본 판 다시 읽기</button> : null}
          <UploadToggle />
        </div>
      </div>
      <ResumeNotice state={state} />
      <SaveStatus state={makeDefault.state} />
      {resumes.length === 0
        ? <Empty icon={FileText} title="올린 이력서가 없습니다" text="지원할 때 어느 판을 냈는지 남기려면 올려 두세요. 기본 판은 적합도를 매길 때 이력으로 읽습니다." />
        : <>
          {loose.length ? (
            <Section title={`이력서를 안 붙인 지원 ${loose.length}건`} desc="어느 판을 냈는지 고르면 바로 붙습니다.">
              <ul className="app-cv__apps">{loose.map((a) => <LooseRow key={a.id} a={a} state={state} resumes={resumes} />)}</ul>
            </Section>
          ) : null}
          <div className="app-cv-list">{resumes.map((r) => <ResumeCard key={r.id} r={r} state={state} current={r.id === selectedId} onMakeDefault={(x) => void doMakeDefault(x)} />)}</div>
        </>}
      {ask ? <ReimportAsk r={ask} onClose={() => setAsk(null)} /> : null}
    </>
  )
}

function ResumeCard({ r, state, current, onMakeDefault }: { r: Resume; state: VaultState; current?: boolean; onMakeDefault: (r: Resume) => void }) {
  // 이 판을 낸 지원: 서류 목록에 이 판이 붙은 것. 낸 날 최근 순
  const apps = Object.values(state.applications)
    .flatMap((a) => a.documents.filter((d) => d.resumeId === r.id).map((d) => ({ a, at: d.submittedAt })))
    .sort((x, y) => y.at.localeCompare(x.at))
  const live = apps.filter(({ a }) => !a.result).length
  return (
    <section className="app-cv" aria-labelledby={`cv-${r.id}`} data-current={current ? 'true' : undefined}>
      <header className="app-cv__head">
        <div className="app-cv__title">
          <h3 id={`cv-${r.id}`} className="ui-heading ui-heading--3">{r.label}</h3>
          {r.isSource ? <span className="ui-tag">기본</span> : null}
        </div>
        <p className="app-cv__meta">
          {monthDay(r.date)} 판
          {apps.length ? `, 지원 ${apps.length}건에 냄${live ? `(진행 중 ${live}건)` : ''}` : ', 아직 낸 곳 없음'}
        </p>
        {!r.isSource ? <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => onMakeDefault(r)}>기본으로</button> : null}
        {r.file ? <a className="ui-btn ui-btn--secondary ui-btn--sm" href={`/api/files/resumes/${r.id}/${encodeURIComponent(r.file)}`} target="_blank" rel="noreferrer">파일 열기</a> : null}
      </header>
      {r.note ? <p className="app-cv__note">{r.note}</p> : null}
      {apps.length ? (
        <ul className="app-cv__apps">
          {apps.map(({ a, at }) => <AppRow key={`${a.id}-${at}`} a={a} at={at} state={state} />)}
        </ul>
      ) : null}
    </section>
  )
}

function AppRow({ a, at, state }: { a: Application; at: string; state: VaultState }) {
  const company = state.companies[a.companyId]?.name ?? a.companyId
  return (
    <li>
      <a className="app-cv__app" href={`#/applications/${a.id}`}>
        <span className="app-cv__app-name"><strong>{company}</strong><span>{a.title}</span></span>
        <span className="app-cv__app-date">{monthDay(at)} 냄</span>
        {a.result
          ? <Badge tone={outcomeTone[a.result.outcome]}>{outcomeLabel[a.result.outcome]}</Badge>
          : <Badge tone={stageTone[a.stage]}>{stageLabel[a.stage]}</Badge>}
      </a>
    </li>
  )
}

function LooseRow({ a, state, resumes }: { a: Application; state: VaultState; resumes: Resume[] }) {
  const save = useSave()
  const company = state.companies[a.companyId]?.name ?? a.companyId
  return (
    <li className="app-cv__loose">
      <a className="app-cv__app-name" href={`#/applications/${a.id}`}><strong>{company}</strong><span>{a.title}</span></a>
      <span className="app-cv__app-date">{monthDay(a.appliedAt)} 지원</span>
      <Select label="낸 이력서" value="" onChange={(id) => { if (id) void save.run(() => api.attachResume(a.id, id, a.appliedAt ?? todayIso()), '이력서를 붙였습니다') }}
        options={[['', '고르세요'], ...resumes.map((r): [string, string] => [r.id, `${r.label} (${monthDay(r.date)} 판)`])]} />
      <SaveStatus state={save.state} />
    </li>
  )
}

function UploadToggle() {
  const [open, setOpen] = useState(false)
  if (!open) return <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => setOpen(true)}><UploadSimple size={14} aria-hidden />이력서 올리기</button>
  return (
    <div className="ui-overlay" onClick={(e) => { if (e.target === e.currentTarget) setOpen(false) }}>
      <section className="ui-dialog" role="dialog" aria-modal="true" aria-labelledby="upload-title">
        <div className="ui-dialog__head"><h2 className="ui-dialog__title" id="upload-title">이력서 올리기</h2></div>
        <div className="ui-dialog__body"><ResumeUploadBox onUploaded={() => setOpen(false)} /></div>
        <div className="ui-dialog__foot"><button type="button" className="ui-btn ui-btn--secondary" onClick={() => setOpen(false)}>닫기</button></div>
      </section>
    </div>
  )
}

// 기본으로 단추를 누른 뒤의 확인: 그 판으로 이력을 다시 채울지 묻는다. 다시 채우기는 대상 판을 정해 import-resume을 시작한다
function ReimportAsk({ r, onClose }: { r: Resume; onClose: () => void }) {
  const run = useRunAgent()
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    first.current?.focus()
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="ui-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section className="ui-dialog" role="dialog" aria-modal="true" aria-labelledby="rescore-ask-title">
        <div className="ui-dialog__head"><h2 className="ui-dialog__title" id="rescore-ask-title">이 이력서로 이력을 다시 채울까요?</h2></div>
        <div className="ui-dialog__body">
          <p>경력과 기술을 이 이력서 내용으로 다시 채웁니다. 직접 고친 이력은 이 이력서 내용으로 바뀝니다.</p>
        </div>
        <div className="ui-dialog__foot">
          <button type="button" className="ui-btn ui-btn--primary" ref={first} onClick={() => { onClose(); run({ task: 'import-resume', target: r.id }) }}>다시 채우기</button>
          <button type="button" className="ui-btn ui-btn--secondary" onClick={onClose}>나중에</button>
        </div>
      </section>
    </div>
  )
}
