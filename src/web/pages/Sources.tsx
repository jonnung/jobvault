import { AgentPicker, PresetPicker, RunHistory } from '../components/Run.tsx'
import { presets, savedTier } from '../../shared/presets.ts'
import type { AgentInfo } from '../lib/api.ts'
// 조사 설정: 켜고 끄고 더하는 것만 있다. 조사 실행은 위쪽 막대의 「새 공고 찾기」와 「공고 업데이트」 두 가지뿐이다.
//   공고 소스        사이트마다 켜기, 정렬, 사이트마다 새 공고 수
//   회사 채용 사이트  회사마다 채용 페이지(입력 하나로 더하기, 열린 공고 수, 찾은 주소 확인)
//   AI 모델 직접 호출  공급자·모델·키와 동시 한도. 서버가 모델을 직접 부르는 실행 방식(docs/model-mode.md)
//   회사 평판과 정보  블라인드, 잡플래닛, 공개 정보. 켜 두면 공고 업데이트 때 아직 조사하지 않은 회사를 채운다
import { useEffect, useState } from 'react'
import type { VaultState } from '../lib/types.ts'
import { api, type Todo } from '../lib/api.ts'
import { Section } from '../components/ui.tsx'
import { useSave, SaveStatus, Switch, Segmented } from '../components/forms.tsx'
import { saveSettings } from '../lib/settings.ts'
import { useSkills } from '../components/skills/useSkills.ts'
import { SkillGrid } from '../components/skills/SkillGrid.tsx'
import { HealApproval } from '../components/skills/HealApproval.tsx'
import { CareerSites, CAREER_SKILL } from '../components/skills/CareerSites.tsx'
import { ModelSettings } from '../components/ModelSettings.tsx'

export function Sources({ state }: { state: VaultState }) {
  const skills = useSkills()
  const [todo, setTodo] = useState<Todo | null>(null)
  // 회사 소스마다 「다음 업데이트 때 조사할 회사 수」를 보이려고 미리 보기를 읽는다. 켜고 끌 때마다 다시
  const sourcesAt = state.singles.sources?.updatedAt
  useEffect(() => { void api.todo('update-jobs').then(setTodo).catch(() => setTodo(null)) }, [sourcesAt])
  const jobSkills = (skills ?? []).filter((s) => s.kind === 'source' && s.name !== CAREER_SKILL)
  const companySkills = (skills ?? []).filter((s) => s.kind === 'company')
  return (
    <>
      <div className="app-head">
        <div className="app-head__text">
          <h2 className="ui-heading ui-heading--1">조사 설정</h2>
          <p>켜 둔 소스만 「새 공고 찾기」와 「공고 업데이트」에서 씁니다.</p>
        </div>
      </div>
      <Section title="기본 AI 에이전트"><DefaultAgent state={state} /></Section>
      <Section divided title="공고 소스" actions={<SearchOptions state={state} />}>
        <AutoRun state={state} />
        <SkillGrid skills={jobSkills} state={state} loading={skills === null} empty="아직 공고 소스 스킬이 없습니다. git pull로 받으면 나타납니다." />
      </Section>
      <Section title="회사 채용 사이트" divided actions={<CareerMasterSwitch state={state} />}>
        <CareerSites state={state} />
      </Section>
      <Section title="회사 평판과 정보" divided>
        <SkillGrid skills={companySkills} state={state} loading={skills === null} empty="아직 회사 소스 스킬이 없습니다." todo={todo} />
      </Section>
      <Section title="AI 모델 직접 호출" divided>
        <div id="model-settings"><ModelSettings state={state} /></div>
      </Section>
      <Section title="실행 기록" divided><RunHistory state={state} /></Section>
      <HealApproval />
    </>
  )
}

// 정렬과 한 번에 조사할 공고 수. 대화로 시킬 때도 같은 값을 쓰도록 설정 파일에 둔다
function SearchOptions({ state }: { state: VaultState }) {
  const cur = state.singles.settings
  const search = cur?.search ?? { sort: 'latest' as const, limitPerSite: 30, limitPerRun: 30 }
  const save = useSave()
  const putSearch = (next: Partial<typeof search>) => void save.run(() => saveSettings({ search: { ...search, ...next } }))
  return (
    <div className="app-searchopts">
      <Segmented size="sm" label="정렬" value={search.sort} onChange={(sort) => putSearch({ sort })} options={[['latest', '최신순'], ['popular', '인기순']]} />
      <label className="app-searchopts__limit">
        <span>한 번에 조사할 공고</span>
        <select className="ui-select ui-select--sm" value={search.limitPerRun} onChange={(e) => putSearch({ limitPerRun: Number(e.target.value) })}>
          {[10, 20, 30, 50].map((n) => <option key={n} value={n}>{n}건</option>)}
        </select>
      </label>
      <SaveStatus state={save.state} />
    </div>
  )
}

// 매일 자동으로 새 공고 찾기와 끝 알림. 설정 파일에 저장하고, 예약은 서버(src/server/scheduler.ts)가 한다
function AutoRun({ state }: { state: VaultState }) {
  const cur = state.singles.settings
  const schedule = cur?.schedule ?? { enabled: false, time: '09:00' }
  const notify = cur?.notify ?? true
  const save = useSave()
  const put = (next: { schedule?: typeof schedule; notify?: boolean }) => void save.run(() => saveSettings(next))
  return (
    <div className="app-searchopts" style={{ marginBottom: 'var(--space-16)' }}>
      <span className="app-searchopts__limit">
        <span>매일 자동으로 찾기</span>
        <Switch label="매일 자동으로 새 공고 찾기" checked={schedule.enabled} onChange={(enabled) => put({ schedule: { ...schedule, enabled } })} />
      </span>
      <label className="app-searchopts__limit">
        <span>시각</span>
        <input className="ui-input ui-input--sm" type="time" style={{ width: 'auto' }} value={schedule.time} disabled={!schedule.enabled} aria-label="자동으로 찾는 시각"
          onChange={(e) => { if (/^\d{2}:\d{2}$/.test(e.target.value)) put({ schedule: { ...schedule, time: e.target.value } }) }} />
      </label>
      <span className="app-searchopts__limit">
        <span>끝나면 macOS 알림</span>
        <Switch label="조사가 끝나면 macOS 알림 보내기" checked={notify} onChange={(v) => put({ notify: v })} />
      </span>
      <span className="app-saved">구직관리가 켜져 있을 때만 돕니다</span>
      <SaveStatus state={save.state} />
    </div>
  )
}

function CareerMasterSwitch({ state }: { state: VaultState }) {
  const save = useSave()
  const on = state.singles.sources?.skills[CAREER_SKILL]?.enabled ?? false
  return (
    <span className="app-searchopts__limit">
      <span>새 공고 찾기에 쓰기</span>
      <Switch label="회사 채용 사이트에서도 공고 찾기" checked={on} onChange={(v) => void save.run(() => api.setSource(CAREER_SKILL, v))} />
    </span>
  )
}

function DefaultAgent({ state }: { state: VaultState }) {
  const cur = state.singles.settings
  const agent = cur?.defaultAgent ?? 'claude-code'
  const [agents, setAgents] = useState<AgentInfo[] | null>(null)
  const save = useSave()
  const check = () => void api.agents(true).then(setAgents).catch(() => setAgents([]))
  useEffect(check, [cur?.model?.provider, cur?.model?.model, cur?.model?.baseUrl])
  return (
    <div style={{ display: 'grid', gap: 16 }}>
      <AgentPicker agents={agents} agent={agent} legend="수동 실행과 매일 자동 조사에 사용할 에이전트" onRecheck={check}
        onPick={(defaultAgent) => void save.run(() => saveSettings({ defaultAgent }))} />
      {agents?.length === 0 && <button className="ui-btn ui-btn--secondary" onClick={check}>상태 확인 실패 · 다시 확인</button>}
      {!cur?.defaultAgent && <span className="app-saved">기본값을 지정하지 않아 Claude Code가 적용됩니다.</span>}
      {agent !== 'model' && <PresetPicker agent={agent} value={savedTier(agent, cur)} onPick={(tier) =>
        void save.run(() => saveSettings(agent === 'codex' ? { codexPreset: tier } : { claudeModel: presets[agent][tier].model }))} />}
      {agent === 'codex' && <span className="app-saved">Codex 전역 설정과 관계없이 선택한 모델을 사용합니다. 기존 설정에 선택값이 없으면 {presets.codex.fast.label}가 적용됩니다.</span>}
      <SaveStatus state={save.state} />
    </div>
  )
}
