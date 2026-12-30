import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import * as s from '../src/shared/schema/index.ts'
import * as ops from '../src/core/ops.ts'
import { listInbox } from '../src/core/inbox.ts'
import { readManualSource, readManualSources, manualOutput } from '../src/server/model/pipelines/manual.ts'
import { jsonSchemaOf, ModelError } from '../src/server/model/client.ts'
import { skillSection, COMMON_RULES } from '../src/server/model/prompts.ts'
import type { ScriptRunner } from '../src/server/model/scripts.ts'
import { normalizeUrl } from '../src/core/normalize.ts'
import { FakeModelClient } from './helpers/fakeModelClient.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

const REPO = process.cwd()
let root: string
const actor = 'agent:model'
const SKILL = 'source-remember'
const SITE = '리멤버'

const preferences = {
  roles: ['프론트엔드 개발자'],
  experienceRange: { min: 3, max: 10, includeAny: false },
  skills: ['React', 'TypeScript'],
  locations: ['서울'],
  remote: 'prefer',
  employmentTypes: ['full-time'],
  salaryMin: 5000,
  avoid: [],
  commute: { from: '잠실역', fromCoords: null, maxMinutes: 60, mode: 'transit' },
}

const ctx = (client: FakeModelClient, runId: string | null = null, logs: string[] = []): StageCtx => ({
  root,
  repoRoot: REPO,
  runId,
  actor,
  client,
  log: (t) => logs.push(t),
  signal: new AbortController().signal,
})

// 주소에서 postingId 뽑기(read.ts 처럼 /job/posting/<숫자>)
const postingIdOf = (url: string) => (/\/job\/posting\/(\d+)/.exec(url)?.[1] ?? null)

// 목록 카드 한 장 모양(read.ts --search 의 links 항목)
const card = (n: number, title = `공고 ${n}`) => {
  const url = `https://career.rememberapp.co.kr/job/posting/${1000 + n}`
  return { text: `${title}\n회사 ${n}`, href: url }
}

const detailOf = (n: number) => ({ ok: true, url: `https://career.rememberapp.co.kr/job/posting/${1000 + n}`, title: `공고 ${n} 상세`, text: '공고 본문' })

// read.ts 를 돌린 것처럼 답하는 가짜 실행기. --search 는 searchJson, --url 은 details[url]
const fakeRun = (o: { searchJson?: unknown; searchCode?: number; details?: Record<string, unknown>; detailCode?: number; calls?: { file: string; args: string[] }[] }): ScriptRunner => {
  const calls = o.calls ?? []
  const run: ScriptRunner = async (file, args) => {
    calls.push({ file, args })
    if (args[0] === '--search') return { json: o.searchJson ?? null, raw: '', code: o.searchCode ?? 0 }
    const url = args[1] ?? ''
    const answer = o.details?.[url]
    if (answer === undefined) return { json: null, raw: '', code: 1 }
    // ok:false 인 상세는 실제 read.ts 처럼 종료 코드 1로 끝난다(webRead.ts runReader)
    const isFail = typeof answer === 'object' && answer !== null && 'ok' in answer && answer.ok === false
    const code = isFail ? (o.detailCode ?? 1) : (o.detailCode ?? 0)
    return { json: answer, raw: JSON.stringify(answer), code }
  }
  return run
}

// seen.jsonl 에 뺀 공고 한 줄을 쓴다(addSeen 없이 — currentPrefsKey 와 같은 조건의 지문이어야 유효하다)
const putSeen = (url: string) => {
  const key = createHash('sha1').update(JSON.stringify({
    roles: [...preferences.roles].sort(),
    experience: [preferences.experienceRange.min, preferences.experienceRange.max, false],
    locations: [...preferences.locations].sort(),
    remote: preferences.remote,
    employmentTypes: [...preferences.employmentTypes].sort(),
    avoid: [],
  })).digest('hex').slice(0, 12)
  const item: s.SeenItem = { key: normalizeUrl(url), url, skill: SKILL, title: '', reason: 'mismatch', note: '', at: new Date().toISOString(), prefsKey: key, by: actor }
  appendFileSync(join(root, 'seen.jsonl'), JSON.stringify(item) + '\n')
}

const keywordsResponse = (keywords: string[]) => ({ keywords })

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-manual-')), 'data')
  ops.initVault(root)
  ops.setSingle(root, 'preferences', preferences, actor)
})

describe('readManualSource', () => {
  it('대기열 파일이 생기고 listInbox 로 읽힌다(skill, site, url, title)', async () => {
    const calls: { file: string; args: string[] }[] = []
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const run = fakeRun({
      searchJson: { ok: true, title: '검색', links: [card(1, 'Software Engineer(Full-stack)')] },
      details: { 'https://career.rememberapp.co.kr/job/posting/1001': detailOf(1) },
      calls,
    })
    const r = await readManualSource(ctx(client), SKILL, { run })
    expect(r.queued).toBe(1)
    expect(existsSync(join(root, 'inbox', `${SKILL}-1001.json`))).toBe(true)
    const items = listInbox(root)
    expect(items).toHaveLength(1)
    // listInbox 는 detail.title 을 listItem.title 보다 먼저 본다(공고 상세의 제목이 목록 카드 제목보다 정확하다)
    expect(items[0]).toMatchObject({ skill: SKILL, site: SITE, url: 'https://career.rememberapp.co.kr/job/posting/1001', title: '공고 1 상세' })
    // 스크립트 실행: --search 한 번, --url 한 번
    expect(calls.map((c) => c.args[0])).toEqual(['--search', '--url'])
    expect(calls[0]!.args[1]).toBe('프론트엔드')
  })

  it('system 에 COMMON_RULES 와 「조건을 검색으로 옮기는 법」 구획이 들어가고 user 에 preferences 가 들어간다', async () => {
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const run = fakeRun({ searchJson: { ok: true, links: [] } })
    await readManualSource(ctx(client), SKILL, { run })
    const call = client.calls[0]!
    expect(call.system.startsWith(COMMON_RULES)).toBe(true)
    expect(call.system).toContain(skillSection(REPO, SKILL, '조건을 검색으로 옮기는 법'))
    expect(JSON.parse(call.user)).toMatchObject({ roles: ['프론트엔드 개발자'] })
  })

  it('이미 seen 에 있는 주소는 상세를 읽지 않는다', async () => {
    putSeen('https://career.rememberapp.co.kr/job/posting/1001')
    const calls: { file: string; args: string[] }[] = []
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const run = fakeRun({
      searchJson: { ok: true, links: [card(1), card(2)] },
      details: { 'https://career.rememberapp.co.kr/job/posting/1002': detailOf(2) },
      calls,
    })
    const r = await readManualSource(ctx(client), SKILL, { run })
    expect(r.queued).toBe(1)
    expect(calls.filter((c) => c.args[0] === '--url')).toHaveLength(1)
    expect(listInbox(root).map((x) => x.url)).toEqual(['https://career.rememberapp.co.kr/job/posting/1002'])
  })

  it('키워드는 빈 글을 빼고 앞 3개만 --search 에 넣는다', async () => {
    const calls: { file: string; args: string[] }[] = []
    const client = new FakeModelClient({ responses: [keywordsResponse([' 프론트엔드 ', '', 'React', 'TypeScript', 'Next.js'])] })
    const run = fakeRun({ searchJson: { ok: true, links: [] }, calls })
    await readManualSource(ctx(client), SKILL, { run })
    expect(calls[0]!.args[1]).toBe('프론트엔드,React,TypeScript')
  })

  it('20건 상한: 상세 읽기는 앞 20건만 한다', async () => {
    const calls: { file: string; args: string[] }[] = []
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const links = Array.from({ length: 25 }, (_, i) => card(i + 1))
    const details = Object.fromEntries(links.map((l) => [l.href, detailOf(Number(postingIdOf(l.href)) - 1000)]))
    const run = fakeRun({ searchJson: { ok: true, links }, details, calls })
    const r = await readManualSource(ctx(client), SKILL, { run })
    expect(r.queued).toBe(20)
    expect(calls.filter((c) => c.args[0] === '--url')).toHaveLength(20)
    expect(listInbox(root)).toHaveLength(20)
  })

  it('login_required 면 step failed(login) 하고 대기열이 없다', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: [SKILL] }, actor)
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    // 실제 읽기 스크립트는 ok:false 일 때 종료 코드 1로 끝난다(webRead.ts runReader) — code 1 로 줘도 runRead 가 종료 코드를 믿지 않아야 한다
    const run = fakeRun({ searchJson: { ok: false, status: 'login_required', message: '로그인이 필요합니다' }, searchCode: 1 })
    const r = await readManualSource({ ...ctx(client, id) }, SKILL, { run })
    expect(r.queued).toBe(0)
    expect(listInbox(root)).toHaveLength(0)
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const step = runFile.steps.find((x: { phase: string | null }) => x.phase === 'collect')
    expect(step).toMatchObject({ skill: SKILL, status: 'failed', note: '로그인 필요' })
  })

  it('읽기 스크립트가 없는 스킬 이름이면 step failed', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: ['source-nothing'] }, actor)
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const r = await readManualSource({ ...ctx(client, id) }, 'source-nothing')
    expect(r.queued).toBe(0)
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const step = runFile.steps.find((x: { phase: string | null }) => x.phase === 'collect')
    expect(step).toMatchObject({ skill: 'source-nothing', status: 'failed', note: '읽기 스크립트가 없어 버튼 실행에서 읽지 못함' })
  })

  it('키워드가 하나도 없으면 step failed(검색 낱말을 정하지 못함)', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: [SKILL] }, actor)
    const client = new FakeModelClient({ responses: [keywordsResponse(['', '  '])] })
    const run = fakeRun({ searchJson: { ok: true, links: [] } })
    const r = await readManualSource({ ...ctx(client, id) }, SKILL, { run })
    expect(r.queued).toBe(0)
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const step = runFile.steps.find((x: { phase: string | null }) => x.phase === 'collect')
    expect(step).toMatchObject({ skill: SKILL, status: 'failed', note: '검색 낱말을 정하지 못함' })
  })

  it('한 주소 읽기 실패는 건너뛰고 실패 수를 note 에 적는다', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: [SKILL] }, actor)
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const run = fakeRun({
      searchJson: { ok: true, links: [card(1), card(2)] },
      details: { 'https://career.rememberapp.co.kr/job/posting/1002': detailOf(2) }, // 1001 은 실패
    })
    const r = await readManualSource({ ...ctx(client, id) }, SKILL, { run })
    expect(r.queued).toBe(1)
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const step = runFile.steps.find((x: { phase: string | null }) => x.phase === 'collect')
    expect(step).toMatchObject({ skill: SKILL, status: 'failed', added: 1, note: '상세 실패 1건' })
  })

  it('--url 이 code 1 + ok:false 이어도 그 주소만 건너뛴다(종료 코드가 JSON을 대체하지 않는다)', async () => {
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: [SKILL] }, actor)
    const client = new FakeModelClient({ responses: [keywordsResponse(['프론트엔드'])] })
    const run = fakeRun({
      searchJson: { ok: true, links: [card(1), card(2)] },
      // 1001 은 ok:false 로 끝나고(코드 1), 1002 는 정상
      details: {
        'https://career.rememberapp.co.kr/job/posting/1001': { ok: false, status: 'failed', message: '페이지를 읽지 못함' },
        'https://career.rememberapp.co.kr/job/posting/1002': detailOf(2),
      },
    })
    const r = await readManualSource({ ...ctx(client, id) }, SKILL, { run })
    expect(r.queued).toBe(1)
    expect(listInbox(root).map((x) => x.url)).toEqual(['https://career.rememberapp.co.kr/job/posting/1002'])
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const step = runFile.steps.find((x: { phase: string | null }) => x.phase === 'collect')
    expect(step).toMatchObject({ skill: SKILL, status: 'failed', added: 1, note: '상세 실패 1건' })
  })

  it('출력 스키마의 JSON Schema 변환이 던지지 않는다(공급자 strict 형식)', () => {
    expect(() => jsonSchemaOf(manualOutput)).not.toThrow()
  })
})

describe('readManualSources', () => {
  it('한 소스의 예외(ModelError)는 로그와 step failed 로 남기고 다음 소스로 넘어간다', async () => {
    // source-nope 는 읽기 스크립트가 없어 모델 호출 전에 failed(0건). source-remember 는 모델이 틀린 출력을 내 ModelError 를 던진다
    const { id } = ops.startRun(root, { mode: 'button', agent: 'model', task: 'find-jobs', skills: [SKILL, 'source-nope'] }, actor)
    const logs: string[] = []
    const client = new FakeModelClient({ responses: [new ModelError('output', '틀린 출력')] })
    const run = fakeRun({ searchJson: { ok: true, links: [] } })
    const queued = await readManualSources({ ...ctx(client, id, logs) }, [SKILL, 'source-nope'], { run })
    expect(queued).toBe(0)
    expect(logs.some((l) => l.includes('수동 소스 읽기 실패'))).toBe(true)
    const runFile = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8'))
    const steps = runFile.steps.filter((x: { skill: string; phase: string | null }) => x.phase === 'collect')
    expect(steps.find((x: { skill: string }) => x.skill === SKILL)).toMatchObject({ status: 'failed' })
    expect(steps.find((x: { skill: string }) => x.skill === 'source-nope')).toMatchObject({ status: 'failed', note: '읽기 스크립트가 없어 버튼 실행에서 읽지 못함' })
  })
})