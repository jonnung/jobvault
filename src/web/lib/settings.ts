// 설정 저장. 바꾼 칸만 서버에 보내, 다른 곳에서 바뀐 칸을 덮어쓰지 않는다
import { api } from './api.ts'
import type { Settings } from './types.ts'

type Body<T> = Omit<T, 'schemaVersion' | 'createdAt' | 'updatedAt' | 'updatedBy'>

// 설정 파일이 아직 없을 때 처음 만드는 값. 규격의 기본값과 같다
export const DEFAULT_SETTINGS: Body<Settings> = {
  defaultAgent: null,
  browser: 'ego-lite',
  mapSite: 'naver',
  theme: 'system',
  search: { sort: 'latest', limitPerSite: 30, limitPerRun: 30 },
  claudeModel: 'sonnet',
  schedule: { enabled: false, time: '09:00' },
  notify: true,
  model: null,
}

// 파일이 있으면 바꾼 칸만 보내고, 없으면 기본값에 바꾼 칸을 얹어 만든다
export function saveSettings(current: Settings | undefined, partial: Partial<Body<Settings>>) {
  return current
    ? api.patchSingle('settings', partial)
    : api.putSingle('settings', { ...DEFAULT_SETTINGS, ...partial })
}

// 첫 단계 칸 가운데 값이 달라진 것만 모은다. 안쪽 값은 내용으로 견준다
export function changedFields<T extends object>(before: T, after: T): Partial<T> {
  const out: Partial<T> = {}
  for (const k of Object.keys(after) as (keyof T)[]) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out[k] = after[k]
  }
  return out
}
