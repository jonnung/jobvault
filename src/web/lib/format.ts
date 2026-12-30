// 날짜와 숫자는 이 함수들로만 만든다. 꼴: 12-05 09:12, 연도가 필요하면 2026-12-05

const pad = (n: number) => String(n).padStart(2, '0')

export function monthDay(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(5, 10)
}

export function monthDayTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function relative(ms: number, now = Date.now()): string {
  const s = Math.round((now - ms) / 1000)
  if (s < 10) return '방금'
  if (s < 60) return `${s}초 전`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}분 전`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}시간 전`
  return `${Math.round(h / 24)}일 전`
}

export function relativeIso(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—'
  const t = Date.parse(iso)
  return Number.isNaN(t) ? iso : relative(t, now)
}

export function todayIso(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

// 오늘부터 며칠 남았나(지난 날이면 음수)
export function daysUntil(date: string, from = todayIso()): number {
  return Math.round((Date.parse(date) - Date.parse(from)) / 86_400_000)
}

const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']
export function longToday(): string {
  const d = new Date()
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${WEEKDAYS[d.getDay()]}요일`
}

export function experienceText(e: { min: number | null; max: number | null; any: boolean; newGradOk: boolean }): string {
  if (e.any) return '경력 무관'
  if (e.min === 0 && e.max === 0) return '신입'
  if (e.min !== null && e.max !== null) return `${e.min}~${e.max}년`
  if (e.min !== null) return `${e.min}년 이상`
  if (e.max !== null) return `${e.max}년 이하`
  return e.newGradOk ? '신입 가능' : '—'
}

export function number(n: number): string {
  return n.toLocaleString('ko-KR')
}
