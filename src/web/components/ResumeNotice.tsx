// 이력이 기본 이력서보다 오래됐다는 안내. 오늘 화면과 이력서 화면이 같은 문구·동작을 쓰도록 한곳에 둔다
import { WarningCircle } from '@phosphor-icons/react'
import { isHistoryStale } from '../../shared/fitFreshness.ts'
import type { VaultState } from '../lib/types.ts'
import { useRunAgent } from './Run.tsx'

export function ResumeNotice({ state }: { state: VaultState }) {
  const run = useRunAgent()
  const base = Object.values(state.resumes).find((r) => r.isSource) ?? null
  if (!base || !isHistoryStale(base, state.singles.career ?? null)) return null
  return (
    <div className="ui-alert ui-alert--warning" role="status">
      <WarningCircle size={20} aria-hidden />
      <div className="ui-alert__body">
        <div className="ui-alert__title">이력이 기본 이력서보다 오래됐습니다.</div>
        <div className="ui-alert__text">이력서 내용으로 경력과 기술을 다시 채울 수 있습니다.</div>
        <div className="ui-alert__actions">
          <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" onClick={() => run({ task: 'import-resume', target: base.id })}>다시 채우기</button>
        </div>
      </div>
    </div>
  )
}
