// 화면 곳곳에서 쓰는 작은 조각. 생김새는 ui.css 의 ui- 클래스가 맡는다
import type { ReactNode } from 'react'
import type { Icon } from '@phosphor-icons/react'
import type { Tone } from '../lib/labels.ts'
import { fitLevel } from '../lib/labels.ts'

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`ui-badge${tone === 'neutral' ? '' : ` ui-badge--${tone}`}`}>
      <span className="ui-badge__dot" />
      {children}
    </span>
  )
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="ui-tag">{children}</span>
}

export function Fit({ score, stale }: { score: number | null | undefined; stale?: boolean }) {
  if (score === null || score === undefined) return <span className="app-muted">—</span>
  return (
    <span className={`app-fit app-fit--${fitLevel(score)}`} aria-label={`적합도 ${score}${stale ? ' (낡음)' : ''}`}>
      <span className="app-fit__bar"><span style={{ width: `${score}%` }} /></span>
      {score}
      {stale ? <span className="app-fit__stale" title="이력이 바뀌기 전에 매긴 점수입니다">낡음</span> : null}
    </span>
  )
}

export function Section({ title, desc, actions, children, divided }: { title: string; desc?: string; actions?: ReactNode; children: ReactNode; divided?: boolean }) {
  const id = `s-${title.replace(/\s+/g, '-')}`
  return (
    <section className={`ui-section${divided ? ' ui-section--divided' : ''}`} aria-labelledby={id}>
      <div className="ui-section__header">
        <div className="ui-section__heading">
          <div className="ui-section__titleline"><h3 className="ui-section__title" id={id}>{title}</h3></div>
          {desc ? <p className="ui-section__desc">{desc}</p> : null}
        </div>
        {actions ? <div className="ui-section__actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  )
}

export function Empty({ icon: I, title, text, children, compact }: { icon: Icon; title: string; text?: string; children?: ReactNode; compact?: boolean }) {
  return (
    <section className={`ui-empty${compact ? ' ui-empty--compact' : ''}`}>
      <div className="ui-empty__mark"><I size={24} aria-hidden /></div>
      <h3 className="ui-empty__title">{title}</h3>
      {text ? <p className="ui-empty__text">{text}</p> : null}
      {children ? <div className="ui-empty__actions">{children}</div> : null}
    </section>
  )
}

export function Meta({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="ui-metadata ui-metadata--horizontal">
      {items.map(([k, v]) => (
        <div className="ui-metadata__item" key={k}>
          <dt>{k}</dt>
          <dd>{v === null || v === undefined || v === '' ? <span className="ui-metadata__empty" aria-label="없음">—</span> : v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function Chips({ items }: { items: string[] }) {
  if (items.length === 0) return <span className="app-muted">—</span>
  return <span className="app-chips">{items.map((x) => <Tag key={x}>{x}</Tag>)}</span>
}
