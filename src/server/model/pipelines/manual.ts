// 스크립트 없는 공고 소스 읽기 파이프라인(docs/model-mode.md §3.7). list.ts 가 없는 소스(리멤버 등)의 read.ts 로
// 검색 결과를 읽고, 새로 볼 공고만 상세를 읽어 대기열(inbox)에 넣는다. 그 뒤 judge 단계가 판단한다.
// 스크립트 실행은 deps.run 으로 바꿀 수 있다(시험에서 가짜로 바꾼다).
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { z } from 'zod'
import * as ops from '../../../core/ops.ts'
import { abs, readJson } from '../../../core/store.ts'
import { filterSeen } from '../../../core/seen.ts'
import { listInbox, writeInbox } from '../../../core/inbox.ts'
import { listSkills } from '../../../core/skills.ts'
import { skillScript } from '../../healApproval.ts'
import { COMMON_RULES, clip, skillSection } from '../prompts.ts'
import { type ScriptRunner, runScript } from '../scripts.ts'
import { type StageCtx, forEachItem, step } from '../stages.ts'

// 모델이 정하는 검색 낱말
export const manualOutput = z.strictObject({ keywords: z.array(z.string()) })

// 낱말 검색은 쉼표로 이은 낱말만, 앞 세 개까지
const MAX_KEYWORDS = 3
// 한 소스에서 상세를 읽을 공고 수 상한
const MAX_DETAILS = 20
// 스크립트 한 번의 상한(3분)
const SCRIPT_TIMEOUT_MS = 180_000

// 읽기 스크립트 --search 결과에서 공고 주소를 모은다. 링크 칸은 href, 공고 주소의 마지막 경로 조각이 postingId
// (source-remember: /job/posting/<숫자>, SKILL.md 「목록 읽는 법」 6). 목록 제목은 카드 글의 첫 줄로만 본다
function collectLinks(json: Record<string, unknown>): { url: string; title: string; postingId: string | null }[] {
  if (json.ok === false || !Array.isArray(json.links)) return []
  const out: { url: string; title: string; postingId: string | null }[] = []
  const seen = new Set<string>()
  for (const l of json.links) {
    if (typeof l !== 'object' || l === null || !('href' in l) || typeof l.href !== 'string' || l.href.trim() === '') continue
    let pathname: string
    try {
      pathname = new URL(l.href).pathname
    } catch {
      continue // 주소가 아닌 링크는 건너뛴다
    }
    const m = /\/(\d+)\/?$/.exec(pathname) // 꼬리(?curationLocation=…, #…) 없는 주소의 마지막 숫자 경로 조각이 postingId
    if (m === null || seen.has(l.href)) continue
    seen.add(l.href)
    const title = 'text' in l && typeof l.text === 'string' ? (l.text.split('\n')[0] ?? '').trim() : ''
    out.push({ url: l.href, title, postingId: m[1]! })
  }
  return out
}

// 파일 이름의 id 부분: postingId, 없으면 주소의 sha1 앞 8자(collect.ts 와 같은 방법)
function idPartOf(postingId: string | null, url: string): string {
  return postingId ?? createHash('sha1').update(url).digest('hex').slice(0, 8)
}

// 읽기 스크립트 실행. ok:false 면 스크립트가 종료 코드 1로 끝나도(webRead.ts runReader) JSON 객체는 쓰인다 —
// login_required 판단이 종료 코드에 매이지 않게 한다. JSON 객체가 아예 없을 때만 실패로 본다
async function runRead(run: ScriptRunner, ctx: StageCtx, scriptFile: string, args: string[], label: string): Promise<Record<string, unknown>> {
  if (ctx.signal.aborted) throw new ops.ValidationError(label, [{ path: 'aborted', message: '실행이 취소되었습니다' }])
  const r = await run(scriptFile, args, { cwd: ctx.repoRoot, timeoutMs: SCRIPT_TIMEOUT_MS, signal: ctx.signal })
  if (typeof r.json !== 'object' || r.json === null || Array.isArray(r.json)) {
    throw new ops.ValidationError(label, [{ path: 'read', message: `읽기 스크립트가 내보낸 JSON을 읽지 못함: ${clip(r.raw, 300)}` }])
  }
  const json = r.json as Record<string, unknown> // object 로 확인한 스크립트 출력이라 Record로 본다
  return json
}

export async function readManualSource(
  ctx: StageCtx,
  skill: string,
  deps?: { run?: ScriptRunner },
): Promise<{ queued: number }> {
  const settingsPath = abs(ctx.root, 'settings.json')
  const settings = existsSync(settingsPath) ? readJson(settingsPath) as { search?: { limitPerRun?: number; limitPerSite?: number } } : null
  const remaining = (settings?.search?.limitPerRun ?? 30) - listInbox(ctx.root).length
  const limit = Math.min(remaining, settings?.search?.limitPerSite ?? 30, MAX_DETAILS)
  if (limit <= 0) return { queued: 0 }
  const run = deps?.run ?? runScript
  const scriptFile = skillScript(ctx.repoRoot, skill, 'scripts/read.ts')
  if (scriptFile === null) {
    step(ctx, { skill, phase: 'collect', status: 'failed', note: '읽기 스크립트가 없어 버튼 실행에서 읽지 못함' })
    return { queued: 0 }
  }
  step(ctx, { skill, phase: 'collect', status: 'running' })

  // 1. 모델이 검색 낱말을 정한다
  const system = [COMMON_RULES, skillSection(ctx.repoRoot, skill, '조건을 검색으로 옮기는 법')].filter((s) => s !== '').join('\n\n')
  const prefsPath = abs(ctx.root, 'profile/preferences.json')
  const user = existsSync(prefsPath) ? clip(JSON.stringify(readJson(prefsPath), null, 2), 12_000) : '(없음)'
  const kw = await ctx.client.callJson({
    label: `검색 낱말 정하기 ${skill}`,
    system,
    user,
    schema: manualOutput,
    schemaName: 'manual_output',
    maxTokens: 2000,
    signal: ctx.signal,
  })
  const keywords = kw.keywords.map((s) => s.trim()).filter((s) => s !== '').slice(0, MAX_KEYWORDS)
  if (keywords.length === 0) {
    step(ctx, { skill, phase: 'collect', status: 'failed', note: '검색 낱말을 정하지 못함' })
    return { queued: 0 }
  }
  if (ctx.signal.aborted) return { queued: 0 }

  // 2. 목록 읽기
  const listJson = await runRead(run, ctx, scriptFile, ['--search', keywords.join(',')], `검색 결과 읽기 ${skill}`)
  if (listJson.ok === false) {
    if (listJson.status === 'login_required') {
      step(ctx, { skill, phase: 'collect', status: 'failed', note: '로그인 필요' })
      return { queued: 0 }
    }
    const message = listJson.message
    throw new ops.ValidationError(`검색 결과 읽기 ${skill}`, [{ path: 'search', message: typeof message === 'string' ? message : '읽기 스크립트가 목록을 읽지 못함' }])
  }

  // 3. 이미 본 공고 거르고 앞 MAX_DETAILS 건만
  const links = collectLinks(listJson)
  const { fresh } = filterSeen(ctx.root, links)
  const targets = fresh.slice(0, limit)

  // 4. 각각 상세를 읽어 대기열에 넣는다. 한 주소 실패는 건너뛰고 수만 남긴다
  let written = 0
  const site = listSkills(ctx.repoRoot).find((x) => x.name === skill)?.label ?? skill
  const r = await forEachItem(ctx, `상세 읽기 ${skill}`, targets, async (item) => {
    const detail = await runRead(run, ctx, scriptFile, ['--url', item.url], `공고 읽기 ${item.url}`)
    if (detail.ok === false) throw new ops.ValidationError(`공고 읽기 ${item.url}`, [{ path: 'read', message: '읽기 스크립트가 공고를 읽지 못함' }])
    const detailTitle = typeof detail.title === 'string' ? detail.title : ''
    writeInbox(ctx.root, `${skill}-${idPartOf(item.postingId, item.url)}.json`, {
      skill,
      site,
      collectedAt: new Date().toISOString(),
      listItem: { url: item.url, title: item.title !== '' ? item.title : detailTitle, postingId: item.postingId },
      detail,
    })
    written++
  })
  step(ctx, {
    skill,
    phase: 'collect',
    status: r.failed > 0 || r.stopped !== null ? 'failed' : 'done',
    added: written,
    ...(r.failed > 0 ? { note: `상세 실패 ${r.failed}건` } : {}),
  })
  return { queued: written }
}

// todo 의 manualSources 전체를 소스별로 읽는다. 한 소스의 예외(ModelError·ValidationError)는 로그와 step failed 로
// 남기고 다음 소스로 넘어간다(forEachItem). 돌려주는 값은 대기열에 넣은 총 수
export async function readManualSources(
  ctx: StageCtx,
  skills: string[],
  deps?: { run?: ScriptRunner },
): Promise<number> {
  let queued = 0
  await forEachItem(ctx, '수동 소스 읽기', skills, async (skill) => {
    try {
      queued += (await readManualSource(ctx, skill, deps)).queued
    } catch (e) {
      step(ctx, { skill, phase: 'collect', status: 'failed', note: e instanceof Error ? e.message : String(e) })
      throw e
    }
  })
  return queued
}