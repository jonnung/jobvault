// 사이트 전체를 덮는 오른쪽 서랍. 공고 상세와 회사 상세가 쓴다.
// 목록에서 연 서랍은 주소(#/jobs/J-0001)가 연다. 서랍 안에서 다른 공고나 회사를 누르면 페이지를 옮기지 않고 그 위에 서랍을 하나 더 쌓는다(Peek).
// Esc와 바깥 누르기는 맨 위 서랍만 닫는다
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

const openStack: number[] = []
let seq = 0

export function Drawer({ onClose, labelledBy, focusKey, level, children }: { onClose: () => void; labelledBy: string; focusKey: string; level?: number; children: ReactNode }) {
  const box = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const me = ++seq
    openStack.push(me)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && openStack.at(-1) === me) { e.stopPropagation(); closeRef.current() } }
    const prev = document.documentElement.style.overflow
    document.documentElement.style.overflow = 'hidden'
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      openStack.splice(openStack.indexOf(me), 1)
      if (openStack.length === 0) document.documentElement.style.overflow = prev
    }
  }, [])
  // 본문에 포커스를 두어 위아래 화살표와 스페이스로 바로 읽어 내려가게 한다
  useEffect(() => {
    const body = box.current?.querySelector<HTMLElement>('.ui-drawer__body')
    if (body) body.tabIndex = -1
    ;(body ?? box.current)?.focus({ preventScroll: true })
    body?.scrollTo(0, 0)
  }, [focusKey])
  return (
    <div className="ui-overlay ui-overlay--drawer" data-level={level && level > 1 ? '2' : undefined} onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <section className="ui-drawer app-drawer" role="dialog" aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1} ref={box}>
        {children}
      </section>
    </div>
  )
}

// 서랍 본문의 한 구역: 작은 제목과 내용
export function DSection({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="app-dsec">
      <div className="app-dsec__head"><h4 className="app-dsec__title">{title}</h4>{aside}</div>
      {children}
    </section>
  )
}

// 서랍 위에 쌓는 서랍
export type PeekItem = { kind: 'job' | 'company'; id: string }
type PeekApi = { stack: PeekItem[]; open: (p: PeekItem) => void; close: () => void; clear: () => void }
const PeekCtx = createContext<PeekApi>({ stack: [], open: () => {}, close: () => {}, clear: () => {} })
export const usePeek = () => useContext(PeekCtx)

export function PeekProvider({ children, render }: { children: ReactNode; render: (p: PeekItem, level: number, close: () => void) => ReactNode }) {
  const [stack, setStack] = useState<PeekItem[]>([])
  // 주소가 바뀌면(다른 화면으로 가면) 쌓인 서랍을 걷는다
  useEffect(() => {
    const onHash = () => setStack([])
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const api: PeekApi = {
    stack,
    open: (p) => setStack((s) => [...s, p]),
    close: () => setStack((s) => s.slice(0, -1)),
    clear: () => setStack([]),
  }
  return (
    <PeekCtx.Provider value={api}>
      {children}
      {stack.map((p, i) => <PeekLayer key={`${i}:${p.kind}:${p.id}`}>{render(p, i + 2, api.close)}</PeekLayer>)}
    </PeekCtx.Provider>
  )
}

function PeekLayer({ children }: { children: ReactNode }) {
  return <>{children}</>
}

// 서랍 안의 링크: 누르면 위에 서랍을 쌓는다. 새 탭으로 열기(⌘, Ctrl 누르고 누르기)는 그대로 주소로 간다
export function PeekLink({ item, href, className, children }: { item: PeekItem; href: string; className?: string; children: ReactNode }) {
  const peek = usePeek()
  return (
    <a className={className} href={href} onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return
      e.preventDefault()
      peek.open(item)
    }}>{children}</a>
  )
}

// 판단 띠: 이 공고(회사)에 대해 먼저 알아야 할 숫자 넷. 서랍에서 가장 크게 보이는 줄이다
export type StripCell = { k: string; v: ReactNode; unit?: string; sub?: ReactNode; tone?: 'good' | 'warn' | 'bad' | 'none' }
export function DecisionStrip({ cells, label }: { cells: StripCell[]; label: string }) {
  return (
    <dl className="app-strip" aria-label={label}>
      {cells.map((c) => (
        <div className="app-strip__cell" key={c.k} data-tone={c.tone ?? undefined}>
          <dt>{c.k}</dt>
          <dd className="app-strip__v">{c.v}{c.unit ? <small>{c.unit}</small> : null}</dd>
          {c.sub ? <dd className="app-strip__sub">{c.sub}</dd> : null}
        </div>
      ))}
    </dl>
  )
}
