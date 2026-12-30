// 조사가 끝났을 때 보낼 알림 문장과 macOS 알림 명령. 보내는 일은 src/server/notifier.ts가 한다

// 적합도가 이 점수 이상이면 「잘 맞는 것」으로 센다
export const GOOD_FIT_SCORE = 75

export type RunSummary = { added: number; good: number; updated: number }
export type NotifyJob = { runId: string | null; fit: { score: number } | null }

type CountStep = { phase?: string | null; added: number; updated: number }

// collect는 대기열에 넣은 수다. judge가 없던 구형 기록만 단계 없는 수를 쓴다.
export function registeredJobs(steps: CountStep[]): number {
  const judged = steps.filter(s => s.phase === 'judge')
  const registrations = judged.length ? judged : steps.filter(s => s.phase == null)
  return registrations.reduce((n, s) => n + s.added, 0)
}

export function summarizeRun(jobs: NotifyJob[], runId: string, steps: CountStep[]): RunSummary {
  const mine = jobs.filter((j) => j.runId === runId)
  return {
    added: Math.max(mine.length, registeredJobs(steps)),
    good: mine.filter((j) => (j.fit?.score ?? -1) >= GOOD_FIT_SCORE).length,
    updated: steps.reduce((n, x) => n + x.updated, 0),
  }
}

// status: done = 끝남, failed = 끝나지 못함, check-failed = 끝났지만 이번 실행이 남긴 기록에 고칠 것이 있음(실행 전부터 있던 오류는 세지 않는다)
export function notificationText(task: string, status: 'done' | 'failed' | 'check-failed', sum: RunSummary, newIssues = 0): string | null {
  if (task === 'import-job') return status === 'done' ? 'URL 공고 후속 작업을 마쳤습니다' : '공고는 저장됐습니다. 상세에서 미완료 작업을 다시 시도하세요.'
  if (task !== 'find-jobs' && task !== 'update-jobs') return null
  const fix = status === 'check-failed' ? `. 이번 실행이 남긴 기록에 고칠 것 ${newIssues}건` : ''
  if (task === 'find-jobs') {
    if (status === 'failed') return '공고 찾기가 끝나지 못했습니다'
    return `새 공고 ${sum.added}건, 잘 맞는 것 ${sum.good}건${fix}`
  }
  if (status === 'failed') return '공고 업데이트가 끝나지 못했습니다'
  return (sum.updated > 0 ? `공고 업데이트가 끝났습니다. 바뀐 공고 ${sum.updated}건` : '공고 업데이트가 끝났습니다') + fix
}

// AppleScript 문자열 글자 하나로: 역슬래시와 큰따옴표를 이스케이프하고 줄바꿈은 공백으로
export function appleScriptString(text: string): string {
  return `"${text.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function notifyArgs(body: string): string[] {
  return ['-e', `display notification ${appleScriptString(body)} with title "구직관리"`]
}
