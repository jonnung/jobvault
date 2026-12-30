// 공고 최신화: 사이트 상세 스크립트의 결과(사이트마다 모양이 다르다)를 비교 가능한 꼴로 바꾼다.
// - 지문: 바뀔 수 있는 칸마다 짧은 해시. 지난번과 다른 칸을 한글 이름으로 알려 준다
// - 마감 여부와 마감일: 사이트마다 자리가 정해져 있어 기계로 읽는다
import { createHash } from 'node:crypto'
import { fullAddress } from '../shared/commute.ts'

// 비교하지 않는 칸: 주소, 번호, 성공 표시, 게시일(다시 올리면 바뀐다), 이미지 수
const IGNORE = new Set(['ok', 'url', 'postingId', 'id', 'datePosted', 'bodyImages', 'companyUrl', 'badges', 'tags', 'headhunting'])

// 결과의 칸 이름(사이트마다 다름) → 화면에 보일 이름
const LABELS: [RegExp, string][] = [
  [/^(title)$/, '제목'],
  [/^(company|companyName)$/, '회사'],
  [/^(experience|experienceText|경력|채용형태)$/, '경력'],
  [/^(deadline|validThrough|마감일|접수기간|period)$/, '마감일'],
  [/^(stack|스킬|기술스택)$/, '기술'],
  [/^(requirements|자격요건)$/, '자격 요건'],
  [/^(preferred|우대사항)$/, '우대 사항'],
  [/^(salaryText|급여)$/, '연봉'],
  [/^(locationText|address|location|근무지역|지역)$/, '근무지'],
  [/^(employmentType|employmentText|employmentHints|근무형태)$/, '고용 형태'],
  [/^(remoteHints|notes)$/, '근무 방식'],
  [/^(closed)$/, '마감 여부'],
  [/^(mainTasks|주요업무|담당업무|업무내용)$/, '주요 업무'],
  [/^(hiringText|hiringHints|채용절차|전형절차)$/, '전형'],
  [/^(body|summary|position|모집직무|직무)$/, '본문'],
]
// 상세 스크립트가 처음부터 내지 않고 나중에 더한 칸(2026-12 전형)
const LATER_FIELDS = new Set(['hiringText', 'hiringHints'])

export function labelOf(key: string): string {
  return LABELS.find(([re]) => re.test(key))?.[1] ?? '기타'
}

const h = (v: unknown) => createHash('sha1').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 8)

// 결과를 한 겹 펼쳐 칸 이름 → 값으로. fields, sections, posting 처럼 묶인 칸은 안쪽 칸을 쓴다
function flatten(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(detail)) {
    if (IGNORE.has(k)) continue
    if (v && typeof v === 'object' && !Array.isArray(v) && ['fields', 'sections', 'posting'].includes(k)) {
      for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) if (!IGNORE.has(k2)) out[k2] = v2
    } else {
      out[k] = v
    }
  }
  return out
}

// 지문: 「칸이름=해시」를 ; 로 이은 글. 칸 이름 순으로 정렬해 같은 내용이면 같은 글이 나온다
export function fingerprint(detail: Record<string, unknown>): string {
  const flat = flatten(detail)
  return Object.keys(flat).sort().map((k) => `${k}=${h(flat[k])}`).join(';')
}

// 두 지문에서 바뀐 칸을 화면 이름으로(중복 없이, 정해진 순서로)
export function changedLabels(prev: string, next: string): string[] {
  const parse = (f: string) => new Map(f.split(';').filter(Boolean).map((p) => p.split('=') as [string, string]))
  const a = parse(prev)
  const b = parse(next)
  const keys = new Set([...a.keys(), ...b.keys()])
  const labels = new Set<string>()
  for (const k of keys) {
    if (!a.has(k) && LATER_FIELDS.has(k)) continue // 상세 스크립트가 나중에 내기 시작한 칸. 공고가 바뀐 것이 아니다
    if (a.get(k) !== b.get(k)) labels.add(labelOf(k))
  }
  const order = LABELS.map(([, l]) => l).concat('기타')
  return [...labels].sort((x, y) => order.indexOf(x) - order.indexOf(y))
}

// 마감일을 YYYY-MM-DD로. 「2026.12.19 23:59」, 「2026-12-07T15:00」, 「2026.12.04 ~ 2026.12.18」 같은 꼴을 읽는다
function toIsoDate(text: string): string | null {
  const all = [...text.matchAll(/(20\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})/g)]
  const m = all.at(-1) // 기간이면 끝 날짜
  if (!m) return null
  return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`
}

export type Deadline = { date: string | null; rolling: boolean }

// 상세 결과에서 마감일을 찾는다. 모르면 null(기존 값을 그대로 둔다)
export function deadlineOf(detail: Record<string, unknown>): Deadline | null {
  const d = detail.deadline
  if (d && typeof d === 'object' && 'rolling' in (d as object)) {
    const dd = d as { date?: string | null; rolling?: boolean }
    return { date: dd.date ?? null, rolling: Boolean(dd.rolling) }
  }
  const flat = flatten(detail)
  for (const k of ['deadline', 'validThrough', '마감일', '접수기간']) {
    const v = flat[k]
    if (typeof v === 'string' && v.trim()) {
      if (/상시|채용\s*시/.test(v)) return { date: null, rolling: true }
      const iso = toIsoDate(v)
      if (iso) return { date: iso, rolling: false }
    }
  }
  return null
}

// 상세 결과에 있는 근무지 주소. 사이트마다 맨 위나 posting 안에 있고, 채용 페이지는 location에 적는다. 구까지만 있으면 null
export function addressOf(detail: Record<string, unknown>): string | null {
  const flat = flatten(detail)
  const region = [flat.locationText, flat['근무지역'], flat['지역']].find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? null
  for (const k of ['address', 'location', '근무지주소', '근무지역']) {
    const v = flat[k]
    const full = typeof v === 'string' ? fullAddress(v, region) : null
    if (full) return full
  }
  return null
}

// 마감됐나: 사이트가 마감이라고 했거나, 마감일이 오늘보다 앞이다
export function isClosed(detail: Record<string, unknown>, today = new Date().toISOString().slice(0, 10)): boolean {
  if (detail.closed === true) return true
  const dl = deadlineOf(detail)
  return Boolean(dl?.date && dl.date < today)
}
