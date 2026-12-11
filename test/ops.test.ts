import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { check } from '../src/core/check.ts'

let root: string
const by = 'agent:test'
const read = (rel: string) => JSON.parse(readFileSync(join(root, rel), 'utf8'))

const wanted = (n: number, title = '프론트엔드 개발자') => ({
  title,
  companyId: 'noeul-labs',
  companyName: '노을랩스',
  source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${n}` },
})

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-')), 'data')
  ops.initVault(root)
})

describe('addJob: 같은 공고 알아보기', () => {
  it('처음 보는 공고는 새로 만들고 회사도 만든다', () => {
    expect(ops.addJob(root, wanted(1), by)).toEqual({ action: 'created', id: 'J-0001' })
    expect(read('companies/noeul-labs.json').name).toBe('노을랩스')
    expect(read('jobs/J-0001.json').triage).toBe('new')
  })

  it('같은 원문 주소면 이미 있는 공고로 보고 새로 만들지 않는다', () => {
    ops.addJob(root, wanted(1), by)
    const again = { ...wanted(1), source: { ...wanted(1).source, url: 'https://wanted.co.kr/wd/1/?utm_source=x' } }
    expect(ops.addJob(root, again, by)).toEqual({ action: 'seen', id: 'J-0001' })
    expect(read('jobs/J-0001.json').sources).toHaveLength(1)
  })

  it('다른 사이트의 같은 회사, 같은 직무명은 출처만 더한다', () => {
    ops.addJob(root, wanted(1, '[경력] 프론트엔드 개발자 (React)'), by)
    const r = ops.addJob(root, { title: '프론트엔드 개발자', companyId: 'noeul-labs', source: { skill: 'source-groupby', site: '그룹바이', url: 'https://groupby.kr/positions/9' } }, by)
    expect(r).toEqual({ action: 'source-added', id: 'J-0001' })
    expect(read('jobs/J-0001.json').sources.map((s: { site: string }) => s.site)).toEqual(['원티드', '그룹바이'])
  })

  it('직무명이 비슷하기만 하면 새로 만들고 중복 후보로 적는다', () => {
    ops.addJob(root, wanted(1, '프론트엔드 개발자'), by)
    const r = ops.addJob(root, { title: 'Frontend Engineer', companyId: 'noeul-labs', source: { skill: 'source-saramin', site: '사람인', url: 'https://saramin.co.kr/x?rec_idx=1' } }, by)
    expect(r).toEqual({ action: 'created-possible-duplicate', id: 'J-0002', duplicates: ['J-0001'] })
  })

  it('회사가 없고 이름도 없으면 쓰지 않는다', () => {
    const { companyName: _n, ...noName } = wanted(1)
    expect(() => ops.addJob(root, { ...noName, companyId: 'ghost' }, by)).toThrow(ops.ValidationError)
  })

  it('규격에 없는 필드를 주면 쓰지 않는다', () => {
    expect(() => ops.addJob(root, { ...wanted(1), salary: 5000 }, by)).toThrow(ops.ValidationError)
  })
})

describe('mergeJobs', () => {
  it('출처, 판단, 메모를 합치고 흡수된 공고는 mergedInto만 남긴다. 지원 기록도 옮긴다', () => {
    ops.addJob(root, wanted(1, '프론트엔드 개발자'), by)
    ops.addJob(root, { title: 'Frontend Engineer', companyId: 'noeul-labs', source: { skill: 'source-saramin', site: '사람인', url: 'https://saramin.co.kr/x?rec_idx=1' } }, by)
    ops.setJob(root, 'J-0002', { triage: 'interested', note: '사람인 쪽 메모' }, by)
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: 'Frontend Engineer', jobId: 'J-0002' }, by)
    ops.mergeJobs(root, 'J-0001', 'J-0002', by)
    const keep = read('jobs/J-0001.json')
    expect(keep.sources).toHaveLength(2)
    expect(keep.triage).toBe('interested')
    expect(keep.note).toBe('사람인 쪽 메모')
    expect(read('jobs/J-0002.json').mergedInto).toBe('J-0001')
    expect(read(`applications/${id}.json`).jobId).toBe('J-0001')
    expect(check(root).issues.filter((i) => i.level === 'error')).toEqual([])
  })
})

describe('check', () => {
  it('정상 데이터는 통과한다', () => {
    ops.addJob(root, wanted(1), by)
    expect(check(root).issues).toEqual([])
  })

  it('정해진 자리가 아닌 파일, 깨진 JSON, 파일 이름과 다른 id를 잡는다', () => {
    ops.addJob(root, wanted(1), by)
    writeFileSync(join(root, 'memo.txt'), 'x')
    writeFileSync(join(root, 'jobs/J-0005.json'), '{"a": ')
    const j = read('jobs/J-0001.json')
    writeFileSync(join(root, 'jobs/J-0007.json'), JSON.stringify(j))
    const msgs = check(root).issues.map((i) => `${i.file}:${i.message}`)
    expect(msgs.some((m) => m.startsWith('memo.txt:정해진 자리가 아닌'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('jobs/J-0005.json:JSON 문법'))).toBe(true)
    expect(msgs.some((m) => m.startsWith('jobs/J-0007.json:파일 이름'))).toBe(true)
  })

  it('에이전트가 직접 쓴 틀린 값(점수 범위, 근거 없는 적합도)을 잡는다', () => {
    ops.addJob(root, wanted(1), by)
    const j = read('jobs/J-0001.json')
    writeFileSync(join(root, 'jobs/J-0001.json'), JSON.stringify({ ...j, fit: { score: 130, reasons: [], gaps: [], scoredAt: j.createdAt } }))
    const paths = check(root).issues.map((i) => i.path)
    expect(paths).toContain('fit.score')
    expect(paths).toContain('fit.reasons')
  })

  it('없는 회사를 가리키는 공고, 두 공고에 같은 원문 주소를 잡는다', () => {
    ops.addJob(root, wanted(1), by)
    ops.addJob(root, wanted(2, '백엔드 개발자'), by)
    const j2 = read('jobs/J-0002.json')
    writeFileSync(join(root, 'jobs/J-0002.json'), JSON.stringify({ ...j2, companyId: 'ghost', sources: read('jobs/J-0001.json').sources }))
    const msgs = check(root).issues.map((i) => i.message)
    expect(msgs.some((m) => m.includes('회사 ghost'))).toBe(true)
    expect(msgs.some((m) => m.includes('같은 원문 주소가 공고 J-0001'))).toBe(true)
  })

  it('지원 상태 규칙: 끝났는데 결과가 없거나, 지원했는데 지원일이 없으면 오류', () => {
    ops.addJob(root, wanted(1), by)
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: '프론트엔드 개발자' }, by)
    expect(() => ops.setApplication(root, id, { stage: 'applied' }, by)).not.toThrow() // 규격 자체는 맞다
    const msgs = check(root).issues.map((i) => i.message)
    expect(msgs).toContain('지원한 뒤 단계인데 지원일이 없습니다')
    ops.setApplication(root, id, { stage: 'closed', appliedAt: '2026-12-01' }, by)
    expect(check(root).issues.map((i) => i.message)).toContain('끝난 지원인데 결과가 없습니다')
  })

  it('판단을 내린 회사 평가에 출처가 없으면 쓰지 않는다', () => {
    ops.upsertCompany(root, { id: 'soop-medi', name: '숲메디' }, by)
    expect(() => ops.upsertCompany(root, {
      id: 'soop-medi', name: '숲메디',
      verdicts: { growth: { value: 'good', why: '투자 유치', sourceUrls: [] }, reputation: { value: 'unknown', why: '', sourceUrls: [] }, benefits: { value: 'unknown', why: '', sourceUrls: [] } },
    }, by)).toThrow(ops.ValidationError)
  })

  it('낸 서류 사본이 폴더에 없으면 오류, 있으면 통과', () => {
    ops.addJob(root, wanted(1), by)
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: '프론트엔드 개발자' }, by)
    ops.setApplication(root, id, { stage: 'applied', appliedAt: '2026-12-01', documents: [{ kind: 'resume', label: '기본 이력서', resumeId: null, file: 'resume.pdf', submittedAt: '2026-12-01' }] }, by)
    expect(check(root).issues.map((i) => i.path)).toContain('documents.0.file')
    mkdirSync(join(root, 'applications', id), { recursive: true })
    writeFileSync(join(root, 'applications', id, 'resume.pdf'), 'pdf')
    expect(check(root).issues).toEqual([])
  })
})

describe('check: 이력서', () => {
  it('이력서 resume.json도 규격 검사를 받고, 지원 기록이 가리키면 연결된다', () => {
    mkdirSync(join(root, 'resumes', 'CV-0001'), { recursive: true })
    writeFileSync(join(root, 'resumes', 'CV-0001', 'cv.pdf'), 'pdf')
    writeFileSync(join(root, 'resumes', 'CV-0001', 'resume.json'), JSON.stringify({ id: 'CV-0001' }))
    expect(check(root).issues.some((i) => i.file === 'resumes/CV-0001/resume.json')).toBe(true)
    const t = '2026-12-05T09:00:00+09:00'
    writeFileSync(join(root, 'resumes', 'CV-0001', 'resume.json'), JSON.stringify({ schemaVersion: 1, createdAt: t, updatedAt: t, updatedBy: 'user', id: 'CV-0001', label: '기본', date: '2026-12-01', isSource: true, file: 'cv.pdf', note: '' }))
    ops.addJob(root, wanted(1), by)
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: 'x', documents: [{ kind: 'resume', label: '기본', resumeId: 'CV-0001', file: null, submittedAt: '2026-12-01' }] }, by)
    expect(check(root).issues.filter((i) => i.level === 'error' && i.file === `applications/${id}.json`)).toEqual([])
  })
})

describe('run', () => {
  it('시작, 단계, 끝을 기록한다', () => {
    const { id } = ops.startRun(root, { mode: 'interactive', agent: 'claude-code', task: 'find-jobs', skills: ['source-wanted'] }, by)
    ops.stepRun(root, id, { skill: 'source-wanted', status: 'done', added: 3 }, by)
    ops.finishRun(root, id, 'done', [], by)
    const run = read(`runs/${id}.json`)
    expect(run.status).toBe('done')
    expect(run.steps[0]).toMatchObject({ skill: 'source-wanted', status: 'done', added: 3 })
  })
})

describe('finishRun: 이력서 가져오기 검증', () => {
  it('import-resume 실행을 done으로 닫으려 했지만 이력이 그대로면 failed로 남긴다', () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'import-resume', skills: [] }, by)
    ops.finishRun(root, id, 'done', [], by)
    const run = read(`runs/${id}.json`)
    expect(run.status).toBe('failed')
    expect(run.errors.some((e: string) => e.includes('이력을 저장하지 못했습니다'))).toBe(true)
  })

  it('실행 시작 뒤에 career.json이 바뀌었으면 done으로 닫는다', () => {
    // setSingle 은 실행 전에 쓰고, finishRun 검사 전에 다시 쓴다: updatedAt 은 실행 id와 같은 초라
    // '>' 비교가 동률을 놓친다(새로 쓴 파일이 검사보다 먼저 읽히면 실패한다)
    ops.setSingle(root, 'career', { experiences: [], projects: [], education: [], certifications: [] }, by)
    const { id } = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'import-resume', skills: [] }, by)
    ops.setSingle(root, 'career', { experiences: [{ company: '노을랩스', role: '프론트엔드 개발자', period: { start: '2023-01', end: null }, employment: 'full-time', summary: 'React 서비스 개발', achievements: [], skills: [] }], projects: [], education: [], certifications: [] }, by)
    ops.finishRun(root, id, 'done', [], by)
    const run = read(`runs/${id}.json`)
    expect(run.status).toBe('done')
    expect(run.errors).toEqual([])
  })

  it('다른 작업은 이력 검증을 거치지 않는다', () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'find-jobs', skills: ['source-wanted'] }, by)
    ops.finishRun(root, id, 'done', [], by)
    const run = read(`runs/${id}.json`)
    expect(run.status).toBe('done')
  })
})

describe('주요 업무(duties)와 전형(hiring)', () => {
  it('새로 더한 공고는 주요 업무와 전형을 갖고, 칸이 생기기 전 공고(null)는 공고 업데이트가 다시 읽어 채운다', async () => {
    const { computeTodo } = await import('../src/core/todo.ts')
    ops.addJob(root, { ...wanted(1), duties: ['디자인 시스템 개발'], hiring: { steps: ['서류 전형', '과제 전형', '면접'], notes: [] } }, by)
    ops.addJob(root, wanted(2, '백엔드 개발자'), by)
    const path = join(root, 'jobs', 'J-0002.json')
    const old = JSON.parse(readFileSync(path, 'utf8'))
    delete old.duties
    delete old.hiring
    writeFileSync(path, JSON.stringify(old))
    expect(JSON.parse(readFileSync(join(root, 'jobs', 'J-0001.json'), 'utf8')).duties).toEqual(['디자인 시스템 개발'])
    const todo = computeTodo(root, process.cwd(), 'update-jobs')
    expect(todo.reread).toEqual([{ id: 'J-0002', title: '백엔드 개발자', fields: ['주요 업무', '전형'] }])
    ops.rereadJob(root, 'J-0002', {}, by)
    expect(JSON.parse(readFileSync(path, 'utf8')).duties).toEqual([])
    expect(JSON.parse(readFileSync(path, 'utf8')).hiring).toEqual({ steps: [], notes: [] })
    expect(JSON.parse(readFileSync(join(root, 'jobs', 'J-0001.json'), 'utf8')).hiring.steps).toEqual(['서류 전형', '과제 전형', '면접'])
    expect(computeTodo(root, process.cwd(), 'update-jobs').reread).toEqual([])
  })
})

describe('UP 표시의 첫 기준', () => {
  it('대기열의 상세로 더한 공고는 첫 지문이 남아, 첫 공고 업데이트에서 바뀐 곳을 알아본다', async () => {
    const { writeInbox } = await import('../src/core/inbox.ts')
    const { fingerprint } = await import('../src/core/refresh.ts')
    const input = wanted(1)
    const detail = { ok: true, title: input.title, mainTasks: '화면 개발', requirements: '경력 3년' }
    writeInbox(root, 'source-wanted-1.json', { skill: 'source-wanted', site: '원티드', collectedAt: '2026-12-05T10:00:00+09:00', listItem: { url: input.source.url, title: input.title }, detail })
    ops.addJob(root, input, by)
    const src = JSON.parse(readFileSync(join(root, 'jobs', 'J-0001.json'), 'utf8')).sources[0]
    expect(src.fingerprint).toBe(fingerprint(detail))
    const res = ops.applyCheck(root, 'J-0001', { url: input.source.url, fingerprint: fingerprint({ ...detail, mainTasks: '화면과 API 개발' }), open: true, deadline: null }, by)
    expect(res.first).toBe(false)
    expect(res.changed).toEqual(['주요 업무'])
  })
})

describe('한 번에 30건', () => {
  it('공고 찾기는 대기열을 실행당 상한(기본 30)건까지만 판단하고, 회사 조사는 적합도 55 이상 공고의 회사만 한다', async () => {
    const { computeTodo } = await import('../src/core/todo.ts')
    const { writeInbox } = await import('../src/core/inbox.ts')
    for (let i = 1; i <= 35; i++) {
      writeInbox(root, `source-wanted-${1000 + i}.json`, { skill: 'source-wanted', site: '원티드', collectedAt: '2026-12-05T10:00:00+09:00', listItem: { url: `https://www.wanted.co.kr/wd/${1000 + i}`, title: `공고 ${i}` }, detail: {} })
    }
    expect(computeTodo(root, process.cwd(), 'find-jobs').judge).toHaveLength(30)

    ops.setSourceEnabled(root, 'company-public', true, by)
    const { id: runId } = ops.startRun(root, { task: 'find-jobs', mode: 'button', agent: 'claude-code', skills: [] }, by)
    ops.addJob(root, { ...wanted(1), companyId: 'hi-co', companyName: '높은회사', runId }, by)
    ops.addJob(root, { ...wanted(2, '다른 직무'), companyId: 'lo-co', companyName: '낮은회사', runId }, by)
    ops.setJob(root, 'J-0001', { fit: { score: 70, reasons: ['맞음'], gaps: [], scoredAt: '2026-12-05T10:00:00+09:00' } }, by)
    ops.setJob(root, 'J-0002', { fit: { score: 40, reasons: ['안 맞음'], gaps: [], scoredAt: '2026-12-05T10:00:00+09:00' } }, by)
    const ids = new Set(computeTodo(root, process.cwd(), 'find-jobs', { runId }).companies.map((c) => c.id))
    expect(ids.has('hi-co')).toBe(true)
    expect(ids.has('lo-co')).toBe(false)
  })
})

describe('낸 이력서', () => {
  it('처음 지원함이 될 때 올린 판이 하나뿐이면 그 판을 붙이고, 여럿이면 붙이지 않는다', () => {
    const cv = ops.addResume(root, { label: '기본 이력서', date: '2026-12-01', isSource: true, note: '' }, { name: 'cv.pdf', bytes: new Uint8Array([1, 2]) }, by)
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: '하나뿐' }, by)
    ops.setApplication(root, id, { stage: 'applied', appliedAt: '2026-12-06' }, by)
    const a = JSON.parse(readFileSync(join(root, 'applications', `${id}.json`), 'utf8'))
    expect(a.documents).toMatchObject([{ kind: 'resume', resumeId: cv.id, submittedAt: '2026-12-06' }])

    ops.addResume(root, { label: '맞춤 판', date: '2026-12-02', isSource: false, note: '' }, null, by)
    const two = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: '둘' }, by)
    ops.setApplication(root, two.id, { stage: 'applied', appliedAt: '2026-12-06' }, by)
    expect(JSON.parse(readFileSync(join(root, 'applications', `${two.id}.json`), 'utf8')).documents).toEqual([])
  })

  it('잘못 붙인 서류를 빼면 목록에서 빠지고 사본은 _removed 로 옮겨진다', () => {
    const cv = ops.addResume(root, { label: '기본 이력서', date: '2026-12-01', isSource: true, note: '' }, { name: 'cv.pdf', bytes: new Uint8Array([1]) }, by)
    const { id } = ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: 'x' }, by)
    ops.attachResume(root, id, cv.id, '2026-12-06', by)
    const before = JSON.parse(readFileSync(join(root, 'applications', `${id}.json`), 'utf8'))
    ops.removeAppDocument(root, id, 0, by)
    const after = JSON.parse(readFileSync(join(root, 'applications', `${id}.json`), 'utf8'))
    expect(after.documents).toEqual([])
    expect(after.events.at(-1).title).toContain('뺐다')
    expect(existsSync(join(root, 'applications', id, before.documents[0].file))).toBe(false)
    expect(readdirSync(join(root, 'applications', id, '_removed'))).toHaveLength(1)
    expect(() => ops.removeAppDocument(root, id, 0, by)).toThrow()
    expect(check(root).issues.filter((i) => i.level === 'error' && i.file.includes('_removed'))).toEqual([])
  })
})

describe('기본 이력서', () => {
  it('setDefaultResume이 기본 판을 하나로 만들고 다른 판은 풀린다', () => {
    const a = ops.addResume(root, { label: '첫 판', date: '2026-12-01', isSource: true, note: '' }, null, by)
    const b = ops.addResume(root, { label: '둘째 판', date: '2026-12-02', isSource: false, note: '' }, null, by)
    expect(read(`resumes/${b.id}/resume.json`).isSource).toBe(false)
    ops.setDefaultResume(root, b.id, by)
    expect(read(`resumes/${b.id}/resume.json`).isSource).toBe(true)
    expect(read(`resumes/${a.id}/resume.json`).isSource).toBe(false)
    expect(() => ops.setDefaultResume(root, 'CV-9999', by)).toThrow(ops.ValidationError)
  })

  it('addResume: 첫 판은 고르지 않아도 기본이 되고, 기본으로 올리면 다른 판이 풀린다', () => {
    const a = ops.addResume(root, { label: '첫 판', date: '2026-12-01', isSource: false, note: '' }, null, by)
    expect(read(`resumes/${a.id}/resume.json`).isSource).toBe(true)
    const b = ops.addResume(root, { label: '둘째 판', date: '2026-12-02', isSource: false, note: '' }, null, by)
    const c = ops.addResume(root, { label: '셋째 판', date: '2026-12-03', isSource: true, note: '' }, null, by)
    expect(read(`resumes/${a.id}/resume.json`).isSource).toBe(false)
    expect(read(`resumes/${b.id}/resume.json`).isSource).toBe(false)
    expect(read(`resumes/${c.id}/resume.json`).isSource).toBe(true)
  })

  it('기본 판이 둘 이상이면 check가 오류를 낸다', () => {
    const a = ops.addResume(root, { label: '첫 판', date: '2026-12-01', isSource: true, note: '' }, null, by)
    const b = ops.addResume(root, { label: '둘째 판', date: '2026-12-02', isSource: false, note: '' }, null, by)
    // addResume이 첫 판을 자동으로 기본으로 만들었으니, 파일을 직접 고쳐 둘 다 기본이 된 상태를 만든다
    const j1 = read(`resumes/${a.id}/resume.json`)
    writeFileSync(join(root, `resumes/${a.id}/resume.json`), JSON.stringify({ ...j1, isSource: true }))
    const j2 = read(`resumes/${b.id}/resume.json`)
    writeFileSync(join(root, `resumes/${b.id}/resume.json`), JSON.stringify({ ...j2, isSource: true }))
    const issues = check(root).issues.filter((i) => i.message === '기본 이력서가 둘 이상입니다')
    expect(issues).toHaveLength(1)
    expect(issues[0]?.level).toBe('error')
  })

  it('setDefaultResume이 이미 기본인 판을 고르면 다른 판에 남은 기본도 정리된다', () => {
    const a = ops.addResume(root, { label: '첫 판', date: '2026-12-01', isSource: true, note: '' }, null, by)
    const b = ops.addResume(root, { label: '둘째 판', date: '2026-12-02', isSource: true, note: '' }, null, by)
    // addResume이 기본을 정리했으니 파일로 직접 고쳐 둘 다 기본이 된 상태를 만든다
    const j2 = read(`resumes/${b.id}/resume.json`)
    writeFileSync(join(root, `resumes/${b.id}/resume.json`), JSON.stringify({ ...j2, isSource: true }))
    ops.setDefaultResume(root, a.id, by)
    expect(read(`resumes/${b.id}/resume.json`).isSource).toBe(false)
    expect(read(`resumes/${a.id}/resume.json`).isSource).toBe(true)
  })
})

describe('적합도 scoredAt은 서버가 찍는다', () => {
  const oldFit = { score: 70, reasons: ['예전에 매김'], gaps: [], scoredAt: '2020-01-01T00:00:00+09:00' }

  it('새 공고에 들어온 scoredAt은 무시하고 지금 시각으로 찍는다', () => {
    const before = Date.now()
    const id = ops.addJob(root, { ...wanted(9), fit: oldFit }, by).id
    const fit = read(`jobs/${id}.json`).fit
    expect(fit.score).toBe(70)
    expect(Date.parse(fit.scoredAt)).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000)
    expect(fit.scoredAt).not.toBe(oldFit.scoredAt)
  })

  it('scoredAt을 빼고 보내도 저장된다(서버가 찍는다)', () => {
    const id = ops.addJob(root, wanted(11), by).id
    ops.setJob(root, id, { fit: { score: 70, reasons: ['근거'], gaps: [] } }, by)
    const fit = read(`jobs/${id}.json`).fit
    expect(fit.score).toBe(70)
    expect(typeof fit.scoredAt).toBe('string')
  })

  it('fit을 다시 저장하면 같은 점수라도 지금 시각으로 찍는다(보내온 scoredAt은 무시한다)', () => {
    const id = ops.addJob(root, wanted(10), by).id
    const path = `jobs/${id}.json`
    const job = read(path)
    writeFileSync(join(root, path), JSON.stringify({ ...job, fit: oldFit }, null, 2) + '\n')

    // 화면이 공고 전체를 다시 보내거나 같은 점수로 다시 매겨도, 저장한 시각이 곧 「지금 매긴 것」이다
    const before = Date.now()
    ops.setJob(root, id, { fit: { ...oldFit, scoredAt: '2000-01-01T00:00:00+09:00' } }, by)
    const fit = read(path).fit
    expect(fit.score).toBe(70)
    expect(fit.scoredAt).not.toBe(oldFit.scoredAt)
    expect(Date.parse(fit.scoredAt)).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000)
  })
})
