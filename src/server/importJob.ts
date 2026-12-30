import { readdirSync, existsSync } from 'node:fs'
import { z } from 'zod'
import * as ops from '../core/ops.ts'
import { abs, readJson } from '../core/store.ts'
import { needResearch } from '../core/todo.ts'
import * as s from '../shared/schema/index.ts'
import { findCompanyByName, newCompanyId } from './model/companies.ts'
import { PostingError } from './fetchPosting.ts'
import { readPosting } from './posting.ts'
import { detectBrowser, enabledSkills, startAgentRun } from './runner.ts'

export const importRequest = z.union([
  z.strictObject({ task: z.literal('import-job'), url: z.string().trim().min(1).max(2048) }),
  z.strictObject({ task: z.literal('import-job'), retryJobId: s.jobId }),
])

// 합치기만 실패했으면 이미 읽어 둔 회사 메모로 다시 판정한다.
function mergePending(root: string, id: string) {
  const dir = abs(root, 'runs')
  if (!existsSync(dir)) return false
  const files = readdirSync(dir).filter(f => /^RUN-.*\.json$/.test(f))
  // 같은 초의 실행에는 -2, -3 등이 붙는다. 확장자를 빼고 번호순으로 비교한다.
  files.sort((a, b) => b.slice(0, -5).localeCompare(a.slice(0, -5), undefined, { numeric: true }))
  for (const file of files) {
    const run = s.run.safeParse(readJson(abs(root, 'runs/' + file)))
    if (run.success && run.data.importJobId === id) {
      const step = run.data.steps.find(x => x.skill === 'company-merge')
      if (step) return step.status !== 'done'
    }
  }
  return false
}

export async function importJob(root: string, repoRoot: string, input: z.infer<typeof importRequest>) {
  let result: ops.AddJobResult
  if ('url' in input) {
    const posting = await readPosting(root, input.url)
    const companyId = findCompanyByName(root, posting.companyName) ?? newCompanyId(root, null, posting.companyName)
    result = ops.addJob(root, { ...posting, companyId }, 'user')
  } else {
    result = { id: input.retryJobId, action: 'seen' }
  }
  const path = abs(root, 'jobs/' + result.id + '.json')
  const job = existsSync(path) ? s.job.parse(readJson(path)) : null
  if (!job || job.mergedInto) {
    throw new PostingError('missing', 'URL로 등록한 공고를 찾지 못했습니다.')
  }
  const card = {
    jobId: job.id, created: result.action.startsWith('created'), action: result.action,
    title: job.title, companyId: job.companyId, location: job.location.text, deadline: job.deadline,
    detail: '#/jobs/' + job.id,
  }
  const company = s.company.parse(readJson(abs(root, 'companies/' + job.companyId + '.json')))
  const saved = { ...card, companyName: company.name }
  try {
    const enabled = enabledSkills(root, repoRoot, 'company')
    const needed = enabled.filter(({ name }) =>
      needResearch(company, name, true, Date.now()) || company.research[name]?.status === 'failed')
    const missingBrowser = needed.some(x => x.needs.includes('browser')) && !detectBrowser(true).installed
    const skills = needed.filter(x => !missingBrowser || !x.needs.includes('browser')).map(x => x.name)
    if (!saved.created && mergePending(root, job.id)) skills.push('company-merge')
    if (!job.fit) skills.unshift('job-fit')
    const warning = missingBrowser ? '일부 회사 조사에 ego lite가 필요합니다. 설치 후 다시 시도해 주세요.'
      : enabled.length ? null : '켜 둔 회사 조사 소스가 없습니다.'
    const run = skills.length ? startAgentRun({ root, repoRoot, task: 'import-job', target: job.id, skills }) : null
    return { ...saved, id: run?.id ?? null, agent: run?.agent, skills, warning }
  } catch (e) {
    return { ...saved, id: null, warning: '공고는 저장됐습니다. 평가·조사를 다시 시도해 주세요. ' + (e instanceof Error ? e.message : '') }
  }
}
