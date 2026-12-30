// 출퇴근과 적합도: 회사 위치 고르기와 감점 기준. 읽고 쓰는 일은 하지 않는다(ops.ts, todo.ts, scripts/commute.ts가 쓴다)

type Fit = { score: number; gaps: string[] }

const REGION = /(서울|경기|인천|부산|대구|광주|대전|울산|세종|강원|충북|충남|충청|전북|전남|전라|경북|경남|경상|제주)/
// 「테헤란로 518」 「언주로174길 8」 같은 도로명, 「방배동 757-1」 「성수동1가 656-75」 같은 지번. 「A동 605호」는 지번이 아니다
const ROAD = /[가-힣\d](로|길)\s*\d+/
const LOT = /[가-힣][가-힣\d]+(동|리|가)\s*\d+/

// 길찾기에 쓸 만큼 자세한 주소인가. 「서울 강남구」처럼 구까지만 있으면 아니다
export function isStreetAddress(text: string | null | undefined): boolean {
  const t = (text ?? '').trim()
  return t.length <= 150 && REGION.test(t) && hasStreet(t)
}
const hasStreet = (t: string) => ROAD.test(t) || LOT.test(t)

// 앞에 붙은 우편번호를 뗀다. 「(07325) 서울 …」로 찾으면 네이버 지도에 결과가 없다
const withoutPostcode = (t: string) => t.trim().replace(/^[(\[]?\d{5}[)\]]?\s+/, '')

// 시와 구가 빠진 「왕십리로 115, 2층」은 함께 읽은 지역(「서울 성동구」)을 앞에 붙인다. 자세한 주소가 아니면 null
export function fullAddress(text: string, region: string | null): string | null {
  const t = withoutPostcode(text)
  if (isStreetAddress(t)) return t
  const joined = region && isRegionOnly(region) ? `${region.trim()} ${t}` : ''
  return !REGION.test(t) && hasStreet(t) && isStreetAddress(joined) ? joined : null
}

// 시, 도, 구까지만 적힌 글. 이것으로 재면 구 한가운데까지의 시간이 나와 실제와 다르다
export function isRegionOnly(text: string): boolean {
  return /^[(\d)\s]*[가-힣]+(특별시|광역시|특별자치시|특별자치도|도|시)?([\s/]+([가-힣]+(시|군|구)|전체))*$/.test(text.trim()) && REGION.test(text)
}

// 회사까지 잴 주소: 회사의 자세한 주소, 없으면 그 회사 공고의 자세한 근무지, 그것도 없으면 회사에 적힌 글(구까지만 있으면 재지 않는다)
export function commuteAddress(companyText: string | null, jobTexts: readonly string[]): string | null {
  const street = [companyText ?? '', ...jobTexts].find((t) => isStreetAddress(t))
  if (street) return withoutPostcode(street)
  return companyText && companyText.trim() !== '' && !isRegionOnly(companyText) ? withoutPostcode(companyText) : null
}

// 한도를 얼마나 넘었나에 따라 깎는 점수: 10%까지 10점, 25%까지 25점, 그보다 멀면 40점
export function commuteCut(minutes: number, max: number): number {
  if (minutes <= max) return 0
  return minutes <= max * 1.1 ? 10 : minutes <= max * 1.25 ? 25 : 40
}

const APPLIED = /^출퇴근 (\d+)분으로 한도 (\d+)분을 넘는다(?: \(실제 감점 (\d+)점\))?$/
const UNKNOWN = '출퇴근 미확인: 회사 위치를 몰라 거리를 점수에 넣지 못했다'

// 이전 감점을 한 번만 되돌리고 현재 시간과 한도로 다시 계산한다.
export function fitWithCommute<T extends Fit>(fit: T, minutes: number | null, max: number): T {
  const prev = fit.gaps.find((g) => APPLIED.test(g))?.match(APPLIED)
  // 예전 0점은 실제로 몇 점을 깎았는지 모르므로 복원하지 않는다.
  let base = fit.score
  if (prev) {
    const priorCut = commuteCut(Number(prev[1]), Number(prev[2]))
    base = fit.score === 0 ? Math.min(priorCut, Number(prev[3] ?? 0)) : Math.min(100, fit.score + priorCut)
  }
  const gaps = fit.gaps.filter((g) => g !== UNKNOWN && !APPLIED.test(g))
  const cut = minutes === null ? 0 : commuteCut(minutes, max)
  if (minutes === null) gaps.push(UNKNOWN)
  else if (cut > 0) {
    const detail = base > 0 && base <= cut ? ` (실제 감점 ${base}점)` : ''
    gaps.push(`출퇴근 ${minutes}분으로 한도 ${max}분을 넘는다${detail}`)
  }
  return { ...fit, score: Math.max(0, base - cut), gaps }
}
