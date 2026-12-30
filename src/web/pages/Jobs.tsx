// 공고: 거르기와 정렬이 있는 표와, 줄을 누르면 오른쪽에 열리는 상세 서랍
import { useCallback, useEffect, useMemo, useState } from 'react'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { jobFlags } from '../components/JobFlags.tsx'
import { usePeek } from '../components/Drawer.tsx'
import { api, errorText } from '../lib/api.ts'
import { useSave, SaveStatus } from '../components/forms.tsx'
import type { Job, VaultState } from '../lib/types.ts'
import { Empty } from '../components/ui.tsx'
import { href } from '../lib/router.ts'
import { triageLabel } from '../lib/labels.ts'
import { appsByJob } from '../lib/apply.ts'
import { isLowFit, passesFilter, staleJobs, stepId, suggestAvoid, type TriageFilter } from '../lib/triage.ts'
import { AvoidSuggestions, StaleBanner, useTriage } from '../components/JobTriage.tsx'
import { FitNotice } from '../components/FitNotice.tsx'
import { basisAt } from '../lib/freshness.ts'
import { byFoundDesc } from '../lib/found.ts'
import { useRunAgent } from '../components/Run.tsx'
import { JobList } from './jobs/JobList.tsx'
import { JobDrawer } from './jobs/JobDrawer.tsx'
import { DuplicateAlert } from './jobs/DuplicateAlert.tsx'
import { useJobKeys } from './jobs/useJobKeys.ts'

const DISMISSED_KEY = 'jobvault.dismissedAvoid'
// 「넣지 않기」로 닫은 제안의 키. 저장된 값이 깨졌으면 빈 것으로 본다
function readDismissed(): Set<string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]')
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  } catch { return new Set() }
}

type Filter = TriageFilter
type Sort = 'fit' | 'due' | 'recent'

const SORT_KEY = 'jobvault.jobSort'
// 마지막에 고른 정렬. 없거나 모르는 값이면 적합도순
function readSort(): Sort {
  try {
    const v = localStorage.getItem(SORT_KEY)
    return v === 'due' || v === 'recent' ? v : 'fit'
  } catch { return 'fit' }
}

export function Jobs({ state, selectedId, fresh }: { state: VaultState; selectedId: string | null; fresh: (key: string) => boolean }) {
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<Sort>(readSort)
  const pickSort = (s: Sort) => {
    setSort(s)
    try { localStorage.setItem(SORT_KEY, s) } catch { /* 저장이 막혀도 이번 화면에서는 바뀐다 */ }
  }
  const [q, setQ] = useState('')
  const all = useMemo(() => Object.values(state.jobs).filter((j) => j.mergedInto === null), [state.jobs])
  const coName = (id: string) => state.companies[id]?.name ?? id

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { new: 0, interested: 0, later: 0, skipped: 0, all: all.length }
    for (const j of all) c[j.triage]++
    return c
  }, [all])

  // 상세를 연 채로 분류한 공고. 거르기에서 빠지게 돼도 상세를 닫을 때까지는 목록에 둔다. 그래야 관심이든 제외든 화면이 그대로 있고, 이전과 다음의 차례가 밀리지 않는다
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set())
  const open = selectedId !== null
  useEffect(() => { if (!open) setHeld(new Set()) }, [open])

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const list = all
      .filter((j) => passesFilter(filter, j.triage) || (open && held.has(j.id)))
      .filter((j) => !needle || [j.title, coName(j.companyId), ...j.stack].join(' ').toLowerCase().includes(needle))
    const due = (j: Job) => j.deadline.date ?? (j.deadline.rolling ? '9999' : '9998')
    return [...list].sort((a, b) =>
      sort === 'fit' ? (b.fit?.score ?? -1) - (a.fit?.score ?? -1)
        : sort === 'due' ? due(a).localeCompare(due(b))
          : byFoundDesc(a, b))
  }, [all, filter, sort, q, state.companies, held, open]) // eslint-disable-line react-hooks/exhaustive-deps

  // 적합도가 낮은 공고는 「분류 전」과 「제외 빼고」에서만 목록 끝에 모은다. 발견순에서는 그날 찾은 것이 다 보이게 모으지 않는다
  const { main, low } = useMemo(() => {
    const group = sort !== 'recent' && (filter === 'all' || filter === 'new')
    return { main: group ? rows.filter((j) => !isLowFit(j)) : rows, low: group ? rows.filter(isLowFit) : [] }
  }, [rows, filter, sort])
  const [showLow, setShowLow] = useState(false)
  const shown = useMemo(() => (showLow ? [...main, ...low] : main), [main, low, showLow])

  // 적합도 다시 매기기: 고른 공고는 거르기·정렬이 바뀌어도 유지한다
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const pickedIds = useMemo(() => [...picked].filter((id) => state.jobs[id] && state.jobs[id]!.mergedInto === null), [picked, state.jobs])
  const togglePicked = useCallback((id: string, checked: boolean) => setPicked((s) => { const n = new Set(s); if (checked) n.add(id); else n.delete(id); return n }), [])
  const checkAll = useCallback((ids: string[], checked: boolean) => setPicked((s) => { const n = new Set(s); for (const id of ids) { if (checked) n.add(id); else n.delete(id) } return n }), [])

  const run = useRunAgent()
  const selected = selectedId ? state.jobs[selectedId] : undefined
  const duplicates = all.filter((j) => j.possibleDuplicateOf.length > 0)

  const peek = usePeek()
  const save = useSave()
  const appByJob = useMemo(() => appsByJob(Object.values(state.applications)), [state.applications])
  const [dismissed, setDismissed] = useState(readDismissed)
  const prefs = state.singles.preferences
  const stale = useMemo(() => staleJobs(all, Date.now()), [all])
  const suggestion = useMemo(
    () => (prefs ? suggestAvoid({ jobs: all, skills: prefs.skills, avoid: prefs.avoid, dismissed }) : { stack: [], custom: [] }),
    [all, prefs, dismissed],
  )

  const triage = useTriage({ onSave: (job) => { if (open) setHeld((s) => new Set(s).add(job.id)) } })
  // 상세를 연 채로 목록을 오간다. 뒤의 목록도 따라 움직여, 닫으면 보던 자리에 있다
  const ids = shown.map((j) => j.id)
  const nav = {
    at: selectedId ? ids.indexOf(selectedId) : -1,
    total: ids.length,
    go: (delta: 1 | -1) => { const to = stepId(ids, selectedId, delta); if (to && to !== selectedId) window.location.hash = href('jobs', to) },
  }
  useEffect(() => { if (selectedId) document.querySelector('.app-row[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }) }, [selectedId])
  useJobKeys({ go: nav.go, selectedId, jobs: state.jobs, pick: triage.pick, blocked: triage.asking || peek.stack.length > 0 })

  const addAvoid = (items: { text: string }[]) => {
    if (!prefs) return
    const avoid = [...prefs.avoid, ...items.map((i) => i.text).filter((x) => !prefs.avoid.includes(x))]
    void save.run(() => api.patchSingle('preferences', { avoid }), '피할 것에 넣었습니다')
  }
  const dismiss = (items: { key: string }[]) => {
    const next = new Set([...dismissed, ...items.map((i) => i.key)])
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify([...next])) } catch { /* 저장이 막혀도 이번 화면에서는 숨긴다 */ }
    setDismissed(next)
  }
  // 묶음으로 바꾸는 요청이 없어 공고마다 동시에 보낸다
  const basis = basisAt(state)
  const moveStale = () => void save.run(() => Promise.all(stale.map((j) => api.patchJob(j.id, { triage: 'later' }))), `${stale.length}건을 보류로 옮겼습니다`)

  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState<Awaited<ReturnType<typeof api.importJob>> | null>(null)
  async function add(url: string) {
    setBusy(true)
    setError('')
    try {
      const result = await api.importJob({ url })
      setReceipt(result)
      setAdding(false)
      window.location.hash = href('jobs', result.jobId)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="app-head">
        <div className="app-head__text">
          <h2 className="ui-heading ui-heading--1">공고 {all.length}건</h2>
        </div>
        <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" aria-expanded={adding} disabled={busy}
          onClick={() => { setAdding(!adding); setError('') }}>URL로 공고 추가</button>
        {all.some((j) => { const f = jobFlags(j); return f.isNew || f.isUp }) ? (
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => void api.markAllViewed()}>NEW, UP 모두 본 것으로</button>
        ) : null}
      </div>
      {adding ? <form className="app-toolbar" onSubmit={e => {
        e.preventDefault()
        if (!busy) void add(String(new FormData(e.currentTarget).get('url')).trim())
      }}>
        <input autoFocus required type="url" name="url" maxLength={2048} readOnly={busy} className="ui-input app-toolbar__grow"
          aria-label="공개 채용 공고 상세 URL" placeholder="공개 채용 공고 상세 URL" />
        <button className="ui-btn ui-btn--primary ui-btn--sm" disabled={busy}>{busy ? '읽는 중…' : '추가'}</button>
        {error ? <span role="alert" style={{ color: 'var(--danger-text)' }}>{error}</span> : null}
      </form> : null}
      {!all.length ? <Empty icon={MagnifyingGlass} title="아직 공고가 없습니다" text="위쪽의 「URL로 공고 추가」에 채용 공고 상세 링크를 넣거나 「새 공고 찾기」를 눌러 보세요." /> :
      <div className="app-split">
        <div className="app-split__list">
          <div className="app-toolbar">
            <div className="ui-input-wrap app-toolbar__grow">
              <MagnifyingGlass size={16} className="ui-icon" aria-hidden />
              <input className="ui-input ui-input--sm" type="search" placeholder="회사, 직무, 기술로 찾기" aria-label="공고 검색" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            <div className="ui-segmented ui-segmented--sm" role="radiogroup" aria-label="정렬">
              {(['fit', 'due', 'recent'] as Sort[]).map((s) => (
                <label className="ui-segmented__item" key={s}>
                  <input className="ui-segmented__input" type="radio" name="j-sort" checked={sort === s} onChange={() => pickSort(s)} />
                  <span>{{ fit: '적합도순', due: '마감순', recent: '발견순' }[s]}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="app-toolbar" role="group" aria-label="내 판단으로 거르기">
            {(['all', 'new', 'interested', 'later', 'skipped'] as Filter[]).map((f) => (
              <button type="button" key={f} className="ui-tag ui-tag--filter" aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {f === 'all' ? `제외 빼고 ${counts.all - counts.skipped}` : `${triageLabel[f]} ${counts[f]}`}
              </button>
            ))}
            <SaveStatus state={triage.save.state} />
            <SaveStatus state={save.state} />
            {pickedIds.length > 0 ? (
              <>
                <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" onClick={() => { void run({ task: 'rescore-jobs', ids: pickedIds }); setPicked(new Set()) }}>적합도 다시 매기기({pickedIds.length})</button>
                <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setPicked(new Set())}>선택 해제</button>
              </>
            ) : null}
          </div>
          <StaleBanner count={stale.length} onMove={moveStale} />
          <FitNotice state={state} />
          <AvoidSuggestions stack={suggestion.stack} custom={suggestion.custom} onAdd={addAvoid} onDismiss={dismiss} />
          {duplicates.length > 0 ? <DuplicateAlert pairs={duplicates.flatMap((d) => d.possibleDuplicateOf.filter((x) => state.jobs[x]).map((x) => [d, state.jobs[x]!] as const))} coName={coName} /> : null}
          <JobList byDay={sort === 'recent'} main={main} low={low} showLow={showLow} onToggleLow={() => setShowLow(!showLow)} companies={state.companies} appByJob={appByJob} selectedId={selectedId} fresh={fresh} onPick={triage.pick} basis={basis} checked={picked} onCheck={togglePicked} onCheckAll={checkAll} />
        </div>
      </div>}
      {selected ? <JobDrawer receipt={receipt?.jobId === selected.id ? receipt : null} job={selected} state={state} onClose={() => { setReceipt(null); window.location.hash = href('jobs') }} triage={triage} nav={nav} /> : null}
      {triage.askNode}
    </>
  )
}
