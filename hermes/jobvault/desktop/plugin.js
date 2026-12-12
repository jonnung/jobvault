// jobvault — Hermes Desktop 반쪽.
//
// 페이지 /jobvault(오늘·공고·지원 탭), 레일 버튼, 트랜스크립트 디렉티브 ::jobvault-job{id="J-0001"},
// ⌘K 명령을 낸다. 데이터는 같은 패키지의 dashboard/plugin_api.py(ctx.rest)를 거쳐 jobvault 서버에서 온다.
// 설계는 hermes/DESIGN.md. 이 파일은 컴파일하지 않고 그대로 불러오므로 JSX를 쓰지 않는다.
//
// 스타일: 배치는 인라인 style, 색은 var(--ui-*)만. Tailwind 클래스는 앱 번들에 이미 있는 것만 믿을 수 있어서
// 배치에는 쓰지 않는다. 모양은 앱의 UI 키트(Button, Badge, SegmentedControl …)에 맡긴다.

import {
  atom,
  Badge,
  Button,
  Codicon,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  host,
  Input,
  PALETTE_AREA,
  queryClient,
  ROUTES_AREA,
  ScrollArea,
  SearchField,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SIDEBAR_NAV_AREA,
  Skeleton,
  StatusDot,
  Textarea,
  Tip,
  TRANSCRIPT_DIRECTIVE_AREA,
  useQuery,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const PLUGIN_ID = 'jobvault'
const ROUTE = '/jobvault'
const DEFAULT_WEB_URL = 'http://127.0.0.1:4777'
const JOB_ID_RE = /^J-\d{4,}$/
const STATE_KEY = ['jobvault', 'state']

/** register에서 채운다. 컴포넌트가 ctx.rest, ctx.os, ctx.storage를 쓴다. */
let CTX = null

/** 현재 탭, 공고 탭에서 열 공고(디렉티브 카드의 「자세히」가 채운다) */
const $tab = atom('today')
const $openJob = atom(null)
/** 지원 탭: 오른쪽 pane에 연 지원 기록 id */
const $openApp = atom(null)
/** 지원 탭: 지원 상세 오른쪽에 겹쳐 연 공고·회사 { kind: 'job' | 'company', id } */
const $peek = atom(null)

// ---------------------------------------------------------------- 작은 도우미

/** jsx/jsxs 호출을 줄이는 도우미: h(type, props, ...children). key는 props.key로 준다. */
function h(type, props, ...children) {
  const { key, ...rest } = props || {}
  const kids = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false)

  if (kids.length === 0) {
    return jsx(type, rest, key)
  }

  if (kids.length === 1) {
    return jsx(type, { ...rest, children: kids[0] }, key)
  }

  return jsxs(type, { ...rest, children: kids }, key)
}

const row = (extra = {}) => ({ alignItems: 'center', display: 'flex', gap: 8, ...extra })
const col = (extra = {}) => ({ display: 'flex', flexDirection: 'column', gap: 8, ...extra })
const muted = { color: 'var(--ui-text-tertiary)' }
const ellipsis = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

const TRIAGE_LABEL = { new: '분류 전', interested: '관심', later: '보류', skipped: '제외' }
const STAGES = ['preparing', 'applied', 'screening', 'assignment', 'interview', 'offer', 'closed']
const STAGE_LABEL = {
  preparing: '준비 중',
  applied: '지원함',
  screening: '서류 심사',
  assignment: '과제',
  interview: '면접',
  offer: '오퍼',
  closed: '끝남'
}

const OUTCOMES = ['rejected', 'withdrawn', 'offer-accepted', 'offer-declined', 'no-response']
const OUTCOME_LABEL = {
  rejected: '탈락',
  withdrawn: '지원 철회',
  'offer-accepted': '오퍼 수락',
  'offer-declined': '오퍼 거절',
  'no-response': '답 없음'
}
const OUTCOME_VARIANT = { rejected: 'warn', withdrawn: 'muted', 'offer-accepted': 'success', 'offer-declined': 'muted', 'no-response': 'muted' }
const TASK_LABEL = {
  'find-jobs': '새 공고 찾기',
  'update-jobs': '공고 업데이트',
  'research-company': '회사 조사',
  'import-resume': '이력서 읽기',
  commute: '출퇴근 시간',
  'update-application': '지원 기록 갱신',
  'prep-application': '지원 준비'
}
const VERDICT_LABEL = { good: '좋음', ok: '보통', weak: '약함', unknown: '모름' }
const VERDICT_VARIANT = { good: 'success', ok: 'default', weak: 'warn', unknown: 'muted' }

function pad(n) {
  return String(n).padStart(2, '0')
}

function todayIso() {
  const d = new Date()

  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function daysUntil(iso) {
  const [y, m, d] = String(iso).split('-').map(Number)
  const now = new Date()

  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000)
}

function monthDay(iso) {
  const [, m, d] = String(iso).split('-').map(Number)

  return `${m}/${d}`
}

/** 이 컴퓨터 시간대 오프셋을 붙인 ISO 시각(예: 2026-12-06T09:12:00+09:00). jobvault 서버의 nowIso와 같은 꼴 */
function nowIso(now = new Date()) {
  const off = -now.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = n => pad(Math.floor(Math.abs(n)))
  const local = new Date(now.getTime() + off * 60000).toISOString().slice(0, 19)

  return `${local}${sign}${abs(off / 60)}:${abs(off % 60)}`
}

/** ISO 시각 → 'MM-DD HH:mm' */
function monthDayTime(iso) {
  const d = new Date(iso)

  if (!iso || Number.isNaN(d.getTime())) {
    return iso || '—'
  }

  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const isOpenJob = job => (job.sources || []).some(s => s.open)
const liveJobs = state => Object.values(state.jobs || {}).filter(j => !j.mergedInto)
const companyName = (state, id) => state.companies?.[id]?.name || id || ''
const scoreOf = job => (job.fit && Number.isInteger(job.fit.score) ? job.fit.score : null)
const runningRuns = state => Object.values(state?.runs || {}).filter(r => r.status === 'running')

function deadlineText(job) {
  const date = job.deadline?.date

  if (date) {
    const n = daysUntil(date)

    return `${monthDay(date)} 마감${n >= 0 ? ` · D-${n}` : ' · 지남'}`
  }

  return job.deadline?.rolling ? '상시 채용' : '마감 미정'
}

/** ctx.rest의 오류는 `Error("404: <몸체>")`다. 상태 코드와 사람이 읽을 문구를 꺼낸다. */
function restError(err) {
  const message = err instanceof Error ? err.message : String(err)
  const m = /^(\d{3})\b/.exec(message)
  let detail = message
  const brace = message.indexOf('{')

  if (brace !== -1) {
    try {
      const body = JSON.parse(message.slice(brace))

      detail = body.message || body.error || (typeof body.detail === 'string' ? body.detail : '') || message
    } catch {
      // JSON이 아니면 원문을 그대로 쓴다
    }
  }

  return { status: m ? Number(m[1]) : 0, detail }
}

/** 화면이 어느 안내를 그릴지: agent(체이스가 아님), down(서버 꺼짐), error(그 밖) */
function classify(err) {
  if (!err) {
    return null
  }

  const { status } = restError(err)

  if (status === 404 || status === 403) {
    return 'agent'
  }

  return status === 503 ? 'down' : 'error'
}

const rest = (path, opts) => CTX.rest(path, opts)

function useVault(options = {}) {
  const profile = useValue(host.state.profile)

  return useQuery({
    queryFn: () => rest('/state'),
    queryKey: [...STATE_KEY, profile],
    refetchInterval: query => (options.poll === false ? false : runningRuns(query.state.data).length ? 5000 : 15000),
    retry: false,
    staleTime: 5000
  })
}

/** 백엔드가 불러온 플러그인 판(/health의 plugin). 서버가 꺼져 있어도 온다 */
function usePluginInfo() {
  const profile = useValue(host.state.profile)

  const query = useQuery({
    queryFn: () => rest('/health'),
    queryKey: ['jobvault', 'health', profile],
    refetchInterval: 60000,
    retry: false,
    staleTime: 30000
  })

  return query.data?.plugin || null
}

const refresh = () => queryClient.invalidateQueries({ queryKey: STATE_KEY })

function fail(err, fallback) {
  host.notify({ kind: 'error', message: `${fallback}: ${restError(err).detail}` })
}

async function setTriage(jobId, triage) {
  try {
    await rest(`/jobs/${jobId}`, { body: { triage }, method: 'PATCH' })
    await refresh()
  } catch (err) {
    fail(err, '분류를 바꾸지 못했습니다')
  }
}

async function createApplication(job, state) {
  const source = (job.sources || []).find(s => s.open) || (job.sources || [])[0]

  try {
    await rest('/applications', {
      body: { channel: source ? `${source.site} 지원` : null, companyId: job.companyId, jobId: job.id, title: job.title },
      method: 'POST'
    })
    await refresh()
    host.notify({ kind: 'success', message: `${companyName(state, job.companyId)} 지원 기록을 만들었습니다` })
  } catch (err) {
    fail(err, '지원 기록을 만들지 못했습니다')
  }
}

async function moveStage(app, stage) {
  const appliedAt = app.appliedAt || (stage === 'preparing' ? null : todayIso())

  try {
    await rest(`/applications/${app.id}`, { body: { appliedAt, result: null, stage }, method: 'PATCH' })
    await refresh()
  } catch (err) {
    fail(err, '단계를 옮기지 못했습니다')
  }
}

/** 지원 기록 하나를 고친다. 성공하면 true. okMessage가 있으면 성공 알림을 띄운다 */
async function patchApplication(id, body, okMessage) {
  try {
    await rest(`/applications/${id}`, { body, method: 'PATCH' })
    await refresh()

    if (okMessage) {
      host.notify({ kind: 'success', message: okMessage })
    }

    return true
  } catch (err) {
    fail(err, '지원 기록을 고치지 못했습니다')

    return false
  }
}

async function startRun(task, state, extra = {}) {
  try {
    const current = state || (await rest('/state'))
    const agent = current?.singles?.settings?.defaultAgent || 'claude-code'

    await rest('/runs', { body: { agent, task, ...extra }, method: 'POST' })
    await refresh()
    host.notify({ kind: 'info', message: `${TASK_LABEL[task] || task}을(를) 시작했습니다` })
  } catch (err) {
    const { status, detail } = restError(err)

    host.notify({ kind: status === 409 ? 'warning' : 'error', message: `${TASK_LABEL[task] || task}: ${detail}` })
  }
}

function openJobInPage(jobId) {
  $openJob.set(jobId)
  $tab.set('jobs')
  host.navigate(ROUTE)
}

const webUrl = () => String(CTX.storage.get('webUrl', DEFAULT_WEB_URL) || DEFAULT_WEB_URL)
const openExternal = url => void CTX.os.openExternal(url)

// ---------------------------------------------------------------- 공용 조각

function Avatar({ name }) {
  return h(
    'span',
    {
      'aria-hidden': 'true',
      style: {
        background: 'var(--ui-bg-quaternary)',
        borderRadius: 6,
        color: 'var(--ui-text-secondary)',
        display: 'grid',
        flex: '0 0 auto',
        fontSize: 12,
        fontWeight: 600,
        height: 28,
        placeItems: 'center',
        width: 28
      }
    },
    (String(name || '?').trim()[0] || '?').toUpperCase()
  )
}

function ScoreBadge({ job }) {
  const score = scoreOf(job)

  if (score === null) {
    return h(Badge, { variant: 'muted' }, '미평가')
  }

  return h(Badge, { variant: score >= 75 ? 'success' : score >= 55 ? 'default' : 'muted' }, `${score}점`)
}

function TriageBadge({ triage }) {
  return h(Badge, { variant: triage === 'interested' ? 'default' : 'outline' }, TRIAGE_LABEL[triage] || triage)
}

function Section({ title, count, children }) {
  return h(
    'section',
    { style: col({ gap: 6 }) },
    h(
      'div',
      { style: row({ ...muted, fontSize: 11, fontWeight: 600, gap: 6 }) },
      h('span', null, title),
      count !== undefined ? h('span', { style: { fontWeight: 400 } }, String(count)) : null
    ),
    children
  )
}

function Line({ lead, title, meta, trailing, onClick }) {
  return h(
    'div',
    {
      onClick,
      onKeyDown: event => {
        if (onClick && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          onClick()
        }
      },
      role: onClick ? 'button' : undefined,
      style: row({
        borderBottom: '1px solid var(--ui-stroke-secondary)',
        cursor: onClick ? 'pointer' : 'default',
        gap: 10,
        padding: '8px 2px'
      }),
      tabIndex: onClick ? 0 : undefined
    },
    lead,
    h(
      'span',
      { style: { flex: '1 1 0', minWidth: 0 } },
      h('div', { style: { ...ellipsis, color: 'var(--ui-text-primary)', fontSize: 13 } }, title),
      meta ? h('div', { style: { ...ellipsis, ...muted, fontSize: 11, marginTop: 2 } }, meta) : null
    ),
    trailing ? h('span', { style: row({ flex: '0 0 auto', gap: 6 }) }, trailing) : null
  )
}

function Notice({ title, description, action }) {
  return h(
    'div',
    { style: { display: 'grid', flex: 1, height: '100%', placeItems: 'center', padding: 24 } },
    h(EmptyState, { action, description, title })
  )
}

// ---------------------------------------------------------------- 페이지 머리

function PluginVersion() {
  const plugin = usePluginInfo()

  if (!plugin || !plugin.version) {
    return null
  }

  const text = `v${plugin.version}${plugin.commit ? ` · ${plugin.commit}` : ''}`
  const disk = plugin.disk || {}

  const title = [
    `불러온 판: ${text}`,
    plugin.loadedAt ? `로드 시각: ${plugin.loadedAt.replace('T', ' ').slice(0, 19)}` : null,
    `디스크 판: v${disk.version || '?'}${disk.commit ? ` · ${disk.commit}` : ''}`,
    plugin.stale ? '디스크가 더 새 판입니다. 터미널에서 hermes gateway restart' : null
  ]
    .filter(Boolean)
    .join('\n')

  return h(
    Tip,
    { label: title },
    h(
      'span',
      { style: row({ gap: 6 }) },
      h('span', { style: { ...muted, fontSize: 11 } }, text),
      plugin.stale ? h(Badge, { variant: 'warn' }, '게이트웨이 재시작 필요') : null
    )
  )
}

function PageHeader({ state, onRefresh, fetching }) {
  const running = runningRuns(state)
  const runningTasks = new Set(running.map(r => r.task))
  const tone = state ? 'good' : 'warn'

  const runButton = (task, icon) =>
    h(
      Button,
      { disabled: !state || runningTasks.has(task), onClick: () => void startRun(task, state), size: 'sm', variant: 'outline' },
      h(Codicon, { name: icon, size: '0.85rem' }),
      TASK_LABEL[task]
    )

  return h(
    'header',
    { style: row({ borderBottom: '1px solid var(--ui-stroke-secondary)', flexWrap: 'wrap', gap: 10, padding: '10px 16px' }) },
    h(
      'div',
      { style: row({ gap: 8 }) },
      h(StatusDot, { tone }),
      h('span', { style: { color: 'var(--ui-text-primary)', fontSize: 14, fontWeight: 600 } }, 'jobvault'),
      h('span', { style: { ...muted, fontSize: 11 } }, state ? '연결됨' : '연결 안 됨'),
      h(PluginVersion)
    ),
    running.length
      ? h(
          Badge,
          { variant: 'default' },
          h(Codicon, { name: 'loading', size: '0.75rem', spinning: true }),
          running.map(r => TASK_LABEL[r.task] || r.task).join(', ') + ' 실행 중'
        )
      : null,
    h('span', { style: { flex: 1 } }),
    runButton('find-jobs', 'search'),
    runButton('update-jobs', 'sync'),
    h(
      Tip,
      { label: '지금 다시 읽기' },
      h(
        Button,
        { 'aria-label': '새로고침', disabled: fetching, onClick: onRefresh, size: 'icon-compact', variant: 'ghost' },
        h(Codicon, { name: 'refresh', size: '0.9rem', spinning: fetching })
      )
    ),
    h(
      Tip,
      { label: `설정·지도·온보딩은 웹 화면에서 (${webUrl()})` },
      h(
        Button,
        { onClick: () => openExternal(webUrl()), size: 'sm', variant: 'ghost' },
        h(Codicon, { name: 'link-external', size: '0.85rem' }),
        'jobvault 웹 열기'
      )
    )
  )
}

// ---------------------------------------------------------------- 오늘 탭

function JobLine({ job, state, trailing }) {
  return h(Line, {
    lead: h(Avatar, { name: companyName(state, job.companyId) }),
    meta: `${companyName(state, job.companyId)} · ${deadlineText(job)}`,
    onClick: () => {
      $openJob.set(job.id)
      $tab.set('jobs')
    },
    title: job.title,
    trailing
  })
}

function TodayTab({ state }) {
  const jobs = liveJobs(state)
  const apps = Object.values(state.applications || {})
  const appliedJobIds = new Set(apps.map(a => a.jobId).filter(Boolean))
  const today = todayIso()
  const byDeadline = (a, b) => (a.deadline?.date || '9999').localeCompare(b.deadline?.date || '9999') || a.id.localeCompare(b.id)

  const toApply = jobs.filter(j => j.triage === 'interested' && isOpenJob(j) && !appliedJobIds.has(j.id)).sort(byDeadline)

  const upcoming = [
    ...apps
      .filter(a => a.next?.due && a.stage !== 'closed' && a.next.due >= today)
      .map(a => ({
        app: a,
        date: a.next.due,
        meta: a.title,
        title: `${companyName(state, a.companyId)} ${a.next.what}`
      })),
    ...jobs
      .filter(j => j.triage === 'interested' && isOpenJob(j) && j.deadline?.date && daysUntil(j.deadline.date) >= 0 && daysUntil(j.deadline.date) <= 14)
      .map(j => ({ date: j.deadline.date, job: j, meta: '관심 공고', title: `${companyName(state, j.companyId)} ${j.title} 마감` }))
  ]
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 8)

  const fresh = jobs
    .filter(j => j.triage === 'new' && isOpenJob(j))
    .sort((a, b) => (scoreOf(b) ?? -1) - (scoreOf(a) ?? -1) || a.id.localeCompare(b.id))
  const freshTop = fresh.slice(0, 8)

  const triageButtons = job =>
    [
      ['interested', '관심'],
      ['later', '보류'],
      ['skipped', '제외']
    ].map(([value, label]) =>
      h(Button, { key: value, onClick: () => void setTriage(job.id, value), size: 'xs', variant: 'outline' }, label)
    )

  return h(
    'div',
    { style: col({ gap: 20, padding: 16 }) },
    h(
      Section,
      { count: toApply.length, title: '지원할 공고' },
      toApply.length
        ? toApply.slice(0, 8).map(job =>
            h(JobLine, {
              job,
              key: job.id,
              state,
              trailing: [
                h(ScoreBadge, { job, key: 's' }),
                h(
                  Button,
                  { key: 'a', onClick: () => void createApplication(job, state), size: 'xs', variant: 'secondary' },
                  '지원 기록 만들기'
                )
              ]
            })
          )
        : h('div', { style: { ...muted, fontSize: 12 } }, '관심 표시하고 아직 지원 기록이 없는 공고가 없습니다.')
    ),
    h(
      Section,
      { count: upcoming.length, title: '다가오는 일' },
      upcoming.length
        ? upcoming.map((item, i) =>
            h(Line, {
              key: `${item.date}-${i}`,
              lead: h(
                'span',
                { style: { ...muted, flex: '0 0 auto', fontSize: 12, fontVariantNumeric: 'tabular-nums', width: 40 } },
                monthDay(item.date)
              ),
              meta: item.meta,
              onClick: item.job ? () => openJobInPage(item.job.id) : () => $tab.set('apps'),
              title: item.title,
              trailing: h(Badge, { variant: daysUntil(item.date) <= 3 ? 'warn' : 'outline' }, `D-${daysUntil(item.date)}`)
            })
          )
        : h('div', { style: { ...muted, fontSize: 12 } }, '14일 안에 잡힌 마감이나 일정이 없습니다.')
    ),
    h(
      Section,
      { count: fresh.length, title: '새 공고(적합도 순)' },
      freshTop.length
        ? freshTop.map(job =>
            h(JobLine, { job, key: job.id, state, trailing: [h(ScoreBadge, { job, key: 's' }), triageButtons(job)] })
          )
        : h('div', { style: { ...muted, fontSize: 12 } }, '분류하지 않은 새 공고가 없습니다.')
    )
  )
}

// ---------------------------------------------------------------- 공고 탭

function JobSections({ job }) {
  const list = (title, items) =>
    items && items.length
      ? h(
          Section,
          { key: title, title },
          h(
            'ul',
            { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6, margin: 0, paddingLeft: 18 } },
            items.map((text, i) => h('li', { key: i }, text))
          )
        )
      : null

  return [
    job.fit
      ? h(
          Section,
          { key: 'fit', title: '적합도' },
          h('div', { style: row() }, h(ScoreBadge, { job }), h('span', { style: { ...muted, fontSize: 11 } }, `${job.fit.scoredAt || ''}`.slice(0, 10))),
          list('근거', job.fit.reasons),
          list('걸리는 점', job.fit.gaps)
        )
      : null,
    list('주요 업무', job.duties),
    list('요건', job.requirements),
    list('우대', job.preferred),
    job.hiring ? list('전형', [...(job.hiring.steps || []), ...(job.hiring.notes || [])]) : null
  ]
}

function CompanySection({ company }) {
  if (!company) {
    return null
  }

  const verdicts = company.verdicts || {}
  const labels = { benefits: '복지', growth: '성장성', reputation: '평판' }
  const commute = company.commute

  return h(
    Section,
    { title: `회사 · ${company.name}` },
    company.summary ? h('div', { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6 } }, company.summary) : null,
    Object.keys(labels).map(key =>
      verdicts[key]
        ? h(
            'div',
            { key, style: row({ alignItems: 'flex-start', fontSize: 12 }) },
            h(Badge, { variant: VERDICT_VARIANT[verdicts[key].value] || 'muted' }, `${labels[key]} ${VERDICT_LABEL[verdicts[key].value] || ''}`),
            verdicts[key].why ? h('span', { style: { color: 'var(--ui-text-secondary)', flex: 1, minWidth: 0 } }, verdicts[key].why) : null
          )
        : null
    ),
    commute
      ? h(
          'div',
          { style: { color: 'var(--ui-text-secondary)', fontSize: 12 } },
          `출퇴근 ${commute.minutes}분 · ${commute.route} (${commute.from}에서, ${commute.basis})`
        )
      : null
  )
}

function CompanyDetail({ company, state }) {
  if (!company) {
    return null
  }

  const meta = [
    (company.industry || []).join(', '),
    company.size?.employees ? `${company.size.employees}명` : null,
    company.founded ? `${company.founded}년 설립` : null,
    company.funding
  ].filter(Boolean)
  const verdicts = company.verdicts || {}
  const verdictLabels = { benefits: '복지', growth: '성장성', reputation: '평판' }
  const verdictsFound = Object.keys(verdictLabels).some(key => verdicts[key])
  const commute = company.commute
  const hasVerdictSection = verdictsFound || commute
  const jobs = liveJobs(state).filter(j => j.companyId === company.id).sort((a, b) => (scoreOf(b) ?? -1) - (scoreOf(a) ?? -1))
  const list = (title, items) =>
    items && items.length
      ? h(
          Section,
          { key: title, title },
          h(
            'ul',
            { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6, margin: 0, paddingLeft: 18 } },
            items.map((text, i) => h('li', { key: i }, text))
          )
        )
      : null

  return h(
    ScrollArea,
    { style: { flex: '1 1 0', minHeight: 0, minWidth: 0 } },
    h(
      'div',
      { style: col({ gap: 16, padding: 16 }) },
      h(
        'div',
        { style: col({ gap: 2 }) },
        h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 16, fontWeight: 600 } }, company.name),
        meta.length ? h('div', { style: { ...muted, fontSize: 11 } }, meta.join(' · ')) : null,
        company.address?.text ? h('div', { style: { ...muted, fontSize: 11 } }, company.address.text) : null
      ),
      company.homepage
        ? h(Button, { onClick: () => openExternal(company.homepage), size: 'xs', variant: 'link' }, h(Codicon, { name: 'link-external', size: '0.75rem' }), '홈페이지')
        : null,
      company.summary
        ? h('div', { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6 } }, company.summary)
        : company.researchedAt
          ? null
          : h('div', { style: { ...muted, fontSize: 12 } }, '아직 조사하지 않은 회사입니다.'),
      hasVerdictSection
        ? h(
            Section,
            { title: '판단' },
            Object.keys(verdictLabels).map(key =>
              verdicts[key]
                ? h(
                    'div',
                    { key, style: row({ alignItems: 'flex-start', fontSize: 12 }) },
                    h(Badge, { variant: VERDICT_VARIANT[verdicts[key].value] || 'muted' }, `${verdictLabels[key]} ${VERDICT_LABEL[verdicts[key].value] || ''}`),
                    verdicts[key].why ? h('span', { style: { color: 'var(--ui-text-secondary)', flex: 1, minWidth: 0 } }, verdicts[key].why) : null
                  )
                : null
            ),
            commute
              ? h(
                  'div',
                  { style: { color: 'var(--ui-text-secondary)', fontSize: 12 } },
                  `출퇴근 ${commute.minutes}분 · ${commute.route} (${commute.from}에서, ${commute.basis})`
                )
              : null
          )
        : null,
      list('장점', company.pros),
      list('단점', company.cons),
      list('복지', company.benefits),
      list('면접에서 물을 것', company.askInInterview),
      h(
        Section,
        { title: '이 회사 공고', count: jobs.length },
        jobs.length
          ? jobs.map(job =>
              h(Line, {
                key: job.id,
                title: job.title,
                meta: deadlineText(job),
                trailing: h(ScoreBadge, { job }),
                onClick: () => $peek.set({ kind: 'job', id: job.id })
              })
            )
          : h('div', { style: { ...muted, fontSize: 11 } }, '열린 공고가 없습니다.')
      )
    )
  )
}

function JobDetail({ job, state }) {
  const company = state.companies?.[job.companyId]
  const app = Object.values(state.applications || {}).find(a => a.jobId === job.id && a.stage !== 'closed')
  const sources = job.sources || []

  const triageButton = value =>
    h(
      Button,
      {
        disabled: job.triage === value,
        key: value,
        onClick: () => void setTriage(job.id, value),
        size: 'sm',
        variant: job.triage === value ? 'secondary' : 'outline'
      },
      value === 'new' ? '분류 전으로' : TRIAGE_LABEL[value]
    )

  return h(
    ScrollArea,
    { style: { flex: '1 1 0', minHeight: 0, minWidth: 0 } },
    h(
      'div',
      { style: col({ gap: 16, padding: 16 }) },
      h(
        'div',
        { style: col({ gap: 6 }) },
        h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 16, fontWeight: 600 } }, job.title),
        h(
          'div',
          { style: row({ flexWrap: 'wrap', gap: 6 }) },
          h('span', { style: { color: 'var(--ui-text-secondary)', fontSize: 12 } }, companyName(state, job.companyId)),
          h(ScoreBadge, { job }),
          h(TriageBadge, { triage: job.triage }),
          h(Badge, { variant: 'outline' }, deadlineText(job)),
          isOpenJob(job) ? null : h(Badge, { variant: 'warn' }, '마감됨')
        ),
        h(
          'div',
          { style: { ...muted, fontSize: 11 } },
          [job.location?.text, job.salaryText, job.employmentType !== 'unknown' ? job.employmentType : null].filter(Boolean).join(' · ')
        )
      ),
      h(
        'div',
        { style: row({ flexWrap: 'wrap' }) },
        ['interested', 'later', 'skipped', 'new'].map(triageButton),
        app
          ? h(Badge, { variant: 'success' }, `지원 기록 ${app.id} · ${STAGE_LABEL[app.stage]}`)
          : h(Button, { onClick: () => void createApplication(job, state), size: 'sm', variant: 'default' }, '지원 기록 만들기')
      ),
      job.summary ? h('div', { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6 } }, job.summary) : null,
      job.note ? h('div', { style: { ...muted, fontSize: 12 } }, `메모: ${job.note}`) : null,
      JobSections({ job }),
      h(CompanySection, { company }),
      sources.length
        ? h(
            Section,
            { title: '출처' },
            sources.map((s, i) =>
              h(
                'div',
                { key: i, style: row({ fontSize: 12 }) },
                h(
                  Button,
                  { onClick: () => openExternal(s.url), size: 'xs', variant: 'link' },
                  h(Codicon, { name: 'link-external', size: '0.75rem' }),
                  s.site
                ),
                s.open ? null : h(Badge, { variant: 'muted' }, '마감')
              )
            )
          )
        : null
    )
  )
}

const TRIAGE_FILTERS = [
  { id: 'all', label: '전체' },
  { id: 'new', label: '분류 전' },
  { id: 'interested', label: '관심' },
  { id: 'later', label: '보류' },
  { id: 'skipped', label: '제외' }
]

function JobsTab({ state }) {
  const wanted = useValue($openJob)
  const [selected, setSelected] = useState(null)
  const [query, setQuery] = useState('')
  const [triage, setTriageFilter] = useState('all')
  const [minScore, setMinScore] = useState('0')
  const [openOnly, setOpenOnly] = useState(true)

  useEffect(() => {
    if (wanted) {
      setSelected(wanted)
      setTriageFilter('all')
      setQuery('')
      setMinScore('0')
      setOpenOnly(false)
      $openJob.set(null)
    }
  }, [wanted])

  useEffect(() => {
    const job = selected && state.jobs?.[selected]

    if (job && !job.viewedAt) {
      rest(`/jobs/${job.id}/viewed`, { method: 'POST' }).then(refresh, () => undefined)
    }
  }, [selected]) // eslint-disable-line

  const needle = query.trim().toLowerCase()
  const min = Number(minScore)

  const jobs = liveJobs(state)
    .filter(j => triage === 'all' || j.triage === triage)
    .filter(j => !openOnly || isOpenJob(j))
    .filter(j => min === 0 || (scoreOf(j) ?? -1) >= min)
    .filter(
      j =>
        !needle ||
        j.title.toLowerCase().includes(needle) ||
        companyName(state, j.companyId).toLowerCase().includes(needle) ||
        (j.stack || []).some(s => s.toLowerCase().includes(needle))
    )
    .sort((a, b) => (scoreOf(b) ?? -1) - (scoreOf(a) ?? -1) || a.id.localeCompare(b.id))

  const current = selected && state.jobs?.[selected] && !state.jobs[selected].mergedInto ? state.jobs[selected] : null

  return h(
    'div',
    { style: { display: 'flex', flex: '1 1 0', minHeight: 0 } },
    h(
      'div',
      { style: { borderRight: '1px solid var(--ui-stroke-secondary)', display: 'flex', flex: '0 0 min(380px, 45%)', flexDirection: 'column', minHeight: 0 } },
      h(
        'div',
        { style: col({ gap: 8, padding: '10px 12px' }) },
        h(SearchField, { onChange: setQuery, placeholder: '제목, 회사, 기술 검색', value: query }),
        h(SegmentedControl, { onChange: setTriageFilter, options: TRIAGE_FILTERS, sizing: 'content', value: triage }),
        h(
          'div',
          { style: row() },
          h(
            Select,
            { onValueChange: setMinScore, value: minScore },
            h(SelectTrigger, { 'aria-label': '최소 적합도' }, h(SelectValue, null)),
            h(
              SelectContent,
              null,
              ['0', '50', '60', '70', '80'].map(v => h(SelectItem, { key: v, value: v }, v === '0' ? '점수 상관없이' : `${v}점 이상`))
            )
          ),
          h(
            Button,
            { onClick: () => setOpenOnly(v => !v), size: 'sm', variant: openOnly ? 'secondary' : 'outline' },
            openOnly ? '열린 공고만' : '마감 포함'
          ),
          h('span', { style: { ...muted, fontSize: 11, marginLeft: 'auto' } }, `${jobs.length}건`)
        )
      ),
      h(
        ScrollArea,
        { style: { flex: '1 1 0', minHeight: 0 } },
        h(
          'div',
          { style: { padding: '0 12px 12px' } },
          jobs.length
            ? jobs.map(job =>
                h(
                  'div',
                  {
                    key: job.id,
                    style: {
                      background: job.id === selected ? 'var(--ui-bg-quaternary)' : undefined,
                      borderRadius: 6
                    }
                  },
                  h(Line, {
                    lead: h(Avatar, { name: companyName(state, job.companyId) }),
                    meta: `${companyName(state, job.companyId)} · ${deadlineText(job)}`,
                    onClick: () => setSelected(job.id),
                    title: job.title,
                    trailing: [h(ScoreBadge, { job, key: 's' }), job.triage === 'new' ? null : h(TriageBadge, { key: 't', triage: job.triage })]
                  })
                )
              )
            : h(EmptyState, { description: '필터를 바꿔 보세요.', title: '조건에 맞는 공고가 없습니다' })
        )
      )
    ),
    current
      ? h(JobDetail, { job: current, key: current.id, state })
      : h(Notice, { description: '왼쪽 목록에서 공고를 고르면 적합도 근거와 회사 정보가 여기에 보입니다.', title: '공고를 고르세요' })
  )
}

// ---------------------------------------------------------------- 지원 탭

function AppQuickEvent({ app }) {
  const [title, setTitle] = useState('')

  const add = async () => {
    const ok = await patchApplication(
      app.id,
      { events: [...app.events, { at: nowIso(), title: title.trim(), note: '', tone: 'neutral' }] },
      '기록했습니다'
    )

    if (ok) setTitle('')
  }

  return h(
    'form',
    {
      onSubmit: e => {
        e.preventDefault()
        if (title.trim()) void add()
      },
      style: row({ gap: 6 })
    },
    h(Input, { value: title, onChange: e => setTitle(e.target.value), placeholder: '한 줄 기록 더하기', 'aria-label': '기록 더하기' }),
    h(Button, { type: 'submit', size: 'sm', variant: 'outline', disabled: !title.trim() }, '기록')
  )
}

function AppTell({ app, state }) {
  const [note, setNote] = useState('')
  // 에이전트가 기록을 더하면(맡긴 일이 끝나면) 적어 둔 글을 비운다
  const seen = useRef(app.events.length)
  useEffect(() => {
    if (app.events.length > seen.current) setNote('')
    seen.current = app.events.length
  }, [app.events.length])

  return h(
    'section',
    { style: col({ background: 'var(--ui-bg-card)', border: '1px solid var(--ui-stroke-secondary)', borderRadius: 8, gap: 8, padding: 12 }) },
    h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 13, fontWeight: 600 } }, '무슨 일이 있었나요?'),
    h(Textarea, {
      'aria-label': '생긴 일',
      onChange: e => setNote(e.target.value),
      placeholder: '예: 오늘 1차 면접 안내 메일 받음. 12월 12일 오후 2시 판교 본사, 포트폴리오 가져오라고 함\n받은 메일을 그대로 붙여 넣어도 됩니다',
      rows: 4,
      value: note
    }),
    h(
      'div',
      { style: row({ flexWrap: 'wrap', gap: 6 }) },
      h(
        Button,
        {
          disabled: !note.trim(),
          onClick: () => void startRun('update-application', state, { note: note.trim(), target: app.id }),
          size: 'sm',
          variant: 'default'
        },
        h(Codicon, { name: 'sparkle', size: '0.75rem' }),
        '에이전트에게 정리 맡기기'
      ),
      app.stage === 'preparing'
        ? h(
            Button,
            {
              onClick: () =>
                void patchApplication(
                  app.id,
                  {
                    appliedAt: todayIso(),
                    events: [...app.events, { at: nowIso(), note: '', title: '지원했다', tone: 'info' }],
                    stage: 'applied'
                  },
                  '지원함으로 바꿨습니다'
                ),
              size: 'sm',
              variant: 'outline'
            },
            '오늘 지원했어요'
          )
        : null
    )
  )
}

function AppPrep({ app, state }) {
  const p = app.prep
  const make = () => void startRun('prep-application', state, { target: app.id })

  return h(
    Section,
    { title: '지원 준비' },
    p
      ? h(
          'div',
          { style: col({ gap: 10 }) },
          [
            ['강조할 경험', p.strengths],
            ['부족한 점과 답할 방법', p.weaknesses],
            ['면접에서 물을 것', p.questions]
          ].map(([label, items]) =>
            h(
              'div',
              { key: label, style: col({ gap: 4 }) },
              h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 12, fontWeight: 600 } }, label),
              items && items.length
                ? h(
                    'ul',
                    { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6, margin: 0, paddingLeft: 18 } },
                    items.map((item, i) => h('li', { key: i }, item))
                  )
                : h('span', { style: { ...muted, fontSize: 12 } }, '없음')
            )
          ),
          h(
            'div',
            { style: row({ gap: 6 }) },
            h('span', { style: { ...muted, fontSize: 11 } }, `${monthDayTime(p.at)}에 만듦`),
            h(Button, { onClick: make, size: 'xs', variant: 'ghost' }, '다시 만들기')
          )
        )
      : h(
          'div',
          { style: col({ gap: 6 }) },
          h(
            Button,
            { onClick: make, size: 'sm', variant: 'outline' },
            h(Codicon, { name: 'sparkle', size: '0.75rem' }),
            '지원 준비 만들기'
          ),
          h(
            'span',
            { style: { ...muted, fontSize: 11 } },
            '공고 요건과 내 이력을 맞춰 강조할 경험, 부족한 점, 면접에서 물을 것을 정리합니다.'
          )
        )
  )
}

function AppRetro({ app, state }) {
  const r = app.retro

  return h(
    Section,
    { title: '회고' },
    r
      ? h(
          'div',
          { style: col({ gap: 10 }) },
          [
            ['잘된 것', r.worked],
            ['고칠 것', r.improve],
            ['다음에 적용할 것', r.lessons]
          ]
            .filter(([, items]) => items && items.length)
            .map(([label, items]) =>
              h(
                'div',
                { key: label, style: col({ gap: 4 }) },
                h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 12, fontWeight: 600 } }, label),
                h(
                  'ul',
                  { style: { color: 'var(--ui-text-secondary)', fontSize: 12, lineHeight: 1.6, margin: 0, paddingLeft: 18 } },
                  items.map((item, i) => h('li', { key: i }, item))
                )
              )
            )
        )
      : h(
          'div',
          { style: col({ gap: 6 }) },
          h('span', { style: { ...muted, fontSize: 12 } }, '아직 회고가 없습니다.'),
          h(
            Button,
            {
              onClick: () =>
                void startRun('update-application', state, {
                  note: '결과가 나왔다. 회고 초안을 써 줘.',
                  target: app.id
                }),
              size: 'sm',
              variant: 'outline'
            },
            h(Codicon, { name: 'sparkle', size: '0.75rem' }),
            '회고 초안 맡기기'
          )
        )
  )
}

function AppEditDialog({ app, stage, onClose }) {
  const [form, setForm] = useState({
    stage,
    stageNote: app.stageNote || '',
    appliedAt: app.appliedAt || '',
    channel: app.channel || '',
    contact: app.contact || '',
    expectedSalary: app.expectedSalary || '',
    nextWhat: app.next?.what || '',
    nextDue: app.next?.due || '',
    outcome: app.result?.outcome || 'rejected',
    resultAt: app.result?.at || todayIso(),
    reason: app.result?.reason || '',
    offer: app.result?.offer || '',
    worked: (app.retro?.worked || []).join('\n'),
    improve: (app.retro?.improve || []).join('\n'),
    lessons: (app.retro?.lessons || []).join('\n')
  })
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))
  const lines = s => s.split('\n').map(x => x.trim()).filter(Boolean)
  const submit = async () => {
    const closed = form.stage === 'closed'
    const reached = app.result?.stageReached || (app.stage === 'closed' ? 'applied' : app.stage)
    const retro = { worked: lines(form.worked), improve: lines(form.improve), lessons: lines(form.lessons) }
    const ok = await patchApplication(app.id, {
      stage: form.stage,
      stageNote: form.stageNote,
      appliedAt: form.appliedAt || (form.stage !== 'preparing' ? todayIso() : null),
      channel: form.channel || null,
      contact: form.contact || null,
      expectedSalary: form.expectedSalary || null,
      next: form.nextWhat ? { what: form.nextWhat, due: form.nextDue || null } : null,
      result: closed ? { outcome: form.outcome, at: form.resultAt, stageReached: reached, reason: form.reason, offer: form.offer || null } : null,
      retro: retro.worked.length + retro.improve.length + retro.lessons.length > 0 ? retro : null
    }, '저장했습니다')
    if (ok) onClose()
  }
  const field = (label, control) => h('label', { key: label, style: col({ gap: 4, fontSize: 12 }) }, h('span', { style: { color: 'var(--ui-text-secondary)' } }, label), control)
  const text = (k, label, props = {}) => field(label, h(Input, { value: form[k], onChange: e => set(k, e.target.value), ...props }))
  const area = (k, label, placeholder) => field(label, h(Textarea, { value: form[k], onChange: e => set(k, e.target.value), rows: 3, placeholder }))

  return h(
    Dialog,
    { open: true, onOpenChange: o => { if (!o) onClose() } },
    h(
      DialogContent,
      { style: { maxWidth: 520 } },
      h(DialogHeader, null, h(DialogTitle, null, '지원 기록 직접 고치기')),
      h(
        'div',
        { style: col({ gap: 10, maxHeight: '60vh', overflowY: 'auto', padding: '4px 0' }) },
        field(
          '단계',
          h(
            Select,
            { onValueChange: v => set('stage', v), value: form.stage },
            h(SelectTrigger, { 'aria-label': '단계' }, h(SelectValue, null)),
            h(SelectContent, null, STAGES.map(s => h(SelectItem, { key: s, value: s }, STAGE_LABEL[s])))
          )
        ),
        text('stageNote', '단계 메모', { placeholder: '예: 2차 면접' }),
        form.stage === 'closed'
          ? [
              field(
                '결과',
                h(
                  Select,
                  { onValueChange: v => set('outcome', v), value: form.outcome },
                  h(SelectTrigger, { 'aria-label': '결과' }, h(SelectValue, null)),
                  h(SelectContent, null, OUTCOMES.map(o => h(SelectItem, { key: o, value: o }, OUTCOME_LABEL[o])))
                )
              ),
              text('resultAt', '결과 날짜', { type: 'date' }),
              area('reason', '이유나 안내받은 내용', ''),
              form.outcome.startsWith('offer') ? area('offer', '오퍼 조건', '연봉, 입사일, 수습 등') : null
            ]
          : null,
        text('nextWhat', '다음 할 일', { placeholder: '예: 과제 제출' }),
        text('nextDue', '기한', { type: 'date' }),
        text('appliedAt', '지원일', { type: 'date' }),
        text('channel', '지원 경로', { placeholder: '예: 원티드 지원하기' }),
        text('contact', '담당자'),
        text('expectedSalary', '적은 희망 연봉'),
        form.stage === 'closed'
          ? [
              area('worked', '잘된 것', '한 줄에 하나씩'),
              area('improve', '고칠 것', '한 줄에 하나씩'),
              area('lessons', '다음에 적용할 것', '한 줄에 하나씩')
            ]
          : null
      ),
      h(
        DialogFooter,
        null,
        h(Button, { onClick: onClose, size: 'sm', variant: 'outline' }, '취소'),
        h(Button, { onClick: () => void submit(), size: 'sm', variant: 'default' }, '저장')
      )
    )
  )
}

function AppDetail({ app, state }) {
  const job = app.jobId ? state.jobs?.[app.jobId] : null
  const due = app.next?.due
  const [editing, setEditing] = useState(null) // 직접 고치기 창에 넘길 단계(null이면 닫힘)
  const status = app.result
    ? { text: OUTCOME_LABEL[app.result.outcome] || app.result.outcome, variant: OUTCOME_VARIANT[app.result.outcome] || 'muted' }
    : { text: app.stageNote || STAGE_LABEL[app.stage], variant: 'outline' }
  const idx = STAGES.indexOf(app.stage)
  const close = () => {
    $openApp.set(null)
    $peek.set(null)
  }

  // 단계를 눌러 바로 바꾼다. 끝남은 결과를 적어야 해서 고치기 창을 연다(칸반의 moveStage와 다르다: 기록을 남기고 result는 건드리지 않는다)
  const setStage = stage => {
    if (stage === app.stage) return
    if (stage === 'closed') {
      setEditing('closed')
      return
    }
    void patchApplication(
      app.id,
      {
        stage,
        appliedAt: app.appliedAt || (stage !== 'preparing' ? todayIso() : null),
        events: [...app.events, { at: nowIso(), title: `${STAGE_LABEL[stage]} 단계로 바꿨다`, note: '', tone: 'neutral' }]
      },
      `${STAGE_LABEL[stage]}(으)로 바꿨습니다`
    )
  }

  return h(
    ScrollArea,
    { style: { flex: '1 1 0', minHeight: 0, minWidth: 0 } },
    h(
      'div',
      { style: col({ gap: 16, padding: 16 }) },
      h(
        'div',
        { style: row({ alignItems: 'flex-start' }) },
        h(
          'div',
          { style: col({ gap: 4, flex: 1, minWidth: 0 }) },
          h('div', { style: { color: 'var(--ui-text-secondary)', fontSize: 12 } }, companyName(state, app.companyId)),
          h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 16, fontWeight: 600 } }, app.title),
          h(
            'div',
            { style: row({ flexWrap: 'wrap', gap: 6 }) },
            h(Badge, { variant: status.variant }, status.text),
            app.channel ? h(Badge, { variant: 'outline' }, app.channel) : null,
            h('span', { style: { ...muted, fontSize: 11 } }, app.appliedAt ? `${monthDay(app.appliedAt)} 지원` : '아직 지원 전')
          )
        ),
        h(
          Button,
          { 'aria-label': '닫기', onClick: close, size: 'xs', variant: 'ghost' },
          h(Codicon, { name: 'close', size: '0.875rem' })
        )
      ),
      h(
        'div',
        { style: row({ flexWrap: 'wrap', gap: 6 }) },
        job ? h(Button, { onClick: () => $peek.set({ kind: 'job', id: job.id }), size: 'sm', variant: 'outline' }, '공고 보기') : null,
        h(Button, { onClick: () => $peek.set({ kind: 'company', id: app.companyId }), size: 'sm', variant: 'outline' }, '회사 정보'),
        h(
          Button,
          { onClick: () => setEditing(app.stage), size: 'sm', variant: 'outline' },
          h(Codicon, { name: 'edit', size: '0.75rem' }),
          '직접 고치기'
        )
      ),
      h(
        'div',
        { 'aria-label': '단계', style: row({ flexWrap: 'wrap', gap: 4 }) },
        STAGES.map((stage, i) =>
          h(
            Button,
            {
              key: stage,
              onClick: () => setStage(stage),
              size: 'xs',
              variant: stage === app.stage ? 'secondary' : 'ghost',
              'aria-current': stage === app.stage ? 'step' : undefined,
              style: i < idx ? muted : undefined
            },
            STAGE_LABEL[stage]
          )
        )
      ),
      h(AppTell, { app, state }),
      h(AppPrep, { app, state }),
      app.next
        ? h(
            Section,
            { title: '다음 일정' },
            h(
              'div',
              { style: row({ fontSize: 12, gap: 6 }) },
              h(
                Badge,
                { variant: due && daysUntil(due) <= 3 ? 'warn' : 'outline' },
                due ? `${monthDay(due)}${daysUntil(due) >= 0 ? ` D-${daysUntil(due)}` : ''}` : '날짜 미정'
              ),
              h('span', { style: { color: 'var(--ui-text-primary)' } }, app.next.what)
            )
          )
        : null,
      app.stage === 'closed' ? h(AppRetro, { app, state }) : null,
      h(
        Section,
        { title: '기록', count: app.events.length },
        h(AppQuickEvent, { app }),
        app.events.length
          ? h(
              'div',
              { style: col({ gap: 10 }) },
              [...app.events]
                .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
                .map((e, i) =>
                  h(
                    'div',
                    { key: i, style: col({ gap: 2, borderLeft: '2px solid var(--ui-stroke-secondary)', paddingLeft: 8 }) },
                    h('span', { style: { ...muted, fontSize: 11 } }, monthDayTime(e.at)),
                    h('span', { style: { color: 'var(--ui-text-primary)', fontSize: 12 } }, e.title),
                    e.note ? h('span', { style: { color: 'var(--ui-text-secondary)', fontSize: 12, whiteSpace: 'pre-wrap' } }, e.note) : null
                  )
                )
            )
          : h('div', { style: { ...muted, fontSize: 12 } }, '아직 기록이 없습니다.')
      ),
      editing ? h(AppEditDialog, { app, key: `edit-${editing}`, onClose: () => setEditing(null), stage: editing }) : null
    )
  )
}

/** 지원 상세 pane을 연다. 다른 지원으로 바꾸면 겹쳐 연 공고·회사 pane은 닫는다 */
function openApp(id) {
  if ($openApp.get() !== id) {
    $peek.set(null)
  }

  $openApp.set(id)
}

function ApplicationCard({ app, state, selected }) {
  const job = app.jobId ? state.jobs?.[app.jobId] : null
  const due = app.next?.due

  return h(
    'div',
    {
      'aria-pressed': selected,
      onClick: () => openApp(app.id),
      onKeyDown: e => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          openApp(app.id)
        }
      },
      role: 'button',
      style: col({
        background: selected ? 'var(--ui-bg-quaternary)' : 'var(--ui-bg-card)',
        border: `1px solid ${selected ? 'var(--ui-text-tertiary)' : 'var(--ui-stroke-secondary)'}`,
        borderRadius: 8,
        cursor: 'pointer',
        gap: 6,
        padding: 10
      }),
      tabIndex: 0
    },
    h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 13, fontWeight: 600 } }, companyName(state, app.companyId)),
    h('div', { style: { color: 'var(--ui-text-secondary)', fontSize: 12 } }, app.title),
    app.stageNote ? h('div', { style: { ...muted, fontSize: 11 } }, app.stageNote) : null,
    app.next
      ? h(
          'div',
          { style: row({ fontSize: 11, gap: 6 }) },
          h(Badge, { variant: due && daysUntil(due) <= 3 ? 'warn' : 'outline' }, due ? `${monthDay(due)}${daysUntil(due) >= 0 ? ` D-${daysUntil(due)}` : ''}` : '일정'),
          h('span', { style: { ...muted, ...ellipsis } }, app.next.what)
        )
      : null,
    h(
      'div',
      {
        onKeyDown: e => e.stopPropagation(),
        onClick: e => e.stopPropagation(),
        style: row()
      },
      h(
        Select,
        { onValueChange: value => void moveStage(app, value), value: app.stage },
        h(SelectTrigger, { 'aria-label': '단계 옮기기' }, h(SelectValue, null)),
        h(SelectContent, null, STAGES.map(stage => h(SelectItem, { key: stage, value: stage }, STAGE_LABEL[stage])))
      ),
      job
        ? h(Button, { onClick: () => { openApp(app.id); $peek.set({ kind: 'job', id: job.id }) }, size: 'xs', variant: 'ghost' }, '공고 보기')
        : null
    )
  )
}

/** 지원 상세 오른쪽에 겹쳐 여는 공고·회사 pane */
function PeekPane({ peek, state }) {
  const job = peek.kind === 'job' ? state.jobs?.[peek.id] : null
  const company = peek.kind === 'company' ? state.companies?.[peek.id] : null

  return h(
    'div',
    { style: { borderLeft: '1px solid var(--ui-stroke-secondary)', display: 'flex', flex: '0 0 min(420px, 40%)', flexDirection: 'column', minHeight: 0 } },
    h(
      'div',
      { style: row({ borderBottom: '1px solid var(--ui-stroke-secondary)', padding: '6px 8px 6px 16px' }) },
      h('span', { style: { ...muted, flex: 1, fontSize: 11, fontWeight: 600 } }, peek.kind === 'job' ? '공고' : '회사'),
      h(Button, { 'aria-label': '닫기', onClick: () => $peek.set(null), size: 'xs', variant: 'ghost' }, h(Codicon, { name: 'close', size: '0.875rem' }))
    ),
    job
      ? h(JobDetail, { job, key: job.id, state })
      : company
        ? h(CompanyDetail, { company, key: company.id, state })
        : h(Notice, { description: '지워졌거나 합쳐진 항목일 수 있습니다.', title: '찾지 못했습니다' })
  )
}

function ApplicationsTab({ state }) {
  const openId = useValue($openApp)
  const peek = useValue($peek)
  const apps = Object.values(state.applications || {})

  if (!apps.length) {
    return h(Notice, { description: '공고에서 「지원 기록 만들기」를 누르면 여기에 단계별로 모입니다.', title: '지원 기록이 없습니다' })
  }

  const openAppRec = openId ? state.applications?.[openId] : null
  const board = h(
    'div',
    { style: { display: 'flex', flex: '1 1 0', gap: 12, minHeight: 0, minWidth: 0, overflowX: 'auto', padding: 16 } },
    STAGES.map(stage => {
      const items = apps
        .filter(a => a.stage === stage)
        .sort((a, b) => (a.next?.due || '9999').localeCompare(b.next?.due || '9999') || a.id.localeCompare(b.id))

      return h(
        'div',
        { key: stage, style: { display: 'flex', flex: '0 0 230px', flexDirection: 'column', gap: 8, minHeight: 0 } },
        h(
          'div',
          { style: row({ fontSize: 12, gap: 6 }) },
          h('span', { style: { color: 'var(--ui-text-primary)', fontWeight: 600 } }, STAGE_LABEL[stage]),
          h('span', { style: muted }, String(items.length))
        ),
        h(
          ScrollArea,
          { style: { flex: '1 1 0', minHeight: 0 } },
          h(
            'div',
            { style: col() },
            items.length ? items.map(app => h(ApplicationCard, { app, key: app.id, selected: app.id === openId, state })) : h('div', { style: { ...muted, fontSize: 11 } }, '없음')
          )
        )
      )
    })
  )

  return h(
    'div',
    { style: { display: 'flex', flex: '1 1 0', minHeight: 0 } },
    board,
    openAppRec
      ? h(
          'div',
          { style: { borderLeft: '1px solid var(--ui-stroke-secondary)', display: 'flex', flex: '0 0 min(440px, 45%)', flexDirection: 'column', minHeight: 0 } },
          h(AppDetail, { app: openAppRec, key: openAppRec.id, state })
        )
      : null,
    openAppRec && peek ? h(PeekPane, { peek, state }) : null
  )
}

// ---------------------------------------------------------------- 페이지

const TAB_OPTIONS = [
  { id: 'today', label: '오늘' },
  { id: 'jobs', label: '공고' },
  { id: 'apps', label: '지원' }
]

function JobvaultPage() {
  const profile = useValue(host.state.profile)
  const tab = useValue($tab)
  const query = useVault()
  const kind = classify(query.error)
  const state = kind ? null : query.data

  let body

  if (query.isPending) {
    body = h('div', { style: col({ padding: 16 }) }, h(Skeleton, { style: { height: 20, width: '40%' } }), h(Skeleton, { style: { height: 20, width: '70%' } }), h(Skeleton, { style: { height: 20, width: '55%' } }))
  } else if (kind === 'agent') {
    body = h(Notice, {
      description: `창의 활성 에이전트(${profile || '알 수 없음'})에 jobvault 플러그인이 켜져 있지 않습니다. jobvault 레포의 hermes/README.md 설치 절차대로 이 에이전트에도 켜 주세요. 도구와 현황 알림은 체이스에만 붙습니다.`,
      title: '이 에이전트에는 jobvault가 켜져 있지 않습니다'
    })
  } else if (kind === 'down') {
    body = h(Notice, {
      action: h(Button, { onClick: () => void query.refetch(), size: 'sm', variant: 'outline' }, '다시 확인'),
      description: '터미널에서 `jobvault`를 실행하면 켜집니다.',
      title: 'jobvault 서버가 꺼져 있습니다'
    })
  } else if (kind === 'error') {
    body = h(Notice, {
      action: h(Button, { onClick: () => void query.refetch(), size: 'sm', variant: 'outline' }, '다시 시도'),
      description: restError(query.error).detail,
      title: 'jobvault 데이터를 읽지 못했습니다'
    })
  } else if (state) {
    body = [
      h('div', { key: 'tabs', style: { padding: '8px 16px 0' } }, h(SegmentedControl, { onChange: id => $tab.set(id), options: TAB_OPTIONS, value: tab })),
      tab === 'jobs'
        ? h(JobsTab, { key: 'jobs', state })
        : tab === 'apps'
          ? h(ApplicationsTab, { key: 'apps', state })
          : h(ScrollArea, { key: 'today', style: { flex: '1 1 0', minHeight: 0 } }, h(TodayTab, { state }))
    ]
  }

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
    h(PageHeader, { fetching: query.isFetching, onRefresh: () => void query.refetch(), state }),
    body
  )
}

// ---------------------------------------------------------------- 트랜스크립트 카드

function JobCard({ id, sessionId, streaming }) {
  const query = useVault({ poll: false })
  const [busy, setBusy] = useState(false)

  if (streaming || !JOB_ID_RE.test(String(id || ''))) {
    return null
  }

  const kind = classify(query.error)

  if (kind === 'down' || kind === 'agent') {
    return h('div', { style: { ...muted, fontSize: 12 } }, `jobvault 공고 ${id} — ${kind === 'down' ? '서버가 꺼져 있어 카드를 그리지 못했습니다' : '체이스 에이전트에서 볼 수 있습니다'}`)
  }

  const state = query.data
  const job = state && state.jobs?.[id]

  if (!job || job.mergedInto) {
    return null
  }

  const company = companyName(state, job.companyId)

  const triageButton = (value, label) =>
    h(
      Button,
      {
        disabled: busy,
        key: value,
        onClick: async () => {
          setBusy(true)
          await setTriage(job.id, value)
          setBusy(false)
        },
        size: 'xs',
        variant: job.triage === value ? 'secondary' : 'outline'
      },
      label
    )

  const requestPrep = () => {
    const sent = host.composer.submit(sessionId ?? null, `${company} ${job.title} 지원 준비해 줘 (jobvault job ${job.id})`)

    if (!sent) {
      host.notify({ kind: 'warning', message: '이 대화의 입력창을 찾지 못했습니다. 대화를 열어 두고 다시 눌러 주세요' })
    }
  }

  return h(
    'div',
    {
      style: col({
        background: 'var(--ui-bg-card)',
        border: '1px solid var(--ui-stroke-secondary)',
        borderRadius: 8,
        gap: 8,
        margin: '6px 0',
        maxWidth: 560,
        padding: '10px 12px'
      })
    },
    h(
      'div',
      { style: row({ gap: 10 }) },
      h(Avatar, { name: company }),
      h(
        'span',
        { style: { flex: '1 1 0', minWidth: 0 } },
        h('div', { style: { ...ellipsis, color: 'var(--ui-text-primary)', fontSize: 13, fontWeight: 600 } }, job.title),
        h('div', { style: { ...ellipsis, ...muted, fontSize: 11, marginTop: 2 } }, `${company} · ${deadlineText(job)}`)
      ),
      h(ScoreBadge, { job }),
      h(TriageBadge, { triage: job.triage })
    ),
    h(
      'div',
      { style: row({ flexWrap: 'wrap', gap: 6 }) },
      triageButton('interested', '관심'),
      triageButton('later', '나중에'),
      triageButton('skipped', '건너뛰기'),
      h('span', { style: { flex: 1 } }),
      h(Button, { onClick: () => openJobInPage(job.id), size: 'xs', variant: 'ghost' }, '자세히'),
      h(Button, { onClick: requestPrep, size: 'xs', variant: 'secondary' }, '지원 준비 요청')
    )
  )
}

// ---------------------------------------------------------------- 설정 페이지

function SettingsPage() {
  const [value, setValue] = useState(webUrl())

  return h(
    'div',
    { style: col({ gap: 10, maxWidth: 480, padding: 16 }) },
    h('div', { style: { color: 'var(--ui-text-primary)', fontSize: 13, fontWeight: 600 } }, 'jobvault 웹 주소'),
    h('div', { style: { ...muted, fontSize: 12 } }, '「jobvault 웹 열기」가 여는 주소입니다. 데이터는 이 주소가 아니라 게이트웨이의 JOBVAULT_URL로 읽습니다.'),
    h(Input, {
      onChange: event => {
        setValue(event.target.value)
        CTX.storage.set('webUrl', event.target.value.trim() || DEFAULT_WEB_URL)
      },
      placeholder: DEFAULT_WEB_URL,
      value
    })
  )
}

// ---------------------------------------------------------------- 플러그인

export default {
  id: PLUGIN_ID,
  name: 'jobvault',
  register(ctx) {
    CTX = ctx

    ctx.registerMany([
      { area: ROUTES_AREA, data: { path: ROUTE }, id: 'page', render: () => h(JobvaultPage, {}) },
      { area: SIDEBAR_NAV_AREA, data: { codicon: 'briefcase', label: 'jobvault', path: ROUTE }, id: 'nav', order: 60 },
      {
        area: TRANSCRIPT_DIRECTIVE_AREA,
        data: {
          name: 'jobvault-job',
          render: ({ attrs, sessionId, streaming }) => h(JobCard, { id: attrs && attrs.id, sessionId, streaming })
        },
        id: 'job-card'
      },
      {
        area: PALETTE_AREA,
        data: { id: 'jobvault.open', keywords: ['jobvault', '공고', '지원', '취업'], label: 'jobvault 열기', run: () => host.navigate(ROUTE) },
        id: 'open'
      },
      {
        area: PALETTE_AREA,
        data: {
          id: 'jobvault.find-jobs',
          keywords: ['jobvault', '새 공고', '공고 찾기'],
          label: 'jobvault: 새 공고 찾기',
          run: () => {
            host.navigate(ROUTE)
            void startRun('find-jobs')
          }
        },
        id: 'find-jobs'
      }
    ])

    ctx.registerSettingsPage({ icon: 'briefcase', id: 'settings', render: () => h(SettingsPage, {}), title: 'jobvault' })
    ctx.onDispose(() => {
      CTX = null
    })
  }
}
