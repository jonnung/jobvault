// 상태 낱말과 색의 대응표. 화면은 이 표로만 상태를 그린다
export type Tone = 'success' | 'info' | 'warning' | 'danger' | 'neutral'

export const triageLabel = { new: '분류 전', interested: '관심', later: '보류', skipped: '제외' } as const

export const stageLabel = {
  preparing: '준비 중',
  applied: '지원함',
  screening: '서류 심사',
  assignment: '과제',
  interview: '면접',
  offer: '오퍼',
  closed: '끝남',
} as const

export const stageTone: Record<keyof typeof stageLabel, Tone> = {
  preparing: 'neutral',
  applied: 'neutral',
  screening: 'neutral',
  assignment: 'info',
  interview: 'info',
  offer: 'success',
  closed: 'neutral',
}

export const outcomeLabel = {
  rejected: '탈락',
  withdrawn: '지원 철회',
  'offer-accepted': '오퍼 수락',
  'offer-declined': '오퍼 거절',
  'no-response': '답 없음',
} as const

export const outcomeTone: Record<keyof typeof outcomeLabel, Tone> = {
  rejected: 'danger',
  withdrawn: 'neutral',
  'offer-accepted': 'success',
  'offer-declined': 'neutral',
  'no-response': 'neutral',
}

export const verdictLabel = { good: '좋음', ok: '보통', weak: '약함', unknown: '정보 없음' } as const
// 판단마다 어울리는 낱말이 다르다: 평판은 아쉬움, 성장성은 낮음, 복지는 부족
export type VerdictKind = 'growth' | 'reputation' | 'benefits'
export const verdictWords: Record<VerdictKind, Record<'good' | 'ok' | 'weak', string>> = {
  growth: { good: '높음', ok: '보통', weak: '낮음' },
  reputation: { good: '좋음', ok: '보통', weak: '아쉬움' },
  benefits: { good: '좋음', ok: '보통', weak: '부족' },
}
export const verdictText = (kind: VerdictKind, v: keyof typeof verdictLabel) => (v === 'unknown' ? verdictLabel.unknown : verdictWords[kind][v])
export const verdictTone: Record<keyof typeof verdictLabel, Tone> = { good: 'success', ok: 'warning', weak: 'danger', unknown: 'neutral' }

export const remoteLabel = { none: '출근', hybrid: '일부 재택', remote: '원격 근무', unknown: '—' } as const
export const employmentLabel = { 'full-time': '정규직', contract: '계약직', intern: '인턴', 'part-time': '파트타임', freelance: '프리랜서', unknown: '—' } as const

export const runStatusLabel = { running: '찾는 중', done: '끝남', failed: '실패', 'check-failed': '검사 실패', stopped: '멈춤' } as const
export const runStatusTone: Record<keyof typeof runStatusLabel, Tone> = { running: 'info', done: 'success', failed: 'danger', 'check-failed': 'danger', stopped: 'neutral' }

export const collectionLabel: Record<string, string> = {
  jobs: '공고',
  companies: '회사',
  applications: '지원',
  runs: '실행 기록',
  resumes: '이력서',
  singles: '설정',
}

export function actorLabel(by: string | null): string {
  if (!by) return '누군가'
  if (by === 'user') return '내가'
  if (by === 'system') return 'jobvault가'
  if (by === 'agent:claude-code') return 'Claude Code가'
  if (by === 'agent:codex') return 'Codex가'
  if (by === 'agent:model') return 'AI 모델이'
  return '에이전트가'
}

// 받침에 맞는 조사: josa('공고', '을', '를') → '공고를'
export function josa(word: string, withBatchim: string, without: string): string {
  const last = word.trim().at(-1) ?? ''
  const code = last.charCodeAt(0) - 0xac00
  const batchim = code >= 0 && code <= 11171 ? code % 28 !== 0 : false
  return word + (batchim ? withBatchim : without)
}

export { fitLevel } from '../../shared/fit.ts'
