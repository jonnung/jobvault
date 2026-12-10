// 모델 직접 호출 실연동 점검(docs/model-mode.md §8). 실제 모델 서버를 부르므로 시험 스위트에 넣지 않는다.
//
//   JOBVAULT_DATA=<예시 데이터 복사본> node scripts/model-smoke.ts
//
// JOBVAULT_DATA 가 없거나 저장소의 data/ 을 가리키면 종료 코드 2(실제 data 를 쓰지 않게).
// 단계: (a) 연결 시험, (b) 적합도, (c) 공고 고르기. 단계마다 결과 한 줄 JSON(console.log), 실패면 종료 코드 1.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import * as ops from '../src/core/ops.ts'
import { writeInbox, listInbox } from '../src/core/inbox.ts'
import { abs, readJson } from '../src/core/store.ts'
import { openModel, MODEL_ACTOR } from '../src/server/model/factory.ts'
import { scoreFit } from '../src/server/model/pipelines/fit.ts'
import { judgeItem } from '../src/server/model/pipelines/judge.ts'
import type { StageCtx } from '../src/server/model/stages.ts'

const REPO_ROOT = process.cwd()
const DATA_DIR = join(REPO_ROOT, 'data')

function fail(message: string): never {
  console.log(JSON.stringify({ ok: false, error: message }))
  process.exit(1)
}

// ---------------------------------------------------------------- 입력 확인

const env = process.env.JOBVAULT_DATA
if (!env || env.length === 0) {
  console.log('JOBVAULT_DATA 에 임시 data 폴더를 주세요(예시 데이터 복사본)')
  process.exit(2)
}
const root = resolve(env)
if (resolve(DATA_DIR) === root) {
  console.log('저장소의 data/ 폴더는 쓰지 않습니다. 예시 데이터 복사본을 JOBVAULT_DATA 로 주세요')
  process.exit(2)
}
if (!existsSync(join(root, 'jobs'))) {
  console.log(`JOBVAULT_DATA 폴더에 jobs/ 가 없습니다: ${root}`)
  process.exit(2)
}

// ---------------------------------------------------------------- 모델 열기

const opened = openModel(root, { log: console.error })
if (!opened) {
  console.log('AI 모델 설정이 없거나 쓸 수 없습니다. 설정 › AI 모델에서 공급자와 모델을 정해 주세요')
  process.exit(2)
}
const { client } = opened
const ctx: StageCtx = {
  root,
  repoRoot: REPO_ROOT,
  runId: null,
  actor: MODEL_ACTOR,
  client,
  log: console.error,
  signal: new AbortController().signal,
}

const jobs = ops.loadJobs(root)
if (jobs.length === 0) fail('jobs/ 에 공고가 없습니다')
const job = jobs[0] as (typeof jobs)[number]

// (c) 대기열 상세에 넣을 회사 이름·근무지(companies/<companyId>.json, jobs/<id>.json 의 값). 모델이 지어낼 여지를 없앤다
const companyFile = z.object({ name: z.string().min(1) })
const company = companyFile.safeParse(readJson(abs(root, `companies/${job.companyId}.json`)))
if (!company.success) fail(`companies/${job.companyId}.json 을 읽지 못했습니다: 회사 파일이 없거나 이름이 없습니다`)
const companyName = company.data.name
const locationText = job.location.text

// ---------------------------------------------------------------- (a) 연결

{
  const t0 = Date.now()
  try {
    const out = await client.callJson({
      label: '연결 시험',
      system: '너는 연결 시험에 답한다. 요청한 JSON만 낸다.',
      user: '{"ok": true} 를 그대로 내라.',
      schema: z.strictObject({ ok: z.boolean() }),
      schemaName: 'connection_test',
      maxTokens: 200,
      signal: ctx.signal,
    })
    if (out.ok !== true) fail('연결 시험: 모델이 ok:true 를 내지 않았습니다')
    console.log(JSON.stringify({ step: 'connect', ok: true, ms: Date.now() - t0 }))
  } catch (e) {
    fail(`연결 시험 실패: ${(e as Error).message}`)
  }
}

// ---------------------------------------------------------------- (b) 적합도

{
  const t0 = Date.now()
  try {
    const result = await scoreFit(ctx, job.id)
    const saved = readJson(abs(root, `jobs/${job.id}.json`)) as { fit?: { score?: number; reasons?: string[] } | null }
    const fit = saved.fit
    if (result === 'skipped' || fit === null || fit === undefined) fail('적합도: 점수가 저장되지 않았습니다(skipped)')
    console.log(JSON.stringify({ step: 'fit', ok: true, id: job.id, score: fit.score ?? null, reasons: fit.reasons?.length ?? 0, ms: Date.now() - t0 }))
  } catch (e) {
    fail(`적합도 실패: ${(e as Error).message}`)
  }
}

// ---------------------------------------------------------------- (c) 공고 고르기

{
  const t0 = Date.now()
  const url = 'https://www.wanted.co.kr/wd/99999999'
  writeInbox(root, 'source-wanted-99999999.json', {
    skill: 'source-wanted',
    site: '원티드',
    collectedAt: new Date().toISOString(),
    listItem: { url, title: job.title, postingId: '99999999' },
    detail: {
      postingId: '99999999',
      title: job.title,
      company: companyName,
      locationText,
      summary: job.summary,
      requirements: job.requirements,
    },
  })
  const items = listInbox(root)
  const item = items.find((x) => x.url === url)
  if (!item) fail('대기열에 쓴 파일을 읽지 못했습니다')
  try {
    const result = await judgeItem(ctx, item)
    console.log(JSON.stringify({ step: 'judge', ok: true, id: job.id, action: result.action, ms: Date.now() - t0 }))
    if (result.action === 'created' || result.action === 'created-possible-duplicate' || result.action === 'source-added') {
      const saved = readJson(abs(root, `jobs/${result.id}.json`)) as {
        sources?: { skill?: string; url?: string; postingId?: string | null }[]
        location?: { coords?: unknown }
      }
      const src = saved.sources?.find((s) => s.url === url)
      const checks: Record<string, boolean> = {
        skill: src?.skill === 'source-wanted',
        url: src?.url === url,
        postingId: src?.postingId === '99999999',
      }
      // 좌표는 서버가 채우는 칸이라 새 공고(created 계열)에서만 확인한다
      if (result.action === 'created' || result.action === 'created-possible-duplicate') {
        checks.coordsNull = saved.location?.coords === null
      }
      const bad = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k)
      if (bad.length > 0) fail(`공고 검증 실패(${result.action}): ${bad.join(', ')}`)
      console.log(JSON.stringify({ step: 'judge-check', ok: true, id: result.id, action: result.action }))
    } else {
      // seen·skipped 는 실패가 아니다
      console.log(JSON.stringify({ step: 'judge-check', skipped: true, action: result.action }))
    }
  } catch (e) {
    fail(`공고 고르기 실패: ${(e as Error).message}`)
  }
}