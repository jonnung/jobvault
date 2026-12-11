// AI 모델 직접 호출 설정(docs/model-mode.md §6): 공급자·주소·모델 이름과 동시 한도를 settings 에 저장한다.
// 모델 이름은 공급자의 모델 목록에서 고르고(「모델 목록 불러오기」), 목록을 못 받으면 직접 쓴다.
// API 키는 settings 가 아니라 키 파일에 따로 저장하고(API가 키 값을 다시 주지 않는다), 「저장」을 눌러야 설정이 저장된다.
import { useEffect, useRef, useState } from 'react'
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
}

type ModelListState = { state: 'idle' | 'loading' | 'ok' | 'error'; models: string[]; error: string }

const EMPTY: Draft = { provider: 'openai-compatible', baseUrl: '', model: '', maxConcurrent: '' }

export function ModelSettings({ state }: { state: VaultState }) {
  const [info, setInfo] = useState<ModelInfo | null>(null)
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const save = useSave()
  const [keyInput, setKeyInput] = useState('')
  const [keyStatus, setKeyStatus] = useState<'idle' | 'saved'>('idle')
  const [test, setTest] = useState<{ state: 'idle' | 'testing' | 'ok' | 'error'; text: string }>({ state: 'idle', text: '' })
  const [modelList, setModelList] = useState<ModelListState>({ state: 'idle', models: [], error: '' })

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
    } : EMPTY)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey])
  // 저장된 설정이 있으면 화면을 열 때 모델 목록을 한 번 자동으로 불러온다.
  // 저장값이 실제로 바뀐 때만(내용 비교) — state 갱신마다 새 객체가 되어 키 저장이 다시 부르는 호출을 덮지 않게 한다
  const autoLoaded = useRef<string | null>(null)
  useEffect(() => {
    if (saved === null || autoLoaded.current === savedKey) return
    autoLoaded.current = savedKey
    fetchModels(saved.provider, saved.baseUrl ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey])

  const num = (s: string) => { const n = Number(s); return s.trim() === '' || !Number.isInteger(n) || n <= 0 ? null : n }
  const dirty = saved === null
    ? (draft.provider !== 'openai-compatible' || draft.baseUrl.trim() !== '' || draft.model.trim() !== '' || draft.maxConcurrent.trim() !== '')
    : (draft.provider !== saved.provider || (saved.baseUrl ?? '') !== draft.baseUrl.trim() || draft.model !== saved.model
      || num(draft.maxConcurrent) !== saved.maxConcurrent)
  const missing = draft.model.trim() === '' || (draft.provider === 'openai-compatible' && draft.baseUrl.trim() === '')
  const canSave = !missing && dirty

  const put = (next: Partial<Draft>) => setDraft((d) => ({ ...d, ...next }))

  // 모델 목록 받기. 공급자나 서버 주소를 바꾸면 불러온 목록을 비운다(다시 단추로 불러온다)
  const fetchModels = (provider: Provider, baseUrl: string) => {
    setModelList({ state: 'loading', models: [], error: '' })
    void api.listModels(provider, baseUrl.trim() === '' ? null : baseUrl.trim()).then((r) => {
      if (r.models.length === 0) {
        setModelList({ state: 'error', models: [], error: '공급자가 알려 준 모델이 없습니다' })
      } else {
        setModelList({ state: 'ok', models: r.models, error: '' })
      }
    }).catch((e) => {
      setModelList({ state: 'error', models: [], error: e instanceof Error ? e.message : String(e) })
    })
  }
  const changeProvider = (provider: Provider) => { setModelList({ state: 'idle', models: [], error: '' }); put({ provider }) }
  const changeBaseUrl = (baseUrl: string) => { setModelList({ state: 'idle', models: [], error: '' }); put({ baseUrl }) }
  const saveAll = () => void save.run(async () => {
    await saveSettings(state.singles.settings, {
      model: {
        provider: draft.provider,
        baseUrl: draft.provider === 'openai-compatible' ? draft.baseUrl.trim() : null,
        model: draft.model.trim(),
        maxConcurrent: num(draft.maxConcurrent),
        maxInflightTokens: saved?.maxInflightTokens ?? null,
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
    // 키를 저장했으니 모델 목록을 한 번 자동으로 다시 불러온다
    fetchModels(draft.provider, draft.baseUrl)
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
        onChange={changeProvider} />
      <div className="app-model__grid">
        {draft.provider === 'openai-compatible' ? (
          <TextInput label="서버 주소" value={draft.baseUrl} onChange={changeBaseUrl} placeholder="http://localhost:8080/v1" />
        ) : null}
        {modelList.state === 'ok' ? (
          <Field label="모델 이름">
            {(id) => {
              const known = modelList.models.includes(draft.model)
              const options: [string, string][] = []
              if (draft.model.trim() === '') options.push(['', '모델을 고르세요'])
              else if (!known) options.push([draft.model, `${draft.model} (목록에 없음)`])
              options.push(...modelList.models.map((m) => [m, m] as [string, string]))
              return (
                <div className="app-toolbar">
                  <div className="ui-select-wrap" style={{ flex: 1, minWidth: 0 }}>
                    <select className="ui-select" id={id} value={draft.model} onChange={(e) => put({ model: e.target.value })}>
                      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                  </div>
                  <button type="button" className="ui-btn" disabled={modelList.state === 'loading'} onClick={() => fetchModels(draft.provider, draft.baseUrl)}>
                    {modelList.state === 'loading' ? '불러오는 중' : '모델 목록 다시 불러오기'}
                  </button>
                </div>
              )
            }}
          </Field>
        ) : (
          <Field label="모델 이름" help={draft.provider === 'anthropic' ? '공급자의 모델 id 그대로' : undefined}>
            {(id, d) => (
              <div className="app-toolbar">
                <input className="ui-input" id={id} type="text" value={draft.model} aria-describedby={d} style={{ flex: 1, minWidth: 0 }} onChange={(e) => put({ model: e.target.value })} />
                <button type="button" className="ui-btn" disabled={modelList.state === 'loading'} onClick={() => fetchModels(draft.provider, draft.baseUrl)}>
                  {modelList.state === 'loading' ? '불러오는 중' : '모델 목록 불러오기'}
                </button>
              </div>
            )}
          </Field>
        )}
        {modelList.state === 'error' ? <div className="ui-field__help" role="alert" style={{ color: 'var(--danger-text)' }}>목록을 불러오지 못했습니다: {modelList.error}</div> : null}
        <NumberInput label="동시 요청 수" value={num(draft.maxConcurrent)} onChange={(v) => put({ maxConcurrent: v === null ? '' : String(v) })}
          help="비우면 공급자 기본(로컬 2, API 4)" />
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