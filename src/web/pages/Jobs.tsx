// 공고: 거르기와 정렬이 있는 표와, 줄을 누르면 오른쪽에 열리는 상세 서랍
import { useCallback, useMemo, useState } from 'react'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { jobFlags } from '../components/JobFlags.tsx'
import { usePeek } from '../components/Drawer.tsx'
import { api } from '../lib/api.ts'
import { useSave, SaveStatus } from '../components/forms.tsx'
import type { Job, VaultState } from '../lib/types.ts'
import { Empty } from '../components/ui.tsx'
import { href } from '../lib/router.ts'
import { triageLabel } from '../lib/labels.ts'
import { appsByJob } from '../lib/apply.ts'
import { isLowFit, neighborId, passesFilter, staleJobs, suggestAvoid, type TriageFilter } from '../lib/triage.ts'
import { AvoidSuggestions, StaleBanner, useTriage } from '../components/JobTriage.tsx'
import { FitNotice } from '../components/FitNotice.tsx'
import { basisAt } from '../lib/freshness.ts'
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

export function Jobs({ state, selectedId, fresh }: { state: VaultState; selectedId: string | null; fresh: (key: string) => boolean }) {
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<Sort>('fit')
  const [q, setQ] = useState('')
  const all = useMemo(() => Object.values(state.jobs).filter((j) => j.mergedInto === null), [state.jobs])
  const coName = (id: string) => state.companies[id]?.name ?? id

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { new: 0, interested: 0, later: 0, skipped: 0, all: all.length }
    for (const j of all) c[j.triage]++
    return c
  }, [all])

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const list = all
      .filter((j) => filter === 'all' ? j.triage !== 'skipped' : j.triage === filter)
      .filter((j) => !needle || [j.title, coName(j.companyId), ...j.stack].join(' ').toLowerCase().includes(needle))
    const due = (j: Job) => j.deadline.date ?? (j.deadline.rolling ? '9999' : '9998')
    return [...list].sort((a, b) =>
      sort === 'fit' ? (b.fit?.score ?? -1) - (a.fit?.score ?? -1)
        : sort === 'due' ? due(a).localeCompare(due(b))
          : b.createdAt.localeCompare(a.createdAt))
  }, [all, filter, sort, q, state.companies]) // eslint-disable-line react-hooks/exhaustive-deps

  // 적합도가 낮은 공고는 「분류 전」과 「제외 빼고」에서만 목록 끝에 모은다
  const { main, low } = useMemo(() => {
    const group = filter === 'all' || filter === 'new'
    return { main: group ? rows.filter((j) => !isLowFit(j)) : rows, low: group ? rows.filter(isLowFit) : [] }
  }, [rows, filter])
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

  // 분류가 바뀐 뒤 지금 거르기에서 빠지면 선택을 다음 공고로 넘긴다. 제외면 이유를 고른 뒤에 넘어간다
  const triage = useTriage({
    onAdvance: (job, next) => {
      // undefined: 넘어가지 않음, null: 남은 공고가 없어 서랍을 닫음
      const advance = job.id === selectedId && !passesFilter(filter, next) ? neighborId(shown.map((j) => j.id), job.id) : undefined
      if (advance === undefined) return undefined
      return () => { window.location.hash = advance ? href('jobs', advance) : href('jobs') }
    },
  })
  useJobKeys({ shown, selectedId, jobs: state.jobs, pick: triage.pick, blocked: triage.asking || peek.stack.length > 0 })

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

  if (all.length === 0) {
    return <Empty icon={MagnifyingGlass} title="아직 공고가 없습니다" text="위쪽의 「새 공고 찾기」를 누르거나, 에이전트에게 「새 공고 찾아 줘」라고 말해 보세요." />
  }

  return (
    <>
      <div className="app-head">
        <div className="app-head__text">
          <h2 className="ui-heading ui-heading--1">공고 {all.length}건</h2>
        </div>
        {all.some((j) => { const f = jobFlags(j); return f.isNew || f.isUp }) ? (
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => void api.markAllViewed()}>NEW, UP 모두 본 것으로</button>
        ) : null}
      </div>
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
                  <input className="ui-segmented__input" type="radio" name="j-sort" checked={sort === s} onChange={() => setSort(s)} />
                  <span>{{ fit: '적합도순', due: '마감순', recent: '최근순' }[s]}</span>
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
          <JobList main={main} low={low} showLow={showLow} onToggleLow={() => setShowLow(!showLow)} companies={state.companies} appByJob={appByJob} selectedId={selectedId} fresh={fresh} onPick={triage.pick} basis={basis} checked={picked} onCheck={togglePicked} onCheckAll={checkAll} />
        </div>
      </div>
      {selected ? <JobDrawer job={selected} state={state} onClose={() => { window.location.hash = href('jobs') }} triage={triage} /> : null}
      {triage.askNode}
    </>
  )
}
