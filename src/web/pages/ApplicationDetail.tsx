// 지원 기록: 칸을 하나하나 채우지 않는다. 생긴 일을 적으면 에이전트가 단계, 다음 일정, 기록, 결과로 옮긴다.
// 자주 하는 일(지원했음, 단계 바꾸기, 이력서 붙이기)은 한 번 눌러 끝낸다. 세부 칸은 「직접 고치기」 창에 둔다
import { useEffect, useRef, useState } from 'react'
import { FileText, Folder, NotePencil, Paperclip, Plus, PaperPlaneTilt, Sparkle, PencilSimple, CalendarBlank } from '@phosphor-icons/react'
import type { Application, VaultState } from '../lib/types.ts'
import { Badge, Section, Empty } from '../components/ui.tsx'
import { href } from '../lib/router.ts'
import { api } from '../lib/api.ts'
import { appliedPatch, nowIso } from '../lib/apply.ts'
import { daysUntil, monthDay, monthDayTime, todayIso } from '../lib/format.ts'
import { outcomeLabel, outcomeTone, stageLabel, stageTone } from '../lib/labels.ts'
import { useSave, SaveStatus, Select, TextInput, TextArea, LinesInput } from '../components/forms.tsx'
import { useRunAgent } from '../components/Run.tsx'
import { PeekLink } from '../components/Drawer.tsx'
import { basisAt, prepIsStale } from '../lib/freshness.ts'

type Stage = Application['stage']
const STAGES = Object.entries(stageLabel) as [Stage, string][]
const OUTCOMES = Object.entries(outcomeLabel) as [NonNullable<Application['result']>['outcome'], string][]

export function ApplicationDetail({ state, id }: { state: VaultState; id: string }) {
  const app = state.applications[id]
  if (!app) return <Empty icon={FileText} title="이 지원 기록을 찾지 못했습니다"><a className="ui-btn ui-btn--secondary" href={href('applications')}>지원 목록으로</a></Empty>
  return <Detail key={app.id} app={app} state={state} />
}

function Detail({ app, state }: { app: Application; state: VaultState }) {
  const company = state.companies[app.companyId]
  const job = app.jobId ? state.jobs[app.jobId] : undefined
  const [editing, setEditing] = useState<Stage | null>(null)
  const save = useSave()
  const status = app.result ? { tone: outcomeTone[app.result.outcome], text: outcomeLabel[app.result.outcome] } : { tone: stageTone[app.stage], text: app.stageNote || stageLabel[app.stage] }
  const idx = STAGES.findIndex(([x]) => x === app.stage)

  // 단계를 눌러 바로 바꾼다. 끝남은 결과를 적어야 해서 고치기 창을 연다
  const setStage = (stage: Stage) => {
    if (stage === app.stage) return
    if (stage === 'closed') { setEditing('closed'); return }
    void save.run(() => api.patchApplication(app.id, {
      stage,
      appliedAt: app.appliedAt ?? (stage !== 'preparing' ? todayIso() : null),
      events: [...app.events, { at: nowIso(), title: `${stageLabel[stage]} 단계로 바꿨다`, note: '', tone: 'neutral' }],
    }), `${stageLabel[stage]}로 바꿨습니다`)
  }

  return (
    <>
      <div className="app-head">
        <div className="app-head__text">
          <a href={href('applications')} className="app-saved">← 지원 목록</a>
          <div className="app-chips"><Badge tone={status.tone}>{status.text}</Badge>{app.channel ? <span className="ui-tag">{app.channel}</span> : null}</div>
          <h2 className="ui-heading ui-heading--1">{company?.name ?? app.companyId} {app.title}</h2>
          <p>{app.appliedAt ? `${monthDay(app.appliedAt)} 지원` : '아직 지원 전'}</p>
        </div>
        {job ? <PeekLink className="ui-btn ui-btn--secondary" item={{ kind: 'job', id: job.id }} href={href('jobs', job.id)}>공고 보기</PeekLink> : null}
        <PeekLink className="ui-btn ui-btn--secondary" item={{ kind: 'company', id: app.companyId }} href={href('companies', app.companyId)}>회사 정보</PeekLink>
        <button type="button" className="ui-btn ui-btn--secondary" onClick={() => setEditing(app.stage)}><PencilSimple size={16} aria-hidden />직접 고치기</button>
      </div>

      <nav className="app-stagetrack" aria-label="단계">
        {STAGES.map(([k, label], i) => (
          <button type="button" key={k} className="app-stagetrack__step" data-state={k === app.stage ? 'current' : i < idx ? 'past' : 'future'} aria-current={k === app.stage ? 'step' : undefined} onClick={() => setStage(k)}>
            <span className="app-stagetrack__dot" aria-hidden />{label}
          </button>
        ))}
        <SaveStatus state={save.state} />
      </nav>

      <div className="app-cols">
        <div className="app-cols__main">
          <TellBox app={app} />
          <Prep app={app} state={state} />
          {app.next ? <NextUp next={app.next} /> : null}
          <Documents app={app} state={state} />
          {app.stage === 'closed' ? <Retro app={app} /> : null}
        </div>
        <div className="app-cols__aside">
          <Section title="기록">
            <QuickEvent app={app} />
            {app.events.length === 0 ? <p className="app-muted">아직 기록이 없습니다.</p> : (
              <ol className="ui-timeline">
                {[...app.events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).map((e, i) => (
                  <li className={`ui-timeline__item${e.tone === 'neutral' ? '' : ` ui-timeline__item--${e.tone}`}`} key={i}>
                    <span className="ui-timeline__dot" />
                    <div className="ui-timeline__body">
                      <time className="ui-timeline__time">{monthDayTime(e.at)}</time>
                      <p className="ui-timeline__title">{e.title}</p>
                      {e.note ? <p className="ui-timeline__desc">{e.note}</p> : null}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </div>
      </div>
      {editing ? <EditDialog app={app} stage={editing} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

// 생긴 일을 적으면 에이전트가 칸을 채운다. 준비 중이면 「오늘 지원했어요」 한 번으로 끝낼 수도 있다
function TellBox({ app }: { app: Application }) {
  const run = useRunAgent()
  const [note, setNote] = useState('')
  const save = useSave()
  // 에이전트가 기록을 더하면(맡긴 일이 끝나면) 적어 둔 글을 비운다
  const seen = useRef(app.events.length)
  useEffect(() => {
    if (app.events.length > seen.current) setNote('')
    seen.current = app.events.length
  }, [app.events.length])
  const appliedToday = () => save.run(() => api.patchApplication(app.id, appliedPatch(app, todayIso())), '지원함으로 바꿨습니다')
  return (
    <section className="app-tell" aria-labelledby="tell-title">
      <h3 className="app-tell__title" id="tell-title">무슨 일이 있었나요?</h3>
      <textarea className="ui-input app-tell__input" rows={4} value={note} onChange={(e) => setNote(e.target.value)}
        placeholder={'예: 오늘 1차 면접 안내 메일 받음. 12월 12일 오후 2시 판교 본사, 포트폴리오 가져오라고 함\n받은 메일을 그대로 붙여 넣어도 됩니다'} aria-label="생긴 일" />
      <div className="app-tell__actions">
        <button type="button" className="ui-btn ui-btn--primary" disabled={!note.trim()} onClick={() => run({ task: 'update-application', target: app.id, note: note.trim() })}>
          <Sparkle size={16} aria-hidden />에이전트에게 정리 맡기기
        </button>
        {app.stage === 'preparing' ? <button type="button" className="ui-btn ui-btn--secondary" onClick={() => void appliedToday()}><PaperPlaneTilt size={16} aria-hidden />오늘 지원했어요</button> : null}
        <SaveStatus state={save.state} />
      </div>
    </section>
  )
}

// 지원 준비: 에이전트가 공고 요건과 내 이력을 맞춰 만든 메모. 만들기와 다시 만들기는 실행 확인 창을 거친다
function Prep({ app, state }: { app: Application; state: VaultState }) {
  const basis = basisAt(state)
  const run = useRunAgent()
  const p = app.prep
  const make = () => run({ task: 'prep-application', target: app.id })
  return (
    <Section title="지원 준비" actions={p
      ? <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={make}><Sparkle size={14} aria-hidden />다시 만들기</button>
      : undefined}>
      {!p ? (
        <div className="app-toolbar">
          <button type="button" className="ui-btn ui-btn--secondary" onClick={make}><Sparkle size={16} aria-hidden />지원 준비 만들기</button>
          <span className="app-muted">공고 요건과 내 이력을 맞춰 강조할 경험, 부족한 점, 면접에서 물을 것을 정리합니다.</span>
        </div>
      ) : (
        <div className="app-retro">
          {([['강조할 경험', p.strengths], ['부족한 점과 답할 방법', p.weaknesses], ['면접에서 물을 것', p.questions]] as const).map(([k, xs]) => (
            <div key={k}>
              <h4 className="app-dsec__title">{k}</h4>
              {xs.length > 0 ? <ul className="app-dlist">{xs.map((x) => <li key={x}>{x}</li>)}</ul> : <p className="app-muted">없음</p>}
            </div>
          ))}
          <span className="app-saved">{monthDayTime(p.at)}에 만듦</span>
          {prepIsStale(app, basis) ? <span className="app-muted">지원 준비를 만든 뒤 이력이 바뀌었습니다. 「다시 만들기」로 갱신할 수 있습니다.</span> : null}
        </div>
      )}
    </Section>
  )
}

function NextUp({ next }: { next: NonNullable<Application['next']> }) {
  const left = next.due ? daysUntil(next.due) : null
  return (
    <section className="app-nextup" aria-label="다음 일정">
      <CalendarBlank size={20} aria-hidden />
      <div className="app-nextup__what">
        <span className="app-nextup__title">{next.what}</span>
        <span className="app-nextup__due">{next.due ? `${monthDay(next.due)}${left !== null && left >= 0 ? `, ${left === 0 ? '오늘' : `${left}일 남음`}` : ''}` : '날짜 미정'}</span>
      </div>
    </section>
  )
}

function Documents({ app, state }: { app: Application; state: VaultState }) {
  const resumes = Object.values(state.resumes).sort((a, b) => b.date.localeCompare(a.date))
  const [docFile, setDocFile] = useState<File | null>(null)
  const [docKind, setDocKind] = useState<'portfolio' | 'cover-letter' | 'answer' | 'other'>('portfolio')
  const attach = useSave()
  const hasResume = app.documents.some((d) => d.kind === 'resume')
  return (
    <Section title="낸 서류" divided>
      {app.documents.length === 0 ? <p className="app-muted">아직 붙인 서류가 없습니다.</p> : (
        <ul className="app-docs">
          {app.documents.map((d, i) => (
            <li key={i}>
              {d.kind === 'resume' ? <FileText size={18} aria-hidden /> : d.kind === 'portfolio' ? <Folder size={18} aria-hidden /> : <NotePencil size={18} aria-hidden />}
              {d.resumeId ? <a className="app-docs__name" href={href('resumes', d.resumeId)}>{d.label}</a> : <span className="app-docs__name">{d.label}</span>}
              <span className="app-docs__at">{monthDay(d.submittedAt)}</span>
              {d.file ? <a className="ui-btn ui-btn--ghost ui-btn--sm" href={`/api/files/applications/${app.id}/${encodeURIComponent(d.file)}`} target="_blank" rel="noreferrer">열기</a> : null}
              <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" aria-label={`${d.label} 빼기`} onClick={() => void attach.run(() => api.removeDocument(app.id, i), d.kind === 'resume' ? '이력서를 뺐습니다. 다시 고를 수 있습니다' : '서류를 뺐습니다')}>빼기</button>
            </li>
          ))}
        </ul>
      )}
      <div className="app-toolbar" style={{ alignItems: 'flex-end' }}>
        {resumes.length > 0 && !hasResume ? (
          // 고르는 순간 붙인다. 미리 골라 둔 값이 있으면 이미 붙은 것으로 오해한다
          <div style={{ flex: '1 1 220px' }}><Select label="낸 이력서(고르면 바로 붙습니다)" value="" onChange={(id) => { if (id) void attach.run(() => api.attachResume(app.id, id, app.appliedAt ?? todayIso()), '이력서 사본을 붙였습니다') }} options={[['', '아직 안 붙임'], ...resumes.map((r): [string, string] => [r.id, `${r.label} (${monthDay(r.date)} 판)`])]} /></div>
        ) : null}
        <div style={{ width: 150 }}><Select label="다른 서류" value={docKind} onChange={setDocKind} options={[['portfolio', '포트폴리오'], ['cover-letter', '자기소개서'], ['answer', '지원서 답변'], ['other', '기타']]} /></div>
        <label className="ui-btn ui-btn--secondary app-filepick"><input type="file" className="ui-sr-only" onChange={(e) => setDocFile(e.target.files?.[0] ?? null)} /><Paperclip size={16} aria-hidden /><span className="app-filepick__name">{docFile ? docFile.name : '파일 고르기'}</span></label>
        <button type="button" className="ui-btn ui-btn--secondary" disabled={!docFile} onClick={() => {
          if (!docFile) return
          const fd = new FormData()
          fd.set('kind', docKind)
          fd.set('label', docFile.name)
          fd.set('submittedAt', app.appliedAt ?? todayIso())
          fd.set('file', docFile)
          void attach.run(async () => { await api.addDocument(app.id, fd); setDocFile(null) }, '서류를 붙였습니다')
        }}><Plus size={16} aria-hidden />붙이기</button>
      </div>
      <SaveStatus state={attach.state} />
    </Section>
  )
}

function Retro({ app }: { app: Application }) {
  const run = useRunAgent()
  const r = app.retro
  return (
    <Section title="회고" divided actions={!r ? <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => run({ task: 'update-application', target: app.id, note: '결과가 나왔다. 회고 초안을 써 줘.' })}><Sparkle size={14} aria-hidden />회고 초안 맡기기</button> : undefined}>
      {!r ? <p className="app-muted">아직 회고가 없습니다.</p> : (
        <div className="app-retro">
          {([['잘된 것', r.worked], ['고칠 것', r.improve], ['다음에 적용할 것', r.lessons]] as const).map(([k, xs]) => xs.length > 0 ? (
            <div key={k}><h4 className="app-dsec__title">{k}</h4><ul className="app-dlist">{xs.map((x) => <li key={x}>{x}</li>)}</ul></div>
          ) : null)}
        </div>
      )}
    </Section>
  )
}

function QuickEvent({ app }: { app: Application }) {
  const [title, setTitle] = useState('')
  const save = useSave()
  const add = () => save.run(async () => {
    await api.patchApplication(app.id, { events: [...app.events, { at: nowIso(), title: title.trim(), note: '', tone: 'neutral' }] })
    setTitle('')
  }, '기록했습니다')
  return (
    <form className="app-quickevent" onSubmit={(e) => { e.preventDefault(); if (title.trim()) void add() }}>
      <input className="ui-input ui-input--sm" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="한 줄 기록 더하기" aria-label="기록 더하기" />
      <button type="submit" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={!title.trim()}>기록</button>
      <SaveStatus state={save.state} />
    </form>
  )
}

// 세부 칸을 직접 고치는 창
function EditDialog({ app, stage, onClose }: { app: Application; stage: Stage; onClose: () => void }) {
  const save = useSave()
  const [form, setForm] = useState({
    stage,
    stageNote: app.stageNote,
    appliedAt: app.appliedAt ?? '',
    channel: app.channel ?? '',
    contact: app.contact ?? '',
    expectedSalary: app.expectedSalary ?? '',
    nextWhat: app.next?.what ?? '',
    nextDue: app.next?.due ?? '',
    outcome: app.result?.outcome ?? 'rejected',
    resultAt: app.result?.at ?? todayIso(),
    reason: app.result?.reason ?? '',
    offer: app.result?.offer ?? '',
    worked: app.retro?.worked ?? [],
    improve: app.retro?.improve ?? [],
    lessons: app.retro?.lessons ?? [],
  })
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }))
  const submit = () => save.run(async () => {
    const closed = form.stage === 'closed'
    const reached: Stage = app.result?.stageReached ?? (app.stage === 'closed' ? 'applied' : app.stage)
    await api.patchApplication(app.id, {
      stage: form.stage,
      stageNote: form.stageNote,
      appliedAt: form.appliedAt || (form.stage !== 'preparing' ? todayIso() : null),
      channel: form.channel || null,
      contact: form.contact || null,
      expectedSalary: form.expectedSalary || null,
      next: form.nextWhat ? { what: form.nextWhat, due: form.nextDue || null } : null,
      result: closed ? { outcome: form.outcome, at: form.resultAt, stageReached: reached, reason: form.reason, offer: form.offer || null } : null,
      retro: form.worked.length + form.improve.length + form.lessons.length > 0 ? { worked: form.worked, improve: form.improve, lessons: form.lessons } : null,
    })
    onClose()
  }, '저장했습니다')
  return (
    <div className="ui-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section className="ui-dialog app-editdialog" role="dialog" aria-modal="true" aria-labelledby="edit-title">
        <div className="ui-dialog__head"><h2 className="ui-dialog__title" id="edit-title">지원 기록 직접 고치기</h2></div>
        <div className="ui-dialog__body">
          <div className="app-form">
            <Select label="단계" value={form.stage} onChange={(v) => set('stage', v)} options={STAGES} />
            <TextInput label="단계 메모" optional value={form.stageNote} onChange={(v) => set('stageNote', v)} placeholder="예: 2차 면접" />
            {form.stage === 'closed' ? (
              <>
                <Select label="결과" value={form.outcome} onChange={(v) => set('outcome', v)} options={OUTCOMES} />
                <TextInput label="결과 날짜" type="date" value={form.resultAt} onChange={(v) => set('resultAt', v)} />
                <TextArea label="이유나 안내받은 내용" optional value={form.reason} onChange={(v) => set('reason', v)} />
                {form.outcome.startsWith('offer') ? <TextArea label="오퍼 조건" optional value={form.offer} onChange={(v) => set('offer', v)} placeholder="연봉, 입사일, 수습 등" /> : null}
              </>
            ) : null}
            <TextInput label="다음 할 일" optional value={form.nextWhat} onChange={(v) => set('nextWhat', v)} placeholder="예: 과제 제출" />
            <TextInput label="기한" type="date" optional value={form.nextDue} onChange={(v) => set('nextDue', v)} />
            <TextInput label="지원일" type="date" optional value={form.appliedAt} onChange={(v) => set('appliedAt', v)} />
            <TextInput label="지원 경로" optional value={form.channel} onChange={(v) => set('channel', v)} placeholder="예: 원티드 지원하기" />
            <TextInput label="담당자" optional value={form.contact} onChange={(v) => set('contact', v)} />
            <TextInput label="적은 희망 연봉" optional value={form.expectedSalary} onChange={(v) => set('expectedSalary', v)} />
            {form.stage === 'closed' ? (
              <>
                <LinesInput label="잘된 것" optional value={form.worked} onChange={(v) => set('worked', v)} />
                <LinesInput label="고칠 것" optional value={form.improve} onChange={(v) => set('improve', v)} />
                <LinesInput label="다음에 적용할 것" optional value={form.lessons} onChange={(v) => set('lessons', v)} />
              </>
            ) : null}
          </div>
        </div>
        <div className="ui-dialog__foot">
          <SaveStatus state={save.state} />
          <button type="button" className="ui-btn ui-btn--secondary" onClick={onClose}>취소</button>
          <button type="button" className="ui-btn ui-btn--primary" onClick={() => void submit()}>저장</button>
        </div>
      </section>
    </div>
  )
}
