// AI 모델 직접 호출 설정(docs/model-mode.md §6): 공급자·주소·모델 이름과 동시 한도를 settings 에 저장한다.
// API 키는 settings 가 아니라 키 파일에 따로 저장하고(API가 키 값을 다시 주지 않는다), 「저장」을 눌러야 설정이 저장된다.
import { useEffect, useState } from 'react'
import { api, type ModelInfo } from '../lib/api.ts'
import { saveSettings } from '../lib/settings.ts'
import { Badge } from './ui.tsx'
import { Field, Segmented, TextInput, NumberInput, useSave, SaveStatus } from './forms.tsx'
import type { VaultState } from '../lib/types.ts'

type Provider = 'openai-compatible' | 'anthropic' | 'openai'

type Draft = {
  provider: Provider
  baseUrl: string
  model: string
  maxConcurrent: string
  maxInflightTokens: string
}

const EMPTY: Draft = { provider: 'openai-compatible', baseUrl: '', model: '', maxConcurrent: '', maxInflightTokens: '' }

export function ModelSettings({ state }: { state: VaultState }) {
  const [info, setInfo] = useState<ModelInfo | null>(null)
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const save = useSave()
  const [keyInput, setKeyInput] = useState('')
  const [keyStatus, setKeyStatus] = useState<'idle' | 'saved'>('idle')
  const [test, setTest] = useState<{ state: 'idle' | 'testing' | 'ok' | 'error'; text: string }>({ state: 'idle', text: '' })

  const read = () => void api.model().then(setInfo).catch(() => setInfo(null))
  useEffect(() => { read() }, [])
  const saved = state.singles.settings?.model ?? null
  // 저장값이 실제로 바뀔 때만(내용 비교) 입력 칸을 맞춘다. state 갱신마다 새 객체가 되어 입력 중인 draft 를 덮지 않게 한다
  const savedKey = JSON.stringify(saved)
  useEffect(() => {
    setDraft(saved ? {
      provider: saved.provider,
      baseUrl: saved.baseUrl ?? '',
      model: saved.model,
      maxConcurrent: saved.maxConcurrent === null ? '' : String(saved.maxConcurrent),
      maxInflightTokens: saved.maxInflightTokens === null ? '' : String(saved.maxInflightTokens),
    } : EMPTY)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey])

  const num = (s: string) => { const n = Number(s); return s.trim() === '' || !Number.isInteger(n) || n <= 0 ? null : n }
  const dirty = saved === null
    ? (draft.provider !== 'openai-compatible' || draft.baseUrl.trim() !== '' || draft.model.trim() !== '' || draft.maxConcurrent.trim() !== '' || draft.maxInflightTokens.trim() !== '')
    : (draft.provider !== saved.provider || (saved.baseUrl ?? '') !== draft.baseUrl.trim() || draft.model !== saved.model
      || num(draft.maxConcurrent) !== saved.maxConcurrent || num(draft.maxInflightTokens) !== saved.maxInflightTokens)
  const missing = draft.model.trim() === '' || (draft.provider === 'openai-compatible' && draft.baseUrl.trim() === '')
  const canSave = !missing && dirty

  const put = (next: Partial<Draft>) => setDraft((d) => ({ ...d, ...next }))
  const saveAll = () => void save.run(async () => {
    await saveSettings(state.singles.settings, {
      model: {
        provider: draft.provider,
        baseUrl: draft.provider === 'openai-compatible' ? draft.baseUrl.trim() : null,
        model: draft.model.trim(),
        maxConcurrent: num(draft.maxConcurrent),
        maxInflightTokens: num(draft.maxInflightTokens),
        requestsPerMinute: saved?.requestsPerMinute ?? null,
        timeoutSec: saved?.timeoutSec ?? null,
      },
    })
    read()
  })
  const disable = () => void save.run(async () => {
    await saveSettings(state.singles.settings, { model: null })
    setDraft(EMPTY)
    read()
  })
  const saveKey = () => void save.run(async () => {
    await api.setModelKey(draft.provider, keyInput)
    setKeyInput('')
    setKeyStatus('saved')
    read()
  }, '키를 저장했습니다')
  const clearKey = () => void save.run(async () => {
    await api.setModelKey(draft.provider, null)
    read()
  }, '키를 지웠습니다')
  const runTest = () => {
    setTest({ state: 'testing', text: '' })
    void api.testModel().then((r) => {
      setTest(r.ok
        ? { state: 'ok', text: `연결됨(${(r.ms / 1000).toFixed(1)}초)` }
        : { state: 'error', text: r.error ?? '연결하지 못했습니다' })
    }).catch(() => setTest({ state: 'error', text: '연결하지 못했습니다' }))
  }

  const limiter = info?.limiter ?? null
  // info.keySet 은 저장된 설정의 공급자 기준. 공급자를 바꿔 아직 저장하지 않았으면 키 상태를 쓰지 않는다
  const keyForProvider = draft.provider === info?.config?.provider
  return (
    <div className="app-model">
      <Segmented label="공급자" value={draft.provider} size="sm"
        options={[['openai-compatible', '로컬·호환 서버'], ['anthropic', 'Anthropic'], ['openai', 'OpenAI']]}
        onChange={(provider) => put({ provider })} />
      <div className="app-model__grid">
        {draft.provider === 'openai-compatible' ? (
          <TextInput label="서버 주소" value={draft.baseUrl} onChange={(baseUrl) => put({ baseUrl })} placeholder="http://localhost:8080/v1" />
        ) : null}
        <TextInput label="모델 이름" value={draft.model} onChange={(model) => put({ model })}
          help={draft.provider === 'anthropic' ? '공급자의 모델 id 그대로' : undefined} />
        <NumberInput label="동시 요청 수" value={num(draft.maxConcurrent)} onChange={(v) => put({ maxConcurrent: v === null ? '' : String(v) })}
          help="비우면 공급자 기본(로컬 2, API 4)" />
        <NumberInput label="진행 중 토큰 합" value={num(draft.maxInflightTokens)} onChange={(v) => put({ maxInflightTokens: v === null ? '' : String(v) })}
          help="비우면 공급자 기본(로컬 48000, API 400000)" unit="토큰" />
      </div>
      <div className="app-toolbar">
        <button type="button" className="ui-btn ui-btn--primary" disabled={!canSave} onClick={saveAll}>저장</button>
        {saved !== null ? (
          <button type="button" className="ui-btn ui-btn--ghost" onClick={disable}>끄기</button>
        ) : null}
        <SaveStatus state={save.state} />
        {limiter ? <span className="app-muted">동시 {limiter.active}/{limiter.limit}, 대기 {limiter.queued}</span> : null}
      </div>
      <div className="app-model__grid">
        <Field label="API 키" help={draft.provider === 'openai-compatible' ? '로컬·호환 서버는 키가 없어도 됩니다' : undefined}>
          {() => (
            <div className="app-toolbar">
              <input className="ui-input app-model__key" type="password" autoComplete="off" value={keyInput}
                aria-label="API 키" placeholder={keyForProvider && info.keySet ? '저장된 키 있음' : ''}
                onChange={(e) => { setKeyInput(e.target.value); setKeyStatus('idle') }} />
              <button type="button" className="ui-btn" disabled={keyInput.trim() === ''} onClick={saveKey}>키 저장</button>
              {keyForProvider && info?.keySet ? <button type="button" className="ui-btn ui-btn--ghost" onClick={clearKey}>키 지우기</button> : null}
              {keyForProvider && info?.keySet ? <Badge tone="success">키 저장됨</Badge> : null}
              {keyStatus === 'saved' ? <span className="app-saved" role="status">저장됨</span> : null}
            </div>
          )}
        </Field>
      </div>
      <div className="app-toolbar">
        <button type="button" className="ui-btn" disabled={test.state === 'testing' || info?.config === null} onClick={runTest}>연결 시험</button>
        {test.state === 'testing' ? <span className="app-muted">확인 중</span> : null}
        {test.state === 'ok' ? <span className="app-saved" role="status">{test.text}</span> : null}
        {test.state === 'error' ? <span className="app-saved" role="alert" style={{ color: 'var(--danger-text)' }}>{test.text}</span> : null}
      </div>
    </div>
  )
}