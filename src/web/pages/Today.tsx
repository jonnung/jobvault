import { useEffect, useMemo, useState } from 'react'
import { Tray, BookmarkSimple, PaperPlaneTilt, CalendarCheck, Sparkle, MagnifyingGlass } from '@phosphor-icons/react'
import { JobFlags, jobFlags } from '../components/JobFlags.tsx'
import { SourceTag } from '../components/SiteIcon.tsx'
import type { VaultState, Change } from '../lib/types.ts'
import { Badge, Fit, Section, Empty } from '../components/ui.tsx'
import { href } from '../lib/router.ts'
import { useRunAgent } from '../components/Run.tsx'
import { ResumeNotice } from '../components/ResumeNotice.tsx'
import { FitNotice } from '../components/FitNotice.tsx'
import { basisAt, fitIsStale } from '../lib/freshness.ts'
import { placeLine } from '../lib/access.ts'
import { daysUntil, longToday, monthDay, relative, relativeIso, todayIso } from '../lib/format.ts'
import { actorLabel, collectionLabel, josa, stageLabel, stageTone, triageLabel } from '../lib/labels.ts'
import { SaveStatus } from '../components/forms.tsx'
import { RowTriage, useTriage } from '../components/JobTriage.tsx'
import { ApplyOriginalButton, AppliedAsk } from '../components/ApplyButtons.tsx'
import { applyTargets, isUrgent, loadTodayPicks, pickPoolSize, DAILY_PICKS } from '../lib/today.ts'

type Todo = { date: string; title: string; meta: string; tone: 'warning' | 'info' | 'neutral'; badge: string; link: string }

export function Today({ state, changes }: { state: VaultState; changes: Change[] }) {
  const run = useRunAgent()
  const sourcesOn = Object.values(state.singles.sources?.skills ?? {}).some((x) => x.enabled)
  const jobs = Object.values(state.jobs).filter((j) => j.mergedInto === null)
  const apps = Object.values(state.applications)
  const companies = state.companies
  const coName = (id: string) => companies[id]?.name ?? id
  const today = todayIso()

  const newJobs = jobs.filter((j) => j.triage === 'new')
  const unseen = jobs.filter((j) => jobFlags(j).isNew).length
  const interested = jobs.filter((j) => j.triage === 'interested')
  const active = apps.filter((a) => a.stage !== 'preparing' && a.stage !== 'closed')
  const basis = basisAt(state)

  const todos: Todo[] = [
    ...apps.filter((a) => a.next?.due && a.stage !== 'closed').map((a) => ({
      date: a.next!.due!, title: `${coName(a.companyId)} ${a.next!.what}`, meta: a.title,
      tone: daysUntil(a.next!.due!) <= 3 ? 'warning' as const : 'info' as const, badge: stageLabel[a.stage], link: href('applications', a.id),
    })),
    ...interested.filter((j) => j.deadline.date && daysUntil(j.deadline.date) >= 0).map((j) => ({
      date: j.deadline.date!, title: `${coName(j.companyId)} ${j.title} 공고 마감`, meta: '관심 공고',
      tone: daysUntil(j.deadline.date!) <= 3 ? 'warning' as const : 'neutral' as const, badge: '마감', link: href('jobs', j.id),
    })),
  ].filter((t) => t.date >= today).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 6)

  const dueThisWeek = todos.filter((t) => daysUntil(t.date) <= 7).length

  // 오늘 고를 공고: 하루 동안 고정한다. 고를 공고가 없어 저장하지 못한 동안에는 분류 전 공고가 늘 때마다 다시 고른다
  const pool = pickPoolSize(jobs)
  const pickIds = useMemo(() => loadTodayPicks(localStorage, today, jobs, DAILY_PICKS), [today, pool]) // eslint-disable-line react-hooks/exhaustive-deps
  const picks = pickIds.map((id) => state.jobs[id]).filter((j): j is NonNullable<typeof j> => j !== undefined)
  const picked = picks.filter((j) => j.triage !== 'new').length

  const targets = applyTargets(jobs, apps)
  const urgent = targets.some((j) => isUrgent(j.deadline.date, daysUntil))
  const [later, setLater] = useState<ReadonlySet<string>>(new Set())
  const toConfirm = apps.filter((a) => a.stage === 'preparing' && !later.has(a.id))

  const triage = useTriage()

  const applySection = targets.length > 0 ? (
    <Section title="지원할 공고">
      <ul className="app-todo">
        {targets.map((j) => {
          const soon = isUrgent(j.deadline.date, daysUntil)
          return (
            <li className="app-todo__row" key={j.id}>
              <span className={`app-todo__when${soon ? ' app-todo__when--soon' : ''}`}>{j.deadline.date ? `${monthDay(j.deadline.date)} 마감` : j.deadline.rolling ? '상시' : '마감 미정'}</span>
              <div className="app-todo__what"><a className="app-link" href={href('jobs', j.id)}><span className="app-todo__title">{j.title}</span></a><span className="app-todo__meta">{coName(j.companyId)}</span></div>
              <ApplyOriginalButton job={j} small />
            </li>
          )
        })}
      </ul>
    </Section>
  ) : null
  const confirmSection = toConfirm.length > 0 ? (
    <Section title="지원했는지 확인할 것">
      <ul className="app-todo">
        {toConfirm.map((a) => (
          <li className="app-todo__row" key={a.id}>
            <div className="app-todo__what"><a className="app-link" href={href('applications', a.id)}><span className="app-todo__title">{a.title}</span></a><span className="app-todo__meta">{coName(a.companyId)}</span></div>
            <AppliedAsk app={a} onLater={() => setLater(new Set([...later, a.id]))} />
          </li>
        ))}
      </ul>
    </Section>
  ) : null

  // 화면을 연 뒤 바뀐 것 + 그 전의 최근 기록(updatedAt 기준)
  const recent = [
    ...jobs.map((d) => ({ c: 'jobs', id: d.id, title: d.title, by: d.updatedBy, at: d.updatedAt, created: d.createdAt === d.updatedAt })),
    ...Object.values(companies).map((d) => ({ c: 'companies', id: d.id, title: d.name, by: d.updatedBy, at: d.updatedAt, created: d.createdAt === d.updatedAt })),
    ...apps.map((d) => ({ c: 'applications', id: d.id, title: `${coName(d.companyId)} ${d.title}`, by: d.updatedBy, at: d.updatedAt, created: d.createdAt === d.updatedAt })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 8)
  const freshKeys = new Set(changes.filter((c) => Date.now() - c.at < 60_000).map((c) => `${c.collection}/${c.id}`))

  const running = Object.values(state.runs).filter((r) => r.status === 'running')

  if (jobs.length === 0 && apps.length === 0) {
    return (
      sourcesOn ? (
        <Empty icon={MagnifyingGlass} title="준비가 끝났습니다" text="켜 둔 사이트에서 찾는 조건에 맞는 공고를 모으고, 공고마다 적합도를 매깁니다. 다 찾으면 이 화면에 오늘 볼 공고가 나옵니다.">
          <button type="button" className="ui-btn ui-btn--primary ui-btn--lg" onClick={() => run({ task: 'find-jobs' })}><MagnifyingGlass size={18} aria-hidden />새 공고 찾기</button>
        </Empty>
      ) : (
        <Empty icon={MagnifyingGlass} title="아직 공고가 없습니다" text="조사 설정에서 공고를 찾을 사이트를 켜 주세요.">
          <a className="ui-btn ui-btn--primary" href={href('sources')}>조사 설정으로 가기</a>
        </Empty>
      )
    )
  }

  return (
    <>
      <div className="app-head">
        <div className="app-head__text">
          <h2 className="ui-heading ui-heading--display">{longToday()}</h2>
          <p>
            {newJobs.length > 0 ? `분류하지 않은 공고가 ${newJobs.length}건 있습니다.` : '찾은 공고를 모두 분류했습니다.'}
            {running.length > 0 ? ` 에이전트가 지금 ${running.length}건을 조사하고 있습니다.` : ''}
          </p>
        </div>
      </div>

      <ResumeNotice state={state} />
      <FitNotice state={state} />

      {urgent ? applySection : null}

      <section className="app-pulse" aria-label="요약">
        <Pulse icon={<Tray size={16} aria-hidden />} label="분류 전 공고" num={newJobs.length} sub={`안 열어 본 공고 ${unseen}건`} />
        <Pulse icon={<BookmarkSimple size={16} aria-hidden />} label="관심 공고" num={interested.length} sub="지원 전 공고" />
        <Pulse icon={<PaperPlaneTilt size={16} aria-hidden />} label="진행 중 지원" num={active.length} sub={active.length > 0 ? `면접 ${active.filter((a) => a.stage === 'interview').length}건` : '없음'} />
        <Pulse icon={<CalendarCheck size={16} aria-hidden />} label="이번 주 할 일" num={dueThisWeek} sub={todos[0] ? `가장 빠른 날 ${monthDay(todos[0].date)}` : '없음'} />
      </section>

      <div className="app-cols">
        <div className="app-cols__main">
          {urgent ? null : applySection}
          {confirmSection}
          <Section title="다가오는 일">
            {todos.length === 0 ? <p className="app-muted">기한이 정해진 일이 없습니다.</p> : (
              <ul className="app-todo">
                {todos.map((t, i) => (
                  <li className="app-todo__row" key={i}>
                    <span className={`app-todo__when${t.tone === 'warning' ? ' app-todo__when--soon' : ''}`}>{monthDay(t.date)}</span>
                    <div className="app-todo__what"><span className="app-todo__title">{t.title}</span><span className="app-todo__meta">{t.meta}</span></div>
                    <Badge tone={t.tone}>{t.badge}</Badge>
                    <a className="ui-btn ui-btn--secondary ui-btn--sm" href={t.link}>보기</a>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title={`오늘 고를 공고 ${picked}/${picks.length}`} actions={newJobs.length > 0 ? <a className="ui-btn ui-btn--ghost ui-btn--sm" href={href('jobs')}>공고에서 모두 보기</a> : undefined}>
            {picks.length === 0 ? <p className="app-muted">분류 전 공고가 없습니다.</p> : (
              <>
                <SaveStatus state={triage.save.state} />
                <div className="app-tablebox">
                  <table className="ui-table">
                    <thead><tr><th scope="col">공고</th><th scope="col" className="app-hide-narrow">출처</th><th scope="col">적합도</th><th scope="col"><span className="ui-sr-only">분류</span></th></tr></thead>
                    <tbody>
                      {picks.map((j) => (
                        <tr key={j.id} className={`app-row${j.triage !== 'new' ? ' app-row--done' : ''}`} onClick={() => { window.location.hash = href('jobs', j.id) }}>
                          <td><a className="app-link" href={href('jobs', j.id)}><span className="ui-table__primary">{j.title} <JobFlags job={j} /></span><span className="ui-table__sub">{[coName(j.companyId), placeLine(j.location.text, state.companies[j.companyId])].filter(Boolean).join(', ')}</span></a></td>
                          <td className="app-hide-narrow"><span className="app-chips">{j.sources.map((s) => <SourceTag key={s.url} site={s.site} />)}</span></td>
                          <td><Fit score={j.fit?.score} stale={fitIsStale(j, basis)} /></td>
                          <td className="app-rowact-cell">
                            <span className="app-pickcell">
                              {j.triage !== 'new' ? <Badge tone={j.triage === 'interested' ? 'info' : 'neutral'}>{triageLabel[j.triage]}</Badge> : null}
                              <RowTriage job={j} onPick={triage.pick} />
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {picked === picks.length ? (
                  <div className="app-pickdone" role="status">
                    <span>오늘 분량을 다 골랐습니다</span>
                    <a className="ui-btn ui-btn--secondary ui-btn--sm" href={href('jobs')}>공고에서 더 보기</a>
                  </div>
                ) : null}
              </>
            )}
          </Section>
        </div>

        <div className="app-cols__aside">
          <Section title="방금 바뀐 것">
            <ol className="app-feed">
              {recent.map((r) => {
                const isFresh = freshKeys.has(`${r.c}/${r.id}`)
                const agent = r.by.startsWith('agent:')
                return (
                  <li className={`app-feed__item${isFresh ? ' app-feed__item--fresh' : ''}`} key={`${r.c}/${r.id}`}>
                    <span className={`app-feed__icon${agent ? ' app-feed__icon--agent' : ''}`}><Sparkle size={14} aria-hidden /></span>
                    <div>
                      <div className="app-feed__text">{actorLabel(r.by)} {r.created ? `${josa(collectionLabel[r.c] ?? '', '을', '를')} 새로 넣었습니다` : `${collectionLabel[r.c] ?? ''} 정보를 업데이트했습니다`}: {r.title}</div>
                      <div className="app-feed__time">{isFresh ? <FreshAgo at={changes.find((c) => `${c.collection}/${c.id}` === `${r.c}/${r.id}`)?.at ?? Date.parse(r.at)} /> : relativeIso(r.at)}</div>
                    </div>
                  </li>
                )
              })}
            </ol>
          </Section>
          {active.length > 0 ? (
            <Section title="진행 중 지원">
              <ul className="app-todo">
                {active.slice(0, 5).map((a) => (
                  <li className="app-todo__row" key={a.id}>
                    <div className="app-todo__what"><span className="app-todo__title">{coName(a.companyId)}</span><span className="app-todo__meta">{a.title}</span></div>
                    <Badge tone={stageTone[a.stage]}>{a.stageNote || stageLabel[a.stage]}</Badge>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </div>
      </div>
      {triage.askNode}
    </>
  )
}

// 방금 바뀐 것의 시간은 이 칸만 5초마다 다시 그려 「방금」에서 「N초 전」으로 넘어가게 한다
function FreshAgo({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(t)
  }, [])
  return <>{relative(at, now)}</>
}

function Pulse({ icon, label, num, sub }: { icon: React.ReactNode; label: string; num: number; sub: string }) {
  return (
    <div className="app-pulse__cell">
      <span className="app-pulse__label">{icon}{label}</span>
      <span className="app-pulse__num">{num}</span>
      <span className="app-pulse__sub">{sub}</span>
    </div>
  )
}
