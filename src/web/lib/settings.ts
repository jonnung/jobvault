// 설정 저장. 바꾼 칸만 서버에 보내, 다른 곳에서 바뀐 칸을 덮어쓰지 않는다
import { api } from './api.ts'
import type { Settings } from './types.ts'

type Body<T> = Omit<T, 'schemaVersion' | 'createdAt' | 'updatedAt' | 'updatedBy'>

// 최초 생성도 서버에서 잠금 안에 처리한다. 화면 갱신 전 연속 저장해도 앞선 변경을 보존한다.
export function saveSettings(partial: Partial<Body<Settings>>) {
  return api.patchSingle('settings', partial)
}

// 첫 단계 칸 가운데 값이 달라진 것만 모은다. 안쪽 값은 내용으로 견준다
export function changedFields<T extends object>(before: T, after: T): Partial<T> {
  const out: Partial<T> = {}
  for (const k of Object.keys(after) as (keyof T)[]) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out[k] = after[k]
  }
  return out
}
