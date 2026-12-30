import '@fontsource/ibm-plex-sans-kr/400.css'
import '@fontsource/ibm-plex-sans-kr/500.css'
import '@fontsource/ibm-plex-sans-kr/600.css'
import '@fontsource/ibm-plex-sans-kr/700.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/ibm-plex-mono/600.css'
import '@fontsource/space-grotesk/500.css'
import '@fontsource/space-grotesk/600.css'
import './styles/ui.css'
import './styles/app.css'

import { StrictMode, useEffect, useState } from 'react'
import { reloadOnceForNewBuild } from './lib/reload.ts'
import { createRoot } from 'react-dom/client'
import { WarningCircle, Hammer } from '@phosphor-icons/react'
import { useVault, isFresh } from './lib/store.ts'
import { useRoute } from './lib/router.ts'
import { Shell } from './components/Shell.tsx'
import { Empty } from './components/ui.tsx'
import { Today } from './pages/Today.tsx'
import { Jobs } from './pages/Jobs.tsx'
import { JobDrawer } from './pages/jobs/JobDrawer.tsx'
import { Applications } from './pages/Applications.tsx'
import { Companies } from './pages/Companies.tsx'
import { CompanyDrawer } from './pages/companies/CompanyDrawer.tsx'
import { PeekProvider } from './components/Drawer.tsx'
import { ApplicationDetail } from './pages/ApplicationDetail.tsx'
import { Profile } from './pages/Profile.tsx'
import { Resumes } from './pages/Resumes.tsx'
import { Sources } from './pages/Sources.tsx'
import { Onboarding } from './pages/Onboarding.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { RunProvider, RunDock } from './components/Run.tsx'

window.addEventListener('vite:preloadError', (e) => {
  e.preventDefault()
  reloadOnceForNewBuild()
})

const TITLES: Record<string, string> = {
  today: '오늘', jobs: '공고', applications: '지원', companies: '회사', sources: '조사 설정', profile: '찾는 조건', resumes: '이력서',
}

function App() {
  const store = useVault()
  const route = useRoute()
  const [inSetup, setInSetup] = useState(false)
  // 테마: 설정이 있으면 따르고, 없으면 시스템 설정
  const theme = store.state?.singles.settings?.theme ?? 'system'
  useEffect(() => {
    if (theme === 'system') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', theme)
  }, [theme])

  // 지도 화면은 회사 상세의 출퇴근으로 옮겼다. 예전 주소는 회사로
  const page = route.page === 'map' ? 'companies' : TITLES[route.page] ? route.page : 'today'
  const fresh = (key: string) => isFresh(store, key)

  let body: React.ReactNode
  if (store.error) body = <Empty icon={WarningCircle} title="데이터를 불러오지 못했습니다" text={store.error} />
  else if (!store.state) body = <div className="ui-skeleton" style={{ height: 240 }} aria-busy="true" />
  else if (page === 'today') body = <Today state={store.state} changes={store.changes} />
  else if (page === 'jobs') body = <Jobs state={store.state} selectedId={route.id} fresh={fresh} />
  else if (page === 'applications' && route.id) body = <ApplicationDetail state={store.state} id={route.id} />
  else if (page === 'applications') body = <Applications state={store.state} fresh={fresh} />
  else if (page === 'companies') body = <Companies state={store.state} selectedId={route.id} />
  else if (page === 'profile') body = <Profile state={store.state} />
  else if (page === 'resumes') body = <Resumes state={store.state} selectedId={route.id} />
  else if (page === 'sources') body = <Sources state={store.state} />
  else body = <Empty icon={Hammer} title={`${TITLES[page]} 화면은 다음 단계에서 열립니다`} />

  // 처음이면(나와 찾는 조건이 없으면) 처음 설정부터. 한번 시작하면 「시작하기」를 누를 때까지 유지한다
  const needsSetup = Boolean(store.state && (!store.state.singles.me || !store.state.singles.preferences))
  if (needsSetup && !inSetup) setInSetup(true)
  // 프로필을 작성하기 전에도 링크를 저장하고 상세를 열 수 있다.
  if (store.state && page !== 'jobs' && (inSetup || route.page === 'setup')) {
    return <Onboarding state={store.state} onDone={() => { setInSetup(false); window.location.hash = '#/today' }} />
  }

  return (
    <RunProvider state={store.state}>
      <PeekProvider render={(p, level, close) => {
        const st = store.state
        if (!st) return null
        if (p.kind === 'job') { const job = st.jobs[p.id]; return job ? <JobDrawer job={job} state={st} onClose={close} level={level} /> : null }
        const c = st.companies[p.id]
        return c ? <CompanyDrawer c={c} state={st} onClose={close} level={level} /> : null
      }}>
      <Shell page={page} title={TITLES[page]} state={store.state} live={store.live} dock={store.state ? <RunDock state={store.state} /> : null}>
        <ErrorBoundary key={page}>{body}</ErrorBoundary>
      </Shell>
      </PeekProvider>
    </RunProvider>
  )
}


createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
