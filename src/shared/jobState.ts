// 공고 한 건의 상태를 읽는 판정. 화면과 서버가 같은 규칙을 쓰도록 여기 한 곳에 둔다.
// 규격(zod)을 가져오지 않고 필요한 칸만 구조로 받아, 화면 번들에 zod가 들어가지 않게 한다

type Viewable = { triage: string; viewedAt: string | null }
type Changeable = { viewedAt: string | null; change: { at: string } | null }
type Sourced = { sources: readonly { open: boolean }[] }

// 들어온 뒤 아직 열어 보지 않은, 분류 전 공고
export const isNew = (j: Viewable): boolean => j.triage === 'new' && j.viewedAt === null

// 최신화로 바뀐 뒤 아직 열어 보지 않은 공고
export const isUp = (j: Changeable): boolean =>
  j.change !== null && (j.viewedAt === null || Date.parse(j.change.at) > Date.parse(j.viewedAt))

// 열린 출처가 하나라도 있는 공고. 출처가 없으면 열린 것으로 보지 않는다
export const isOpen = (j: Sourced): boolean => j.sources.some((s) => s.open)

// 공고 업데이트가 다시 읽는 출처. 합쳐졌거나 제외한 공고, 이미 닫힌 출처는 빼고,
// 상세를 다시 읽는 스크립트가 없는 단건 등록 출처도 뺀다(읽기 실패로 마감 처리하지 않는다)
const NO_REREAD = new Set(['source-ninehire', 'source-url'])
export const canReread = (x: { skill: string }): boolean => !NO_REREAD.has(x.skill)
export function updateSources<S extends { open: boolean; skill: string }>(j: { mergedInto: string | null; triage: string; sources: readonly S[] }): S[] {
  return j.mergedInto === null && j.triage !== 'skipped' ? j.sources.filter((x) => x.open && canReread(x)) : []
}
