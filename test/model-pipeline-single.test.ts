// 단일 작업 파이프라인 시험(docs/model-mode.md §3.7). extractText와 모델은 가짜로 바꾼다.
import { describe, expect, it, beforeEach } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { importResume, prepApplication, updateApplication, resumeImportOutput, updateApplicationOutput, prepApplicationOutput } from '../src/server/model/pipelines/single.ts'
import { runSingleTask } from '../src/server/model/run.ts'
import { jsonSchemaOf, ModelError } from '../src/server/model/client.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

let root: string
let logs: string[]
const actor = 'agent:model'

const ctx = (client: FakeModelClient): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId: null,
  actor,
  client,
  log: (text) => { logs.push(text) },
  signal: new AbortController().signal,
})

const readJson = (rel: string) => JSON.parse(readFileSync(join(root, rel), 'utf8'))
const addResume = (input: { label: string; date: string; isSource: boolean; file?: string; note?: string }) =>
  ops.addResume(root, { label: input.label, date: input.date, isSource: input.isSource, note: input.note ?? '이력서 글' },
    input.file === undefined ? null : { name: input.file, bytes: Buffer.from('임시 파일') }, actor).id

const addApp = (extra?: Record<string, unknown>) =>
  ops.addApplication(root, { companyId: 'noeul-labs', companyName: '노을랩스', title: '프론트엔드 개발자', ...extra }, actor).id

const setCareerUser = () => {
  ops.setSingle(root, 'career', { experiences: [], projects: [], education: [], certifications: [] }, actor)
  ops.setSingle(root, 'career', { experiences: [], projects: [], education: [], certifications: [] }, 'user')
}

const cvResponse = {
  career: {
    experiences: [{
      company: '노을랩스', role: '프론트엔드 개발자',
      period: { start: '2023-01', end: '2025-11' }, employment: 'full-time',
      summary: 'React 서비스 개발', achievements: ['로그인 개선'], skills: ['React'],
    }],
    projects: [], education: [], certifications: [],
  },
  me: { name: '김취업', stage: 'experienced' as const, years: 3, headline: '프론트엔드', skills: ['React', 'TypeScript'] },
}

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-single-')), 'data')
  ops.initVault(root)
  logs = []
})

describe('importResume', () => {
  it('career가 저장되고 updatedBy가 user가 아니면 덮어쓴다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    ops.setSingle(root, 'career', { experiences: [], projects: [], education: [], certifications: [] }, actor)
    const client = new FakeModelClient({ responses: [cvResponse] })
    await importResume(ctx(client), null, { extractText: async () => '이력서 글' })
    const career = readJson('profile/career.json')
    expect(career.experiences).toMatchObject([{ company: '노을랩스', role: '프론트엔드 개발자', period: { start: '2023-01', end: '2025-11' } }])
    expect(career.updatedBy).toBe(actor)
    // me도 새로 만들어진다
    const me = readJson('profile/me.json')
    expect(me).toMatchObject({ name: '김취업', stage: 'experienced', years: 3, headline: '프론트엔드', skills: ['React', 'TypeScript'] })
  })

  it('updatedBy가 user면 덮어쓰지 않고 로그에 남긴다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    setCareerUser()
    const client = new FakeModelClient({ responses: [cvResponse] })
    await importResume(ctx(client), undefined, { extractText: async () => '이력서 글' })
    expect(readJson('profile/career.json').experiences).toEqual([])
    expect(logs).toContain('사람이 고친 이력이 있어 덮어쓰지 않음')
  })

  it('target이 null이면 사람이 고친 career.json을 덮어쓰지 않는다', async () => {
    // run.ts의 import-resume은 대상이 없으면 o.target(null)을 넘긴다. 대상 없는 실행은 덮어쓰면 안 된다
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    setCareerUser()
    const client = new FakeModelClient({ responses: [cvResponse] })
    await importResume(ctx(client), null, { extractText: async () => '이력서 글' })
    expect(readJson('profile/career.json').experiences).toEqual([])
    expect(logs).toContain('사람이 고친 이력이 있어 덮어쓰지 않음')
  })

  it('runSingleTask(import-resume) target null: 사람이 고친 career.json이 그대로 남는다', async () => {
    // run.ts 는 대상이 없으면 o.target(null)을 그대로 넘긴다. 대상 없는 실행은 덮어쓰면 안 된다
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    setCareerUser()
    const client = new FakeModelClient({ responses: [cvResponse] })
    await runSingleTask(ctx(client), 'import-resume', { target: null, note: null, skills: [] })
    expect(readJson('profile/career.json').experiences).toEqual([])
    expect(logs).toContain('사람이 고친 이력이 있어 덮어쓰지 않음')
  })

  it('me가 있으면 years와 skills만 채우고 나머지는 그대로 둔다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    ops.setSingle(root, 'me', { name: '이름유지', stage: 'experienced', years: 0, headline: '기존 소개', skills: [] }, actor)
    const client = new FakeModelClient({ responses: [cvResponse] })
    await importResume(ctx(client), null, { extractText: async () => '이력서 글' })
    const me = readJson('profile/me.json')
    expect(me).toMatchObject({ name: '이름유지', stage: 'experienced', years: 3, headline: '기존 소개', skills: ['React', 'TypeScript'] })
  })

  it('isSource가 있으면 그 판을 쓴다', async () => {
    addResume({ label: '구판', date: '2026-01-01', isSource: false, file: 'old.md' })
    addResume({ label: '원천', date: '2026-06-01', isSource: true, file: 'cv.md' })
    const client = new FakeModelClient({ responses: [cvResponse] })
    let asked = ''
    await importResume(ctx(client), null, { extractText: async (file) => { asked = file; return '이력서 글' } })
    expect(asked).toContain('CV-0002/cv.md')
    expect(readJson('profile/career.json').experiences).toHaveLength(1)
  })

  it('isSource가 없으면 가장 최근 판을 쓴다', async () => {
    addResume({ label: '구판', date: '2026-01-01', isSource: false, file: 'old.md' })
    const b = addResume({ label: '최신판', date: '2026-11-01', isSource: false, file: 'new.md' })
    // 새 동작에서는 항상 기본 판이 하나 있으므로, 기본을 해제한 상태를 파일로 직접 만들어 본다
    const j1 = readJson(`resumes/CV-0001/resume.json`)
    writeFileSync(join(root, 'resumes', 'CV-0001', 'resume.json'), JSON.stringify({ ...j1, isSource: false }))
    const j2 = readJson(`resumes/CV-0002/resume.json`)
    writeFileSync(join(root, 'resumes', 'CV-0002', 'resume.json'), JSON.stringify({ ...j2, isSource: false }))
    const client = new FakeModelClient({ responses: [cvResponse] })
    let asked = ''
    await importResume(ctx(client), null, { extractText: async (file) => { asked = file; return '이력서 글' } })
    expect(asked).toContain('CV-0002/new.md')
  })

  it('target이 있으면 그 판을 쓴다', async () => {
    addResume({ label: '기본', date: '2026-01-01', isSource: true, file: 'old.md' })
    addResume({ label: '다른 판', date: '2026-06-01', isSource: false, file: 'target.md' })
    const client = new FakeModelClient({ responses: [cvResponse] })
    let asked = ''
    await importResume(ctx(client), 'CV-0002', { extractText: async (file) => { asked = file; return '이력서 글' } })
    expect(asked).toContain('CV-0002/target.md')
    expect(readJson('profile/career.json').experiences).toHaveLength(1)
  })

  it('target이 없으면 기본 판을 쓴다', async () => {
    addResume({ label: '구판', date: '2026-01-01', isSource: true, file: 'src.md' })
    const b = addResume({ label: '최신판', date: '2026-11-01', isSource: false, file: 'new.md' })
    ops.setDefaultResume(root, b, actor) // 기본 판을 최신 판으로 바꾼다
    const client = new FakeModelClient({ responses: [cvResponse] })
    let asked = ''
    await importResume(ctx(client), null, { extractText: async (file) => { asked = file; return '이력서 글' } })
    expect(asked).toContain('CV-0002/new.md')
  })

  it('target이 없는 판을 가리키면 ValidationError', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    const client = new FakeModelClient({ responses: [cvResponse] })
    await expect(importResume(ctx(client), 'CV-9999', { extractText: async () => '이력서 글' })).rejects.toThrow(ops.ValidationError)
    expect(client.calls).toHaveLength(0)
  })

  it('target이 있으면 사람이 고친 이력도 덮어쓴다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    setCareerUser()
    const client = new FakeModelClient({ responses: [cvResponse] })
    await importResume(ctx(client), 'CV-0001', { extractText: async () => '이력서 글' })
    expect(readJson('profile/career.json').experiences).toHaveLength(1)
    expect(logs).not.toContain('사람이 고친 이력이 있어 덮어쓰지 않음')
  })

  it('이력서가 없으면 ValidationError', async () => {
    const client = new FakeModelClient({ responses: [] })
    await expect(importResume(ctx(client), null, { extractText: async () => 'x' })).rejects.toThrow(ops.ValidationError)
    expect(client.calls).toHaveLength(0)
  })

  it('지원 안 되는 형식이면 ValidationError', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true, file: 'cv.pdf', note: '' })
    const client = new FakeModelClient({ responses: [] })
    await expect(importResume(ctx(client), null, { extractText: async () => null })).rejects.toSatisfy((e: unknown) => {
      expect(e).toBeInstanceOf(ops.ValidationError)
      return (e as ops.ValidationError).issues.some((i) => i.message.includes('글을 뽑지 못했습니다'))
    })
    expect(client.calls).toHaveLength(0)
  })

  it('기본 extractText가 .md 파일을 읽는다', async () => {
    const file = 'cv.md'
    addResume({ label: '기본', date: '2026-12-01', isSource: true, file })
    writeFileSync(join(root, 'resumes', 'CV-0001', file), '# 이력서\n\n노을랩스 프론트엔드', 'utf8')
    const client = new FakeModelClient({ responses: [cvResponse] })
    await importResume(ctx(client))
    expect(client.calls[0]?.user).toContain('노을랩스 프론트엔드')
  })

  it('잘못된 period 형식이면 ModelError(output)로 거절된다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    const bad = { ...cvResponse, career: { ...cvResponse.career, experiences: [{ ...cvResponse.career.experiences[0], period: { start: '2020.03', end: null } }] } }
    const client = new FakeModelClient({ responses: [bad] })
    await expect(importResume(ctx(client), null, { extractText: async () => '이력서 글' })).rejects.toThrow(ModelError)
    expect(existsSync(join(root, 'profile', 'career.json'))).toBe(false)
  })

  it('url이 http 주소가 아니면 null로 저장한다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    const withUrl = {
      ...cvResponse,
      career: { ...cvResponse.career, projects: [{ name: '사이드 프로젝트', period: null, kind: 'personal', summary: '요약', achievements: [], skills: [], url: 'ftp://example.com/x' }] },
    }
    const client = new FakeModelClient({ responses: [withUrl] })
    await importResume(ctx(client), null, { extractText: async () => '이력서 글' })
    expect(readJson('profile/career.json').projects[0].url).toBeNull()
  })

  it('me.json이 없고 이름이 null이면 me를 만들지 않고 로그에 남긴다', async () => {
    addResume({ label: '기본', date: '2026-12-01', isSource: true })
    const noName = { ...cvResponse, me: { ...cvResponse.me, name: null } }
    const client = new FakeModelClient({ responses: [noName] })
    await importResume(ctx(client), null, { extractText: async () => '이력서 글' })
    expect(existsSync(join(root, 'profile', 'me.json'))).toBe(false)
    expect(logs).toContain('이력서에 이름이 없어 내 정보를 만들지 않음')
    expect(readJson('profile/career.json').experiences).toHaveLength(1)
  })

  it('출력 스키마의 JSON Schema 변환이 던지지 않는다(공급자 strict 형식)', () => {
    expect(() => jsonSchemaOf(resumeImportOutput)).not.toThrow()
    expect(() => jsonSchemaOf(updateApplicationOutput)).not.toThrow()
    expect(() => jsonSchemaOf(prepApplicationOutput)).not.toThrow()
  })
})

describe('updateApplication', () => {
  it('stage·next·event가 저장되고 기존 events가 남으며 event.at은 서버 시각이다', async () => {
    const id = addApp()
    ops.setApplication(root, id, { events: [{ at: '2026-12-01T10:00:00+09:00', title: '지원 완료', note: '원티드', tone: 'neutral' }] }, actor)
    const client = new FakeModelClient({ responses: [{
      stage: 'interview', stageNote: '1차 면접', appliedAt: null, channel: null, contact: null, expectedSalary: null,
      next: { what: '1차 면접', due: '2026-12-12' }, clearNext: false,
      event: { title: '1차 면접 안내를 받았다', note: '12월 12일 14:00', tone: 'info' },
      result: null,
    }] })
    const before = Date.now()
    await updateApplication(ctx(client), id, '면접 잡혔어요')
    const app = readJson(`applications/${id}.json`)
    expect(app.stage).toBe('interview')
    expect(app.next).toMatchObject({ what: '1차 면접', due: '2026-12-12' })
    expect(app.events).toHaveLength(2)
    expect(app.events[0]).toMatchObject({ title: '지원 완료' })
    expect(app.events[1]).toMatchObject({ title: '1차 면접 안내를 받았다', tone: 'info' })
    const atMs = Date.parse(app.events[1].at)
    // event.at은 초 단위로 잘린 서울 시각이므로 1초 오차를 둔다
    expect(atMs).toBeGreaterThanOrEqual(before - 2000)
    expect(atMs).toBeLessThanOrEqual(Date.now() + 2000)
    expect(app.events[1].at).toMatch(/T\d{2}:\d{2}:\d{2}\+09:00$/)
  })

  it('clearNext가 true면 next를 null로 바꾼다', async () => {
    const id = addApp()
    ops.setApplication(root, id, { next: { what: '과제 제출', due: '2026-12-11' } }, actor)
    const client = new FakeModelClient({ responses: [{
      stage: null, stageNote: null, appliedAt: null, channel: null, contact: null, expectedSalary: null,
      next: null, clearNext: true,
      event: null,
      result: null,
    }] })
    await updateApplication(ctx(client), id, '과제 제출 완료')
    expect(readJson(`applications/${id}.json`).next).toBeNull()
  })

  it('잘못된 날짜 형식은 ModelError(output)로 거절된다', async () => {
    const id = addApp()
    const client = new FakeModelClient({ responses: [{
      stage: null, stageNote: null, appliedAt: '2026.12.10', channel: null, contact: null, expectedSalary: null,
      next: null, clearNext: false,
      event: null,
      result: null,
    }] })
    await expect(updateApplication(ctx(client), id, '오늘 지원했어요')).rejects.toSatisfy(
      (e: unknown) => e instanceof ModelError && e.kind === 'output',
    )
  })

  it('closed로 바뀌면 retro까지 쓰고 저장한다', async () => {
    const id = addApp()
    const client = new FakeModelClient({ responses: [
      {
        stage: 'closed', stageNote: null, appliedAt: null, channel: null, contact: null, expectedSalary: null,
        next: null, clearNext: false,
        event: { title: '탈락 안내를 받았다', note: '12월 10일 메일', tone: 'danger' },
        result: { outcome: 'rejected', at: '2026-12-10', stageReached: 'screening', reason: '서류 탈락', offer: null },
      },
      { worked: ['서류 통과'], improve: ['포트폴리오 보강'], lessons: ['맞춤 자소서 쓰기'] },
    ] })
    await updateApplication(ctx(client), id, '탈락했어요')
    const app = readJson(`applications/${id}.json`)
    expect(app.stage).toBe('closed')
    expect(app.result).toMatchObject({ outcome: 'rejected', stageReached: 'screening' })
    expect(app.retro).toEqual({ worked: ['서류 통과'], improve: ['포트폴리오 보강'], lessons: ['맞춤 자소서 쓰기'] })
    expect(client.calls.map((c) => c.schemaName)).toEqual(['update_application_output', 'retro_output'])
  })

  it('이미 retro가 있으면 회고를 다시 부르지 않는다', async () => {
    const id = addApp()
    ops.setApplication(root, id, { retro: { worked: ['기존 회고'], improve: [], lessons: [] } }, actor)
    const client = new FakeModelClient({ responses: [{
      stage: 'closed', stageNote: null, appliedAt: null, channel: null, contact: null, expectedSalary: null,
      next: null, clearNext: false,
      event: null,
      result: { outcome: 'rejected', at: '2026-12-10', stageReached: 'screening', reason: '탈락', offer: null },
    }] })
    await updateApplication(ctx(client), id, '탈락했어요')
    expect(client.calls).toHaveLength(1)
    expect(readJson(`applications/${id}.json`).retro).toMatchObject({ worked: ['기존 회고'] })
  })

  it('patch가 없어도(out.stage null) closed 라면 회고 초안을 쓴다', async () => {
    const id = addApp()
    ops.setApplication(root, id, { stage: 'closed' }, actor)
    const client = new FakeModelClient({ responses: [
      {
        stage: null, stageNote: null, appliedAt: null, channel: null, contact: null, expectedSalary: null,
        next: null, clearNext: false,
        event: null,
        result: null,
      },
      { worked: ['면접까지 갔다'], improve: [], lessons: ['질문 준비'] },
    ] })
    await updateApplication(ctx(client), id, '면접 전에 취소했어요')
    const app = readJson(`applications/${id}.json`)
    expect(app.stage).toBe('closed')
    expect(app.retro).toEqual({ worked: ['면접까지 갔다'], improve: [], lessons: ['질문 준비'] })
    expect(client.calls.map((c) => c.schemaName)).toEqual(['update_application_output', 'retro_output'])
  })
})

describe('prepApplication', () => {
  it('prep만 바뀌고 다른 칸은 그대로', async () => {
    const id = addApp({ jobId: 'J-0001' })
    ops.setApplication(root, id, { stage: 'applied', stageNote: '1차 통과', events: [{ at: '2026-12-01T10:00:00+09:00', title: '지원', note: '', tone: 'neutral' }] }, actor)
    mkdirSync(join(root, 'jobs'), { recursive: true })
    writeFileSync(join(root, 'jobs', 'J-0001.json'), JSON.stringify({
      schemaVersion: 1, createdAt: '2026-11-01T00:00:00+09:00', updatedAt: '2026-11-01T00:00:00+09:00', updatedBy: 'agent:model',
      id: 'J-0001', title: '프론트엔드 개발자', companyId: 'noeul-labs',
      sources: [{ skill: 'source-saramin', site: '사람인', url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1', postingId: '1', foundAt: '2026-11-01T00:00:00+09:00', lastSeenAt: '2026-11-01T00:00:00+09:00', open: true }],
      employmentType: 'full-time', experience: { min: 1, max: 5, any: false, newGradOk: true },
      location: { text: '판교', coords: null }, remote: 'hybrid', salaryText: null, stack: ['React'], summary: 'React 개발',
      duties: null, hiring: null, requirements: ['React 3년'], preferred: [], deadline: { date: null, rolling: true },
      triage: 'new', skipReason: null, note: '', fit: null, runId: null, possibleDuplicateOf: [], mergedInto: null,
    }), 'utf8')
    const client = new FakeModelClient({ responses: [{
      strengths: ['요건: React 3년 - 노을랩스 3년'], weaknesses: [], questions: ['팀 규모가 어떻게 되나요?'],
    }] })
    await prepApplication(ctx(client), id)
    const app = readJson(`applications/${id}.json`)
    expect(app.prep).toMatchObject({ strengths: ['요건: React 3년 - 노을랩스 3년'], weaknesses: [], questions: ['팀 규모가 어떻게 되나요?'] })
    expect(Date.parse(app.prep.at)).toBeGreaterThanOrEqual(Date.now() - 60_000)
    // 다른 칸은 그대로
    expect(app.stage).toBe('applied')
    expect(app.stageNote).toBe('1차 통과')
    expect(app.events).toHaveLength(1)
    expect(app.retro).toBeNull()
  })
})