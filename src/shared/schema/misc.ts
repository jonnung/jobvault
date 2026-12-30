import { tiers, presets } from '../presets.ts'
// 회사 채용 사이트(watchlist.json), 조사 소스 설정, 실행 기록, 설정, 규격 판
import { z } from 'zod'
import { jobId, meta, nonEmpty, isoDateTime, webUrl, companyId, runId, skillName, SCHEMA_VERSION } from './common.ts'

export const watchlist = z.strictObject({
  ...meta,
  companies: z.array(z.strictObject({
    name: nonEmpty,
    companyId: companyId.nullable(),
    careersUrl: webUrl.nullable(), // 모르면 null. 에이전트가 찾아 채운다
    kind: z.enum(['greeting', 'greenhouse', 'lever', 'own', 'unknown']),
    lastCheckedAt: isoDateTime.nullable(),
    enabled: z.boolean().default(true), // 끄면 새 공고 찾기에서 이 회사 채용 사이트를 읽지 않는다
    openCount: z.int().min(0).nullable().default(null), // 더할 때나 확인할 때 읽은 열린 공고 수
    checkError: z.string().nullable().default(null), // 읽지 못했을 때 이유
    suggestedUrl: webUrl.nullable().default(null), // 에이전트가 찾은 주소. 사람이 확인하면 careersUrl이 된다
  })),
})

export const sources = z.strictObject({
  ...meta,
  skills: z.record(skillName, z.strictObject({
    enabled: z.boolean(),
    lastRunAt: isoDateTime.nullable(),
    login: z.strictObject({
      status: z.enum(['ok', 'login_required', 'unknown']),
      checkedAt: isoDateTime.nullable(),
    }),
    // 공고 소스의 검색 인자(찾는 조건을 이 사이트의 목록 스크립트 인자로 옮긴 것).
    // prefsKey가 지금 찾는 조건의 지문과 같을 때만 수집기가 그대로 쓴다. 다르면 에이전트가 다시 정한다
    query: z.strictObject({
      args: z.array(z.string()),
      prefsKey: z.string(),
      at: isoDateTime,
    }).nullable().default(null),
  })),
})

export const runStatus = ['running', 'done', 'failed', 'check-failed', 'stopped'] as const

export const preset = z.enum(tiers)
const tokens = z.int().nonnegative().optional()
export const run = z.strictObject({
  ...meta,
  id: runId,
  mode: z.enum(['button', 'interactive']),
  agent: z.enum(['claude-code', 'codex', 'other', 'model']),
  execution: z.strictObject({
    model: nonEmpty,
    provider: nonEmpty.optional(),
    preset: preset.optional(),
    effort: nonEmpty.optional(),
    reportedModels: z.array(nonEmpty).optional(),
    usage: z.strictObject({ input: tokens, cachedInput: tokens, output: tokens, reasoning: tokens, cacheWrite: tokens }).optional(),
  }).optional(),
  importJobId: jobId.optional(),
  partial: z.literal(true).optional(), // 고른 공고만 다룬 실행. 공고 업데이트의 주기를 셀 때 뺀다
  task: z.enum(['import-job', 'find-jobs', 'update-jobs', 'rescore-jobs', 'research-company', 'import-resume', 'commute', 'update-application', 'prep-application', 'other']),
  skills: z.array(skillName),
  status: z.enum(runStatus),
  startedAt: isoDateTime,
  finishedAt: isoDateTime.nullable(),
  steps: z.array(z.strictObject({
    // 단계 종류: prepare(검색 인자 정하기), collect(사이트 읽기, 기계), refresh(공고 다시 확인, 기계),
    // judge(공고 고르기), reread(바뀐 공고 다시 읽기), company(회사 조사), commute(출퇴근). 예전 기록은 null
    phase: z.enum(['prepare', 'collect', 'refresh', 'judge', 'reread', 'company', 'commute']).nullable().default(null),
    skill: skillName,
    status: z.enum(['pending', 'running', 'done', 'failed', 'skipped']),
    added: z.int().min(0),
    updated: z.int().min(0),
    note: z.string(),
  })),
  errors: z.array(nonEmpty),
})

// 공고 찾기 설정(화면의 공고 찾기 창에서 고른 값이 다음 실행의 기본값이 된다)
export const searchSettings = z.strictObject({
  sort: z.enum(['latest', 'popular']),
  limitPerSite: z.int().min(5).max(50), // 사이트 하나에서 새로 읽을 공고 수의 상한
  limitPerRun: z.int().min(5).max(100).default(30), // 실행 한 번에 새로 조사할 공고 수(대기열에 남은 것 포함). 켠 사이트가 나눠 갖는다
})

export const scheduleSettings = z.strictObject({
  enabled: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM 형식이어야 합니다'),
})

// 공고 업데이트는 며칠마다 할지도 정한다
export const updateScheduleSettings = scheduleSettings.extend({ everyDays: z.int().min(1).max(30).default(4) })

// 모델 직접 호출 실행 방식(docs/model-mode.md §2)의 설정. 공급자 주소와 동시·토큰 한도의 기본값은 코드(src/server/model/config.ts)에 둔다
export const modelProvider = z.enum(['openai-compatible', 'anthropic', 'openai'])

export const modelSettings = z.strictObject({
  provider: modelProvider,
  baseUrl: z.string().url().nullable(), // openai-compatible은 필수. 나머지는 null이면 기본 주소
  model: z.string().min(1), // 공급자의 모델 id 그대로
  maxConcurrent: z.int().min(1).max(16).nullable(), // null이면 공급자 기본(로컬 2, API 4)
  maxInflightTokens: z.int().min(1000).nullable(), // null이면 공급자 기본(로컬 48000, API 400000)
  requestsPerMinute: z.int().min(1).nullable(), // null이면 제한 없음
  timeoutSec: z.int().min(10).max(3600).nullable(), // null이면 300
})

export const settings = z.strictObject({
  ...meta,
  defaultAgent: z.enum(['claude-code', 'codex', 'model']).nullable(),
  browser: z.enum(['ego-lite', 'agent-default']),
  mapSite: z.enum(['naver', 'kakao']),
  theme: z.enum(['system', 'light', 'dark']),
  search: searchSettings.default({ sort: 'latest', limitPerSite: 30, limitPerRun: 30 }),
  // 버튼 실행에서 Claude Code가 쓸 모델. 같은 공고 21건 비교(2026-12-06)에서 sonnet이 opus보다 시간과 비용이 절반이고 고른 공고는 같았다
  claudeModel: z.enum([presets['claude-code'].fast.model, presets['claude-code'].precise.model]).default(presets['claude-code'].fast.model),
  codexPreset: preset.default('fast'),
  // 서버가 켜져 있는 동안 매일 정한 시각에 새 공고 찾기를 한 번 시작한다
  schedule: scheduleSettings.default({ enabled: false, time: '09:00' }),
  // 같은 방식으로 며칠마다 정한 시각에 공고 업데이트를 한 번 시작한다
  updateSchedule: updateScheduleSettings.default({ enabled: false, time: '22:00', everyDays: 4 }),
  // 공고 업데이트 한 번에 다시 읽을 출처 수(직접 누른 것과 자동 모두)
  updateLimit: z.int().min(10).max(500).default(200),
  // 새 공고 찾기와 공고 업데이트가 끝나면 macOS 알림을 보낸다
  notify: z.boolean().default(true),
  // 모델 직접 호출(AI 모델이 서버에서 단계를 직접 돌림). null이면 쓰지 않음
  model: modelSettings.nullable().default(null),
})

export const vaultMarker = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
})

export type Run = z.infer<typeof run>
export type Settings = z.infer<typeof settings>
export type Sources = z.infer<typeof sources>

// 공고 찾기에서 보고 뺀 공고(조건이 안 맞음, 마감). 다음 실행 때 상세를 다시 열지 않게 거른다.
// data/seen.jsonl 에 한 줄에 하나씩 덧붙인다. 같은 주소는 뒤 줄이 이긴다.
// 검색에 쓰는 찾는 조건이 바뀌거나(prefsKey가 다름) 30일이 지나면 다시 본다
export const seenItem = z.strictObject({
  key: nonEmpty, // 정규화한 공고 주소
  url: webUrl,
  skill: skillName,
  title: z.string(),
  reason: z.enum(['mismatch', 'closed']),
  note: z.string(),
  at: isoDateTime,
  prefsKey: z.string().nullable(), // 뺄 때의 찾는 조건 지문(src/core/prefsKey.ts)
  by: z.string().optional(),
})

export type SeenItem = z.infer<typeof seenItem>

// 예전 판(seen.json)의 모양. 처음 읽을 때 seen.jsonl 로 옮긴다
export const legacySeenLog = z.object({ items: z.array(z.unknown()) }).passthrough()
