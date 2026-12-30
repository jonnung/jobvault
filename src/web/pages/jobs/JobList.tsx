// 공고 표. 줄은 memo로 감싸, 바뀐 공고의 줄만 다시 그린다
import { CompanyIcon } from '../../components/CompanyIcon.tsx'
import { Fragment, memo, type ReactNode } from 'react'
import { CaretDown, CaretUp, MagnifyingGlass } from '@phosphor-icons/react'
import { SourceTag } from '../../components/SiteIcon.tsx'
import { JobFlags } from '../../components/JobFlags.tsx'
import { HiringTags } from '../../components/Hiring.tsx'
import { PeekLink } from '../../components/Drawer.tsx'
import { Badge, Fit, Empty } from '../../components/ui.tsx'
import { RowTriage, type PickFn } from '../../components/JobTriage.tsx'
import { href } from '../../lib/router.ts'
import { daysUntil, experienceText, monthDay } from '../../lib/format.ts'
import { outcomeLabel, outcomeTone, stageLabel, verdictText, verdictTone } from '../../lib/labels.ts'
import { placeLine } from '../../lib/access.ts'
import { LOW_FIT_BELOW } from '../../lib/triage.ts'
import { fitIsStale } from '../../lib/freshness.ts'
import { foundDay, foundDayLabel, groupByFoundDay } from '../../lib/found.ts'
import type { Application, Company, Job } from '../../lib/types.ts'

type RowProps = { job: Job; found: string; company: Company | undefined; app: Application | undefined; selected: boolean; fresh: boolean; onPick: PickFn; basis: string | null; checked: boolean; onCheck: (id: string, checked: boolean) => void }

const JobRow = memo(function JobRow({ job: j, found, company, app, selected, fresh, onPick, basis, checked, onCheck }: RowProps) {
  const place = placeLine(j.location.text, company)
  const soon = j.deadline.date ? daysUntil(j.deadline.date) : null
  return (
    <tr className={`app-row${fresh ? ' app-row--fresh' : ''}`} data-viewed={j.viewedAt ? 'true' : undefined} aria-selected={selected} onClick={() => { window.location.hash = href('jobs', j.id) }}>
      <td className="app-check-cell" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={checked} aria-label={`${j.title} 선택`} onChange={(e) => onCheck(j.id, e.target.checked)} /></td>
      <td className="app-title-cell">
        <a className="app-link" href={href('jobs', j.id)}>
          <span className="ui-table__primary">{j.title}{j.viewedAt ? <span className="ui-sr-only">(열어 봄)</span> : null} <JobFlags job={j} /><HiringTags job={j} />{app ? <AppMark a={app} /> : null}</span>
          <span className="ui-table__sub"><span className={found === '오늘' ? 'app-found--today' : undefined}>{found} 발견</span>{place ? <> · {place}</> : null}</span>
        </a>
      </td>
      <td className="app-co-cell" onClick={(e) => e.stopPropagation()}><CompanyVerdicts c={company} /></td>
      <td className="app-wide-only">{experienceText(j.experience)}</td>
      <td className="app-wide-only">{j.deadline.date ? <span style={soon !== null && soon <= 3 ? { color: 'var(--warning-text)', fontWeight: 500 } : undefined}>{monthDay(j.deadline.date)}</span> : j.deadline.rolling ? '상시' : '—'}</td>
      <td className="app-hide-narrow app-src-cell"><span className="app-chips">{j.sources.map((s) => <SourceTag key={s.url} site={s.site} />)}</span></td>
      <td className="app-fit-cell"><Fit score={j.fit?.score} stale={fitIsStale(j, basis)} /></td>
      <td className="app-hide-narrow app-rowact-cell"><RowTriage job={j} onPick={onPick} /></td>
    </tr>
  )
})

type ListProps = {
  // 발견순일 때 날짜별 머리줄을 넣는다
  byDay: boolean
  main: readonly Job[]
  low: readonly Job[]
  showLow: boolean
  onToggleLow: () => void
  companies: Record<string, Company>
  appByJob: ReadonlyMap<string, Application>
  selectedId: string | null
  fresh: (key: string) => boolean
  onPick: PickFn
  basis: string | null
  // 체크로 고른 공고(적합도 다시 매기기용). 거르기·정렬이 바뀌어도 고른 id는 유지한다
  checked: ReadonlySet<string>
  onCheck: (id: string, checked: boolean) => void
  onCheckAll: (ids: string[], checked: boolean) => void
}

export function JobList({ byDay, main, low, showLow, onToggleLow, companies, appByJob, selectedId, fresh, onPick, basis, checked, onCheck, onCheckAll }: ListProps) {
  const row = (j: Job): ReactNode => (
    <JobRow key={j.id} job={j} found={foundDayLabel(foundDay(j))} company={companies[j.companyId]} app={appByJob.get(j.id)} selected={j.id === selectedId} fresh={fresh(`jobs/${j.id}`)} onPick={onPick} basis={basis} checked={checked.has(j.id)} onCheck={onCheck} />
  )
  const visible = [...main, ...(showLow ? low : [])]
  const allChecked = visible.length > 0 && visible.every((j) => checked.has(j.id))
  return (
    <div className="app-tablebox app-jobbox">
      <table className="ui-table app-jobtable">
        <thead><tr><th scope="col" className="app-check-cell"><input type="checkbox" checked={allChecked} aria-label="보이는 공고 모두 선택" onChange={(e) => onCheckAll(visible.map((j) => j.id), e.target.checked)} /></th><th scope="col" className="app-col-title">공고</th><th scope="col">회사</th><th scope="col" className="app-wide-only">경력</th><th scope="col" className="app-wide-only">마감</th><th scope="col" className="app-hide-narrow app-src-cell">출처</th><th scope="col">적합도</th><th scope="col" className="app-hide-narrow"><span className="ui-sr-only">분류</span></th></tr></thead>
        <tbody>
          {byDay ? groupByFoundDay(main).map((g) => (
            <Fragment key={g.day}>
              <tr className="app-dayrow"><th scope="rowgroup" colSpan={8}>{foundDayLabel(g.day)} 발견 {g.jobs.length}건</th></tr>
              {g.jobs.map(row)}
            </Fragment>
          )) : main.map(row)}
          {low.length > 0 ? (
            <tr className="app-lowrow">
              <td colSpan={8}>
                <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" aria-expanded={showLow} onClick={onToggleLow}>
                  {showLow ? <CaretUp size={16} aria-hidden /> : <CaretDown size={16} aria-hidden />}적합도 {LOW_FIT_BELOW}점 아래 {low.length}건
                </button>
              </td>
            </tr>
          ) : null}
          {showLow ? low.map(row) : null}
        </tbody>
      </table>
      {main.length === 0 && low.length === 0 ? <Empty compact icon={MagnifyingGlass} title="조건에 맞는 공고가 없습니다" text="거르기를 바꾸거나 검색어를 지워 보세요." /> : null}
    </div>
  )
}

// 목록 줄의 회사 칸: 회사 이름과 평판, 성장성. 누르면 회사 상세가 공고 목록 위에 열린다. 판단에 마우스를 올리면 근거가 보인다
function CompanyVerdicts({ c }: { c: Company | undefined }) {
  if (!c) return <span className="app-muted">—</span>
  return (
    <PeekLink className="app-colink" item={{ kind: 'company', id: c.id }} href={href('companies', c.id)}>
      <span className="app-colink__name"><CompanyIcon id={c.id} name={c.name} hasHomepage={c.homepage !== null} />{c.name}</span>
      <VerdictLines c={c} />
    </PeekLink>
  )
}

function VerdictLines({ c }: { c: Company }) {
  const rows = [['평판', c.verdicts.reputation, 'reputation'], ['성장', c.verdicts.growth, 'growth']] as const
  if (rows.every(([, v]) => v.value === 'unknown')) return <span className="app-muted">{c.researchedAt ? '정보 없음' : '조사 전'}</span>
  return (
    <span className="app-coverdict">
      {rows.map(([k, v, kind]) => (
        <span key={k} title={v.why || undefined}>
          <span className="app-coverdict__k">{k}</span>
          {v.value === 'unknown' ? <span className="app-muted">—</span> : <Badge tone={verdictTone[v.value]}>{verdictText(kind, v.value)}</Badge>}
        </span>
      ))}
    </span>
  )
}

// 목록 줄의 지원 표시: 준비 중이면 「지원 준비 중」, 그 뒤로는 단계나 결과
function AppMark({ a }: { a: Application }) {
  const text = a.result ? `지원 ${outcomeLabel[a.result.outcome]}` : a.stage === 'preparing' ? '지원 준비 중' : a.stage === 'applied' ? '지원함' : `지원 ${stageLabel[a.stage]}`
  const tone = a.result ? outcomeTone[a.result.outcome] : a.stage === 'preparing' ? 'neutral' : 'info'
  return <span className="app-appmark"><Badge tone={tone}>{text}</Badge></span>
}
