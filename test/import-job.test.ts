import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ops from '../src/core/ops.ts'
import { createApp } from '../src/server/app.ts'
import { Vault } from '../src/server/vault.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import { refreshTargets } from '../src/core/refreshTargets.ts'

const url = 'https://samyangroundsquare.ninehire.site/job_posting/5DDr5MYn'
const tracked = url + '?utm_source=hermes'
// 실제 페이지의 __NEXT_DATA__ 중 상세 등록에 필요한 필드만 유지한다.
const recruitment = {
  addressKey: '5DDr5MYn', externalTitle: '[삼양식품]  IT팀 Back-end', companyName: '삼양라운드스퀘어',
  affiliation: { title: '삼양식품' }, career: { type: 'experienced', range: { over: 7, below: 0 } },
  employmentType: ['full_time'], jobLocations: [{ placeName: '삼양식품 월곡사옥' }],
  deadlineType: 'until_filled', endAt: null, applicantLoginType: 'required',
}
const content = `<p>입사 시 함께 진행할 업무예요!🚩</p><li>사내 업무 시스템 백엔드 설계 및 개발</li>
<p>이런 분과 함께하고 싶어요!🙌</p><li>백엔드 개발 경력 7년 이상이신 분</li>
<p>이런 경험을 우대해요!⭐</p><li>컨테이너 환경(Docker, Kubernetes) 운용 경험이 있으신 분</li>
<p>📢지원 전형 절차</p><p>서류 심사</p>`
function html(body = content, fields: object = recruitment) {
  const props = { pageProps: { recruitment: fields, jobPosting: { content: body } } }
  return `<a>로그인</a><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props }).replaceAll('<', '\\u003c')}</script>`
}
const send = vi.fn(async (): Promise<{ status: number; html: string; location?: string }> => ({ status: 200, html: html() }))
const resolve = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }])
vi.mock('../src/server/fetchPosting.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../src/server/fetchPosting.ts')>()
  return { ...real, fetchPosting: (value: string) => real.fetchPosting(value, send, resolve) }
})
let client: FakeModelClient
vi.mock('../src/server/model/factory.ts', () => ({
  MODEL_ACTOR: 'agent:model', openModel: () => ({ client, cfg: client.config }),
}))
let root: string
let app: ReturnType<typeof createApp>
const read = (path: string) => JSON.parse(readFileSync(join(root, path + '.json'), 'utf8'))
const fit = { score: 10, reasons: ['요구 경력 7년'], gaps: [] }
const verdict = { value: 'unknown', why: '', sourceUrls: [] }
const merge = {
  summary: '조사 요약', industry: [], size: { employees: null, asOf: null }, funding: null, founded: null,
  addressText: null, homepage: null, verdicts: { growth: verdict, reputation: verdict, benefits: verdict },
  benefits: [], pros: [], cons: [], askInInterview: [], newSources: [],
}
beforeEach(() => {
  vi.clearAllMocks()
  root = mkdtempSync(join(tmpdir(), 'jv-import-'))
  ops.initVault(root)
  ops.setSingle(root, 'settings', {
    defaultAgent: 'model', browser: 'ego-lite', mapSite: 'naver', theme: 'system', notify: false,
    model: { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', model: 'fake', maxConcurrent: null,
      maxInflightTokens: null, requestsPerMinute: null, timeoutSec: null },
  }, 'user')
  ops.setSourceEnabled(root, 'company-public', true, 'user')
  client = new FakeModelClient({ responses: [fit, { status: 'ok', note: '조사 결과' }, merge],
    webResearch: async () => ({ text: '조사 결과', urls: [] }) })
  app = createApp(new Vault(root), { webDir: root, repoRoot: process.cwd(), version: 'test' })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
async function submit(body: object) {
  const response = await app.request('/api/runs', { method: 'POST',
    headers: { host: 'localhost', 'x-jobvault': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'import-job', ...body }) })
  const result = await response.json() as { id: string | null; jobId: string; created: boolean; code?: string }
  if (result.id) await vi.waitFor(() => expect(read('runs/' + result.id).status).not.toBe('running'))
  return result
}

it.each([[url, tracked], [tracked, url]])('첫 등록 %s 후 분류와 지원 기록 보존', async (first, second) => {
  const r = await submit({ url: first })
  expect(r).toMatchObject({ created: true, jobId: 'J-0001', detail: '#/jobs/J-0001', companyName: '삼양식품' })
  const job = read('jobs/J-0001')
  expect(job).toMatchObject({
    title: '[삼양식품] IT팀 Back-end', triage: 'new', location: { text: '삼양식품 월곡사옥' },
    duties: ['사내 업무 시스템 백엔드 설계 및 개발'], requirements: ['백엔드 개발 경력 7년 이상이신 분'],
    preferred: ['컨테이너 환경(Docker, Kubernetes) 운용 경험이 있으신 분'], fit,
    employmentType: 'full-time', experience: { min: 7, max: null }, deadline: { date: null, rolling: true },
    sources: [{ url: first }],
  })
  expect(read('companies/' + job.companyId).summary).toBe('조사 요약')
  expect(refreshTargets(root).targets).toHaveLength(0)
  expect(existsSync(join(root, 'applications'))).toBe(false)
  ops.setJob(root, r.jobId, { triage: 'later' }, 'user')
  const application = ops.addApplication(root, { jobId: r.jobId, title: job.title, companyId: job.companyId }, 'user')
  expect(await submit({ url: second })).toMatchObject({ created: false, jobId: r.jobId, id: null })
  expect(read('applications/' + application.id).jobId).toBe(r.jobId)
  expect(ops.loadJobs(root).map(j => j.triage)).toEqual(['later'])
  expect(client.calls).toHaveLength(3)
})

it('평가 실패 뒤 원문과 회사 조사를 다시 읽지 않는다', async () => {
  client = new FakeModelClient({ responses: [new Error('평가 오류'), { status: 'ok', note: '메모' }, merge, fit],
    webResearch: async () => ({ text: '자료', urls: [] }) })
  const r = await submit({ url })
  expect(read('runs/' + r.id).status).toBe('failed')
  expect(read('jobs/J-0001').fit).toBeNull()
  expect(await submit({ retryJobId: r.jobId })).toMatchObject({ skills: ['job-fit'] })
  expect(ops.loadJobs(root)).toMatchObject([{ fit }])
  expect(send).toHaveBeenCalledTimes(1)
  expect(existsSync(join(root, 'applications'))).toBe(false)
})

it('로그인, 빈 본문, 미지원 및 사설망 이동은 저장 전에 거절한다', async () => {
  send.mockResolvedValueOnce({ status: 200, html: '<input type=password>' })
  expect(await submit({ url })).toMatchObject({ code: 'login-required' })
  for (const doc of [html('<p>&nbsp;</p>'), html(content, { externalTitle: '제목' }), html(content, { companyName: '회사' })]) {
    send.mockResolvedValueOnce({ status: 200, html: doc })
    expect(await submit({ url })).toMatchObject({ code: 'unreadable' })
  }
  send.mockResolvedValueOnce({ status: 200, html: '<html><body></body></html>' })
  expect(await submit({ url: 'https://example.org/jobs' })).toMatchObject({ code: 'unreadable' })
  expect(await submit({ url: 'http://127.0.0.1' })).toMatchObject({ code: 'blocked' })
  send.mockResolvedValueOnce({ status: 302, location: 'http://169.254.169.254/', html: '' })
  expect(await submit({ url })).toMatchObject({ code: 'blocked' })
  send.mockResolvedValueOnce({ status: 302, location: url + '/', html: '' })
  resolve.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }]).mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }])
  expect(await submit({ url })).toMatchObject({ code: 'blocked' })
  expect(send).toHaveBeenCalledTimes(7)
  expect(ops.loadJobs(root)).toEqual([])
  expect(existsSync(join(root, 'companies'))).toBe(false)
})

it('회사 판정 합치기 실패는 저장한 메모만 다시 사용한다', async () => {
  client = new FakeModelClient({ responses: [fit, { status: 'ok', note: '메모' }, new Error('합치기 실패'), merge],
    webResearch: async () => ({ text: '자료', urls: [] }) })
  const r = await submit({ url })
  expect(read('runs/' + r.id).status).toBe('failed')
  const retry = await submit({ retryJobId: r.jobId })
  expect(retry).toMatchObject({ skills: ['company-merge'] })
  expect(read('runs/' + retry.id).status).toBe('done')
  expect(read('companies/' + read('jobs/J-0001').companyId).summary).toBe('조사 요약')
  expect(await submit({ retryJobId: r.jobId })).toMatchObject({ id: null })
  expect(client.calls).toHaveLength(4)
})

it('자동 수집한 회사의 별칭과 유효한 조사 결과를 재사용하고 같은 직무에 출처만 붙인다', async () => {
  ops.upsertCompany(root, { id: 'samyang', name: '삼양식품 주식회사', aliases: ['삼양식품'] }, 'user')
  ops.setCompanyResearch(root, 'samyang', 'company-public', { status: 'ok', note: '기존 조사' }, 'user')
  const existing = ops.addJob(root, { title: '[삼양식품] IT팀 Back-end', companyId: 'samyang',
    source: { skill: 'source-wanted', site: '원티드', url: 'https://www.wanted.co.kr/wd/123' } }, 'user')
  expect(await submit({ url })).toMatchObject({ jobId: existing.id, created: false, action: 'source-added', skills: ['job-fit'] })
  expect(ops.loadJobs(root)[0]?.sources).toHaveLength(2)
  expect(client.calls).toHaveLength(1)
})

it('최소 필드로 등록하면 적히지 않은 값은 비워 두고 스크립트는 읽지 않는다', async () => {
  send.mockResolvedValueOnce({ status: 200, html: html('<p>주요 업무</p><p>서비스 운영</p><script>throw Error()</script>',
    { companyName: '테스트', title: '운영' }) })
  await submit({ url })
  expect(ops.loadJobs(root)).toMatchObject([{ duties: ['서비스 운영'], requirements: [], preferred: [],
    location: { text: '' }, employmentType: 'unknown', experience: { min: null, max: null },
    deadline: { date: null, rolling: false } }])
})

it('회사 조사만 실패하면 낮은 적합도를 유지하고 해당 소스만 재시도한다', async () => {
  client = new FakeModelClient({ responses: [fit, new Error('조사 실패'), { status: 'ok', note: '메모' }, merge],
    webResearch: async () => ({ text: '자료', urls: [] }) })
  const r = await submit({ url })
  expect(read('runs/' + r.id).status).toBe('failed')
  expect(await submit({ retryJobId: r.jobId })).toMatchObject({ skills: ['company-public'] })
  expect(client.calls.filter(x => x.schemaName === 'fit_output')).toHaveLength(1)
  expect(ops.loadJobs(root)).toMatchObject([{ triage: 'new', fit }])
  expect(read('companies/' + read('jobs/J-0001').companyId).summary).toBe('조사 요약')
})

const rallit = 'https://www.rallit.com/positions/10164/ax-manager-6%EB%85%84%EC%B0%A8-%EC%9D%B4%EC%83%81'
it('랠릿의 textContent JSON-LD와 본문을 함께 읽고 추천 공고는 제외한다', async () => {
  const data = {
    '@type': 'JobPosting', title: 'AX Manager (6년차 이상)', hiringOrganization: { name: '와드(캐치테이블)' },
    description: '<p>1. AI 생산성 측정 체계 설계 · 운영</p>',
    jobLocation: { address: { streetAddress: '경기도 성남시 분당구 대왕판교로 660 유스페이스1 A동 605호' } },
    validThrough: '9999-12-3125340218200000000:00', employmentType: { code: 'MACHINE_LEARNING' },
  }
  const page = `<script type="application/ld+json" textContent="${JSON.stringify(data).replaceAll('"', '&quot;')}"></script>
    <h2>주요업무</h2><p>1. AI 생산성 측정 체계 설계 · 운영</p>
    <h2>자격요건</h2><p>유관 경력 6년 이상</p><p>[기술 스택]</p><p>Python</p>
    <h2>우대사항</h2><p>AI 활용도·생산성 지표를 정의하고 대시보드로 구축해 보신 분</p>
    <h2>혜택 및 복지</h2><div>마감일채용 시 마감</div>
    <h3>비슷한 채용 공고</h3><div>경력 4년 이상</div>`
  send.mockResolvedValueOnce({ status: 200, html: page }).mockResolvedValueOnce({ status: 200, html: page })
  const r = await submit({ url: rallit })
  expect(r).toMatchObject({ created: true, title: data.title, companyName: data.hiringOrganization.name })
  expect(await submit({ url: rallit + '?utm_source=chat' })).toMatchObject({ created: false, jobId: r.jobId })
  expect(ops.loadJobs(root)).toMatchObject([{
    sources: [{ skill: 'source-url', site: '랠릿', url: rallit }], triage: 'new', employmentType: 'unknown',
    location: { text: data.jobLocation.address.streetAddress }, deadline: { date: null, rolling: true },
    experience: { min: 6, max: null }, requirements: ['유관 경력 6년 이상'],
    preferred: ['AI 활용도·생산성 지표를 정의하고 대시보드로 구축해 보신 분'], duties: ['1. AI 생산성 측정 체계 설계 · 운영'],
  }])
  expect(refreshTargets(root).targets).toHaveLength(0)
})

const plainPage = '<h1>테스트 회사</h1><p>서버 엔지니어</p><p>주문 처리 서버 개발과 운영을 담당합니다.</p><script>evil()</script>'
const extracted = {
  companyName: '테스트 회사', title: '서버 엔지니어', summary: '주문 처리 서버 개발과 운영을 담당합니다.',
  duties: ['주문 처리 서버 개발'], requirements: [], preferred: [], stack: [], salaryText: null,
  location: { text: '' }, remote: 'unknown', employmentType: 'unknown', hiring: null,
  deadline: { rolling: false, date: null }, experience: { min: null, max: null, newGradOk: false, any: false },
}

it('공개 사이트 간 이동 후 일반 본문만 AI에 보내고 원래 주소와 근거를 저장한다', async () => {
  const input = 'http://jobs.example.org/open?id=45'
  send.mockResolvedValueOnce({ status: 301, location: 'https://careers.example.com/45', html: '' })
    .mockResolvedValueOnce({ status: 200, html: plainPage })
  client = new FakeModelClient({ responses: [{ kind: 'job', job: extracted }, fit] })
  expect(await submit({ url: input })).toMatchObject({ created: true, title: extracted.title })
  expect(client.calls[0]?.schemaName).toBe('posting')
  expect(client.calls[0]?.user).not.toContain('evil')
  expect(ops.loadJobs(root)).toMatchObject([{ fit, sources: [{ url: input }] }])
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledTimes(2)
})

it('일반 사이트의 로그인, 차단, 복수 공고, 근거 없는 모델 출력은 저장하지 않는다', async () => {
  const input = { url: 'https://jobs.example.com/45' }
  client = new FakeModelClient({ responses: [{ kind: 'job', job: { ...extracted, companyName: '없는회사' } }] })
  send.mockResolvedValueOnce({ status: 200, html: '<input type=password>' })
    .mockResolvedValueOnce({ status: 403, html: '' })
    .mockResolvedValueOnce({ status: 200, html: '<script type="application/ld+json">[{"@type":"JobPosting"},{"@type":"JobPosting"}]</script>' })
    .mockResolvedValueOnce({ status: 200, html: plainPage })
  for (const code of ['login-required', 'access-denied', 'unsupported', 'unreadable']) {
    expect(await submit(input)).toMatchObject({ code })
  }
  expect(client.calls).toHaveLength(1)
  expect(ops.loadJobs(root)).toEqual([])
})

it('사설 주소·자격 증명·DNS 혼합 응답·경유지 재검사', async () => {
  for (const target of ['http://[::1]/', 'https://[::ffff:127.0.0.1]/', 'http://127.1/', 'http://10.0.0.1',
    'file:///etc/hosts', 'https://user:password@example.org/', 'http://localhost/']) {
    expect(await submit({ url: target })).toMatchObject({ code: 'blocked' })
  }
  expect(send).not.toHaveBeenCalled()
  resolve.mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }, { address: 'fd00::1', family: 6 }])
  expect(await submit({ url: rallit })).toMatchObject({ code: 'blocked' })
  send.mockResolvedValueOnce({ status: 302, location: 'https://jobs.example.org/', html: '' })
    .mockResolvedValueOnce({ status: 307, location: 'http://192.168.1.1/', html: '' })
  expect(await submit({ url: rallit })).toMatchObject({ code: 'blocked' })
  expect(send).toHaveBeenCalledTimes(2)
  expect(ops.loadJobs(root)).toEqual([])
})
