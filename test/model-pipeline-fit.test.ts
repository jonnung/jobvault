import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { scoreFit, fitOutput } from '../src/server/model/pipelines/fit.ts'
import { jsonSchemaOf } from '../src/server/model/client.ts'
import { skillSection, COMMON_RULES } from '../src/server/model/prompts.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

let root: string
const actor = 'agent:model'

const ctx = (client: FakeModelClient): StageCtx => ({
  root,
  repoRoot: process.cwd(),
  runId: null,
  actor,
  client,
  log: () => {},
  signal: new AbortController().signal,
})

const readJob = (id: string) => JSON.parse(readFileSync(join(root, 'jobs', `${id}.json`), 'utf8'))

const addJob = () =>
  ops.addJob(
    root,
    {
      title: '프론트엔드 개발자',
      companyId: 'noeul-labs',
      companyName: '노을랩스',
      source: { skill: 'source-saramin', site: '사람인', url: 'https://www.saramin.co.kr/zf_user/jobs/view/job-id/1001' },
      summary: 'React 기반 서비스 개발',
      requirements: ['React 3년 이상'],
    },
    actor,
  ).id

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-fit-')), 'data')
  ops.initVault(root)
})

describe('scoreFit', () => {
  it('점수를 저장하고 scoredAt은 서버 시각이다', async () => {
    const id = addJob()
    const before = new Date().toISOString()
    const client = new FakeModelClient({ responses: [{ score: 82, reasons: ['React 경력이 맞음'], gaps: ['리더십 경험 부족'] }] })
    expect(await scoreFit(ctx(client), id)).toBe('scored')
    const fit = readJob(id).fit
    expect(fit).toMatchObject({ score: 82, reasons: ['React 경력이 맞음'], gaps: ['리더십 경험 부족'] })
    expect(Date.parse(fit.scoredAt)).toBeGreaterThanOrEqual(Math.floor(Date.parse(before) / 1000) * 1000)
  })

  it('score가 null이면 쓰지 않고 skipped', async () => {
    const id = addJob()
    const client = new FakeModelClient({ responses: [{ score: null, reasons: [], gaps: ['공고 정보가 너무 적음'] }] })
    expect(await scoreFit(ctx(client), id)).toBe('skipped')
    expect(readJob(id).fit).toBeNull()
  })

  it('점수가 있는데 reasons가 비면 ModelError output(refine)', async () => {
    const id = addJob()
    const client = new FakeModelClient({ responses: [{ score: 70, reasons: [], gaps: [] }] })
    await expect(scoreFit(ctx(client), id)).rejects.toMatchObject({ name: 'ModelError', kind: 'output' })
    expect(readJob(id).fit).toBeNull()
  })

  it('system 에 COMMON_RULES와 job-fit 구획이 들어가고, user 에 프로필과 공고가 들어간다', async () => {
    const id = addJob()
    ops.setSingle(root, 'me', { name: '김테스트', stage: 'experienced', years: 5, headline: '프론트엔드', skills: ['React'] }, actor)
    const client = new FakeModelClient({ responses: [{ score: 60, reasons: ['관련 경험 있음'], gaps: [] }] })
    await scoreFit(ctx(client), id)
    const call = client.calls[0]!
    expect(call.system).toContain(skillSection(process.cwd(), 'job-fit', '읽는 것'))
    expect(call.system).toContain(skillSection(process.cwd(), 'job-fit', '점수 기준'))
    expect(call.system).toContain(skillSection(process.cwd(), 'job-fit', '쓰는 법'))
    // user: 프로필과 공고 내용, 기록용(meta) 칸은 빼고
    expect(call.user).toContain('김테스트')
    expect(call.user).toContain('프론트엔드 개발자')
    // 공고 부분만 meta(schemaVersion 등)가 빠진다. 프로필 파일(me)은 그대로 담긴다
    const jobPart = call.user.slice(call.user.indexOf('### 공고'))
    expect(jobPart).not.toContain('schemaVersion')
    expect(jobPart).not.toContain('updatedAt')
    expect(call.user.length).toBeLessThanOrEqual(30_000 + 20)
  })

  it('career가 길어도 user 에 공고 제목이 들어간다(부분별 clip)', async () => {
    const id = addJob()
    const longCareer = {
      education: [],
      experiences: Array.from({ length: 200 }, (_, i) => ({
        company: `회사${i}`,
        role: '프론트엔드 개발자',
        period: { start: '2020-01', end: '2020-06' },
        employment: 'full-time',
        summary: '很长的履历介绍'.repeat(50),
        achievements: [],
        skills: ['React'],
      })),
      projects: [],
      certifications: [],
    }
    ops.setSingle(root, 'career', longCareer, actor)
    const client = new FakeModelClient({ responses: [{ score: 55, reasons: ['가능'], gaps: [] }] })
    await scoreFit(ctx(client), id)
    const call = client.calls[0]!
    expect(call.user).toContain('프론트엔드 개발자') // 공고 제목
    expect(call.user).toContain('### 공고')
    expect(call.user.length).toBeLessThanOrEqual(30_000 + 60)
  })

  it('출력 스키마의 JSON Schema 변환이 던지지 않는다(공급자 strict 형식)', () => {
    expect(() => jsonSchemaOf(fitOutput)).not.toThrow()
  })
})
