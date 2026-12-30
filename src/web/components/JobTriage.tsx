// 공고 분류에 딸린 부품: 목록 줄의 분류 버튼, 제외 이유 고르기, 쌓인 이유로 하는 제안, 오래 둔 공고 안내
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { BookmarkSimple, Clock, Prohibit, Lightbulb, HourglassMedium } from '@phosphor-icons/react'
import type { Job } from '../lib/types.ts'
import { joinReasons, SKIP_REASONS, STALE_DAYS, triagePatch, type Triage } from '../lib/triage.ts'
import { triageLabel } from '../lib/labels.ts'
import { api } from '../lib/api.ts'
import { useSave } from './forms.tsx'

export const TRIAGE_OPTS = [
  ['interested', '관심', BookmarkSimple, 'i'],
  ['later', '보류', Clock, 'l'],
  ['skipped', '제외', Prohibit, 'x'],
] as const

export type PickFn = (job: Job, v: Triage, rect: DOMRect | null) => void

export type TriageApi = {
  pick: PickFn
  save: ReturnType<typeof useSave>
  // 제외를 골랐을 때 이유를 묻는 창. 묻는 중이 아니면 null
  askNode: ReactNode
  asking: boolean
}

// 분류를 저장한다. 제외면 먼저 이유를 묻고, 고른 뒤에 이유와 함께 한 번에 저장한다. 묻는 동안은 목록에 그대로 있고, 취소하면 아무것도 바뀌지 않는다.
// onSave는 분류를 저장할 때 부른다(취소하면 부르지 않는다)
export function useTriage({ onSave }: { onSave?: (job: Job) => void } = {}): TriageApi {
  const save = useSave()
  const [ask, setAsk] = useState<{ job: Job; rect: DOMRect | null } | null>(null)
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const run = save.run

  const pick = useCallback<PickFn>((job, v, rect) => {
    const patch = triagePatch(job.triage, v)
    if (patch.triage === 'skipped') { setAsk({ job, rect }); return }
    onSaveRef.current?.(job)
    void run(() => api.patchJob(job.id, patch), patch.triage === 'new' ? '분류를 풀었습니다' : `${triageLabel[patch.triage]}로 저장했습니다`)
  }, [run])

  const skip = (reason: string | null) => {
    if (!ask) return
    const { job } = ask
    setAsk(null)
    onSaveRef.current?.(job)
    void run(() => api.patchJob(job.id, { triage: 'skipped', skipReason: reason }), reason ? `「${reason}」 이유로 제외했습니다` : '제외로 저장했습니다')
  }

  return { pick, save, asking: ask !== null, askNode: ask ? <SkipAsk rect={ask.rect} onSkip={skip} onCancel={() => setAsk(null)} /> : null }
}

// 목록 줄 끝의 분류 버튼. 줄에 올리거나 포커스가 가면 보이고, 이미 고른 분류는 늘 보인다. 눌러도 줄은 열리지 않는다
export function RowTriage({ job, onPick }: { job: Job; onPick: PickFn }) {
  return (
    <span className="app-rowact" role="group" aria-label={`${job.title} 분류`}>
      {TRIAGE_OPTS.map(([v, label, Icon, key]) => (
        <span key={v} className="ui-tooltip-anchor app-rowact__tip">
          <button
            type="button" className="ui-btn ui-btn--ghost ui-btn--sm ui-btn--icon app-rowact__btn" data-kind={v}
            aria-label={label} aria-pressed={job.triage === v} aria-keyshortcuts={key}
            onClick={(e) => { e.stopPropagation(); onPick(job, v, e.currentTarget.getBoundingClientRect()) }}
          >
            <Icon size={16} weight={job.triage === v ? 'fill' : 'regular'} aria-hidden />
          </button>
          <span className="ui-tooltip" aria-hidden>{label} <span className="ui-kbd">{key.toUpperCase()}</span></span>
        </span>
      ))}
    </span>
  )
}

// 단축키 표시. 버튼 이름에 섞여 읽히지 않게 화면에만 보인다
export function KeyHint({ children }: { children: string }) {
  return <span className="ui-kbd app-key" aria-hidden>{children}</span>
}

const OWN_KEY = String(SKIP_REASONS.length + 1)

// 제외를 누르면 뜨는 작은 창. 이유를 여러 개 고르고 「제외」를 눌러야 제외된다. Esc나 바깥을 누르면 취소다.
// 키보드: 숫자로 이유를 켜고 끄고, Enter로 제외한다
export function SkipAsk({ rect, onSkip, onCancel }: { rect: DOMRect | null; onSkip: (reason: string | null) => void; onCancel: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const [picked, setPicked] = useState<readonly string[]>([])
  const [typing, setTyping] = useState(false)
  const [text, setText] = useState('')
  const reason = joinReasons([...SKIP_REASONS.filter((r) => picked.includes(r)), text])
  const toggle = (r: string) => setPicked((p) => (p.includes(r) ? p.filter((x) => x !== r) : [...p, r]))
  const live = useRef({ onCancel, onSkip, reason })
  live.current = { onCancel, onSkip, reason }
  useEffect(() => {
    // 닫으면 포커스를 상세 본문으로 돌려준다(목록에서 열었으면 누르던 곳). 이어서 화살표로 읽고 넘길 수 있다
    const back = document.querySelector<HTMLElement>('.app-drawer .ui-drawer__body') ?? (document.activeElement as HTMLElement | null)
    box.current?.focus()
    // 서랍보다 먼저 키를 받는다. Esc는 이 창만 닫는다
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); live.current.onCancel(); return }
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return
      const el = e.target as HTMLElement
      if (e.key === 'Enter' && live.current.reason && !el.closest('[data-own-enter]')) {
        e.preventDefault()
        e.stopPropagation()
        live.current.onSkip(live.current.reason)
        return
      }
      if (el.tagName === 'INPUT') return
      const preset = SKIP_REASONS[Number(e.key) - 1]
      if (preset) { e.preventDefault(); toggle(preset) }
      else if (e.key === OWN_KEY) { e.preventDefault(); setTyping(true) }
    }
    const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) live.current.onCancel() }
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('keydown', onKey, true); document.removeEventListener('mousedown', onDown); back?.focus({ preventScroll: true }) }
  }, [])
  const W = 320
  const left = rect ? Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - W - 8)) : Math.max(8, (window.innerWidth - W) / 2)
  const place = rect
    ? (rect.bottom + 8 + 280 > window.innerHeight ? { bottom: window.innerHeight - rect.top + 8 } : { top: rect.bottom + 8 })
    : { top: 120 }
  return (
    <div ref={box} tabIndex={-1} className="ui-popover" role="dialog" aria-label="제외하는 이유" style={{ position: 'fixed', zIndex: 'var(--z-modal)', left, width: W, outline: 'none', ...place }}>
      <h4 className="ui-popover__title">왜 제외하나요? 여러 개 고를 수 있어요</h4>
      <div className="ui-popover__body">
        <div className="app-skipask__list">
          {SKIP_REASONS.map((r, i) => <button type="button" key={r} className="ui-tag ui-tag--filter" aria-pressed={picked.includes(r)} aria-keyshortcuts={String(i + 1)} onClick={() => toggle(r)}><KeyHint>{String(i + 1)}</KeyHint>{r}</button>)}
          {typing ? null : <button type="button" className="ui-tag ui-tag--filter" data-own-enter aria-keyshortcuts={OWN_KEY} onClick={() => setTyping(true)}><KeyHint>{OWN_KEY}</KeyHint>직접 적기</button>}
        </div>
        {typing ? (
          <div className="app-skipask__own">
            <input className="ui-input ui-input--sm" aria-label="직접 적는 이유" maxLength={40} value={text} autoFocus placeholder="예: 재택 불가" onChange={(e) => setText(e.target.value)} />
          </div>
        ) : null}
      </div>
      <div className="ui-popover__foot">
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" data-own-enter onClick={onCancel}>취소<KeyHint>Esc</KeyHint></button>
        <button type="button" className={`ui-btn ui-btn--sm ${reason ? 'ui-btn--primary' : 'ui-btn--secondary'}`} onClick={() => onSkip(reason)}>{reason ? <>제외<KeyHint>Enter</KeyHint></> : '이유 없이 제외'}</button>
      </div>
    </div>
  )
}

type Item = { key: string; text: string; label: string }

// 제외 이유가 쌓였을 때 위쪽에 한 줄씩 보이는 제안
export function AvoidSuggestions({ stack, custom, onAdd, onDismiss }: { stack: Item[]; custom: Item[]; onAdd: (items: Item[]) => void; onDismiss: (items: Item[]) => void }) {
  const lines: { items: Item[]; text: string }[] = [
    ...(stack.length > 0 ? [{ items: stack, text: `${stack.map((i) => i.label).join(', ')} 위주 공고를 피할 것에 넣을까요?` }] : []),
    ...custom.map((c) => ({ items: [c], text: `「${c.text}」를 피할 것에 넣을까요?` })),
  ]
  if (lines.length === 0) return null
  return (
    <div className="ui-alert" role="status">
      <Lightbulb size={20} aria-hidden />
      <div className="ui-alert__body">
        {lines.map((l) => (
          <div key={l.items.map((i) => i.key).join('|')} className="app-banner__line">
            <span className="ui-alert__text">{l.text}</span>
            <span className="app-banner__btns">
              <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" onClick={() => onAdd(l.items)}>넣기</button>
              <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => onDismiss(l.items)}>넣지 않기</button>
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function StaleBanner({ count, onMove }: { count: number; onMove: () => void }) {
  if (count === 0) return null
  return (
    <div className="ui-alert" role="status">
      <HourglassMedium size={20} aria-hidden />
      <div className="ui-alert__body">
        <div className="app-banner__line">
          <span className="ui-alert__text">{Math.round(STALE_DAYS / 7)}주 넘게 손대지 않은 공고 {count}건을 {triageLabel.later}로 옮길까요?</span>
          <span className="app-banner__btns"><button type="button" className="ui-btn ui-btn--primary ui-btn--sm" onClick={onMove}>옮기기</button></span>
        </div>
      </div>
    </div>
  )
}
