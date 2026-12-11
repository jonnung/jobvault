// 낡은 적합도 안내. 오늘 화면과 공고 화면이 같은 문구·동작을 쓰도록 한곳에 둔다
import { WarningCircle } from '@phosphor-icons/react'
import { staleFitJobs } from '../lib/freshness.ts'
import type { VaultState } from '../lib/types.ts'
import { useRunAgent } from './Run.tsx'

export function FitNotice({ state }: { state: VaultState }) {
  const run = useRunAgent()
  const count = staleFitJobs(state).length
  if (count === 0) return null
  return (
    <div className="ui-alert ui-alert--warning" role="status">
      <WarningCircle size={20} aria-hidden />
      <div className="ui-alert__body">
        <div className="ui-alert__title">적합도 {count}건이 지금 이력보다 먼저 매겨졌습니다.</div>
        <div className="ui-alert__text">이력이 바뀌어서 점수가 지금 이력과 맞지 않을 수 있습니다.</div>
        <div className="ui-alert__actions">
          <button type="button" className="ui-btn ui-btn--primary ui-btn--sm" onClick={() => run({ task: 'rescore-jobs' })}>모두 다시 매기기</button>
        </div>
      </div>
    </div>
  )
}
