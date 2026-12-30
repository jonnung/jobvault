// 같은 공고를 알아보기 위한 정규화

const TRACKING = /^(utm_.*|ref|referer|referrer|source|src|fbclid|gclid|igshid|mc_.*|trk|from|share|_ga)$/i

// 주소: 스킴과 호스트 소문자, www 제거, 추적용 쿼리와 # 제거, 끝 슬래시 제거, 쿼리는 이름순
export function normalizeUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return raw.trim()
  }
  const host = u.host.toLowerCase().replace(/^www\./, '')
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING.test(k))
    .sort(([a], [b]) => a.localeCompare(b))
  const query = params.length > 0 ? '?' + params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : ''
  const path = u.pathname.replace(/\/+$/, '') || '/'
  return `${host}${path}${query}`
}

// 직무명: 괄호와 대괄호 안, 흔한 머리말과 꼬리말, 띄어쓰기와 기호를 걷어 낸다.
// 연차와 고용 형태 낱말도 걷어 내지만, 같은 공고인지 정할 때는 아래 levelTags로 따로 견준다.
// 영문 줄임말(sr, jr)과 짧은 한글(리드, 미드)은 낱말 경계를 두어 SRE, DSR, 그리드가 잘리지 않게 한다
const NOISE = /(경력|신입|채용|모집|정규직|계약직|인턴십?|파트타임|아르바이트|급구|우대|무관|공고|주니어|시니어|테크\s*리드|(?<![가-힣])(미드|미들|리드)급?|[0-9]+\s*년\s*차?\s*(이상|이하)?|~|\b(years?|senior|junior|lead|staff|principal|intern(ship)?|contract(or)?|part[\s-]?time|full[\s-]?time|new\s*grad|entry[\s-]?level|mid[\s-]?level|sr\b\.?|jr\b\.?)\b)/gi

// 흔한 줄임말을 풀어 둔다(SWE → software engineer)
const expand = (raw: string) => raw.toLowerCase().replace(/\bswe\b/g, 'software engineer')

export function normalizeTitle(raw: string): string {
  return expand(raw)
    .replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】|<[^>]*>/g, ' ')
    .replace(NOISE, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

// 같은 뜻의 직무 낱말을 하나로 모은다(영문, 한글, 줄임말)
const SYNONYMS: [RegExp, string][] = [
  [/^(frontend|front|fe|프론트엔드|프론트|프런트엔드|프런트)$/, 'frontend'],
  [/^(backend|back|be|백엔드|백앤드|서버)$/, 'backend'],
  [/^(fullstack|풀스택)$/, 'fullstack'],
  [/^(engineer|developer|dev|개발자|엔지니어|개발)$/, 'developer'],
  [/^(ios|아이오에스)$/, 'ios'],
  [/^(android|안드로이드)$/, 'android'],
  [/^(data|데이터)$/, 'data'],
  [/^(ml|머신러닝|machinelearning)$/, 'ml'],
  [/^(devops|데브옵스)$/, 'devops'],
  [/^(designer|디자이너)$/, 'designer'],
  [/^(product|프로덕트)$/, 'product'],
]

// 직군을 나타내는 흔한 낱말
const GENERIC = new Set(['frontend', 'backend', 'fullstack', 'developer', 'ios', 'android', 'data', 'ml', 'devops', 'designer', 'product', 'web', '웹', 'software', '소프트웨어', 'application', '앱', 'app'])

function canonical(token: string): string {
  for (const [re, to] of SYNONYMS) if (re.test(token)) return to
  return token
}

export function titleTokens(raw: string): Set<string> {
  const cleaned = expand(raw)
    .replace(/front[\s-]+end/g, 'frontend')
    .replace(/back[\s-]+end/g, 'backend')
    .replace(/full[\s-]+stack/g, 'fullstack')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(NOISE, ' ')
  return new Set(cleaned.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1).map(canonical))
}

// 괄호 안의 꾸밈말: 팀 이름(「[운영솔루션실]」), 직군(「(Frontend Based)」) 등. 회사 이름과 흔한 머리말은 뺀다
export function titleQualifiers(raw: string, companyName = ''): Set<string> {
  const company = companyName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const out = new Set<string>()
  for (const m of expand(raw).matchAll(/\[([^\]]*)\]|\(([^)]*)\)|【([^】]*)】|<([^>]*)>/g)) {
    const q = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').replace(NOISE, ' ').replace(/[^\p{L}\p{N}]+/gu, '')
    if (/^[\p{N}차명]*$/u.test(q)) continue // 경력 연차(「3~5년차」)나 인원만 남은 것
    if (company && (company.includes(q) || q.includes(company))) continue
    out.add(q)
  }
  return out
}

// 꾸밈말이 서로 어긋나는가. 한쪽에만 있거나 한쪽이 다른 쪽을 다 품으면 어긋나지 않는다(사이트마다 머리말을 붙이기도 빼기도 한다)
function qualifiersConflict(a: string, b: string, companyName: string): boolean {
  const qa = titleQualifiers(a, companyName)
  const qb = titleQualifiers(b, companyName)
  if (qa.size === 0 || qb.size === 0) return false
  const sub = (x: Set<string>, y: Set<string>) => [...x].every((t) => y.has(t))
  return !sub(qa, qb) && !sub(qb, qa)
}

// 연차 등급과 고용 형태 낱말. 괄호 안팎을 가리지 않고 제목 전체에서 찾는다.
// 숫자 연차 범위(「3~5년차」, 「5년 이상」)와 「경력」 머리말은 사이트마다 붙이기도 빼기도 해서 견주지 않는다
const GRADE: [RegExp, string][] = [
  [/시니어|(?<![a-z])(senior|sr)(?![a-z])/i, 'senior'],
  [/주니어|(?<![a-z])(junior|jr)(?![a-z])/i, 'junior'],
  [/신입|(?<![a-z])(new\s*grad|entry[\s-]?level)(?![a-z])/i, 'newgrad'],
  [/테크\s*리드|(?<![가-힣])리드(급)?(?![가-힣])|(?<![a-z])lead(?![a-z])/i, 'lead'],
  [/(?<![가-힣])(미드|미들)(급)?(?![가-힣])|(?<![a-z])mid[\s-]?level(?![a-z])/i, 'mid'],
  [/(?<![a-z])staff(?![a-z])/i, 'staff'],
  [/(?<![a-z])principal(?![a-z])/i, 'principal'],
]
const EMPLOYMENT: [RegExp, string][] = [
  [/인턴|(?<![a-z])intern(ship)?(?![a-z])/i, 'intern'],
  [/계약직|파견|(?<![a-z])contract(or)?(?![a-z])/i, 'contract'],
  [/파트타임|아르바이트|(?<![a-z])part[\s-]?time(?![a-z])/i, 'part-time'],
]

// 제목에 적힌 연차 등급과 고용 형태. 고용 형태를 적지 않았으면 정규직으로 본다(「정규직 전환형 인턴」은 인턴)
export function levelTags(raw: string): string {
  const t = expand(raw)
  const grade = GRADE.filter(([re]) => re.test(t)).map(([, tag]) => tag)
  const employment = EMPLOYMENT.filter(([re]) => re.test(t)).map(([, tag]) => tag)
  return [...grade, ...(employment.length > 0 ? employment : ['full-time'])].sort().join(' ')
}

// 같은 공고로 보고 바로 합쳐도 되는가: 직무명이 같고, 괄호 안 팀이나 직군이 어긋나지 않고, 연차 등급과 고용 형태가 같다.
// 「[운영솔루션실]Product Engineer」와 「[탐색플랫폼실]Product Engineer」는 다른 공고다.
// 「시니어 백엔드 개발자」와 「백엔드 개발자」도 다른 공고로 두고, 비슷한 공고(similarTitles)로만 올린다
export function sameTitle(a: string, b: string, companyName = ''): boolean {
  return normalizeTitle(a) === normalizeTitle(b) && levelTags(a) === levelTags(b) && !qualifiersConflict(a, b, companyName)
}

// 두 직무명이 비슷한가: 정규화한 글자가 한쪽에 다 들어가거나, 낱말이 절반 넘게 겹친다
export function similarTitles(a: string, b: string, companyName = ''): boolean {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (na.length === 0 || nb.length === 0) return false
  if (qualifiersConflict(a, b, companyName)) return false
  // 한쪽은 직무명을 괄호에 넣고 앞에 홍보 문구를 단 경우(「5번째 팀원을 찾습니다(Product Engineer)」)
  if (titleQualifiers(a, companyName).has(nb) || titleQualifiers(b, companyName).has(na)) return true
  if (na === nb) return true
  if (na.includes(nb) || nb.includes(na)) return true
  const ta = titleTokens(a)
  const tb = titleTokens(b)
  if (ta.size === 0 || tb.size === 0) return false
  // 직군 낱말(frontend, developer 등)만 겹치는 것은 비슷하다고 보지 않는다.
  // 「커머스 프론트엔드」와 「풀필먼트 프론트엔드」는 다른 공고다
  const da = [...ta].filter((t) => !GENERIC.has(t))
  const db = [...tb].filter((t) => !GENERIC.has(t))
  if (da.length > 0 && db.length > 0) {
    const inter = da.filter((t) => db.includes(t)).length
    return inter / new Set([...da, ...db]).size >= 0.5
  }
  // 한쪽이라도 직군 낱말뿐이면 직군 낱말이 같을 때만 비슷하다
  const ga = [...ta].filter((t) => GENERIC.has(t)).sort().join(' ')
  const gb = [...tb].filter((t) => GENERIC.has(t)).sort().join(' ')
  return da.length + db.length <= 1 && ga === gb && ga.length > 0
}
