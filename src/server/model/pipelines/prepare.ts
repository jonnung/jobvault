// 검색 인자 정하기 파이프라인(docs/model-mode.md §3.7). 소스 스킬 하나에 대한 검색 인자를 모델에게 정하게 하고 sources.json에 저장한다.
import { existsSync } from 'node:fs'
import { z } from 'zod'
import * as ops from '../../../core/ops.ts'
import { abs, readJson } from '../../../core/store.ts'
import { currentPrefsKey } from '../../../core/prefsKey.ts'
import { COMMON_RULES, skillSection } from '../prompts.ts'
import { type StageCtx, step } from '../stages.ts'

export const prepareOutput = z.strictObject({ args: z.array(z.string()) })

// 모델이 준 인자에서 --limit, --sort 와 그 값을 뺀다(조사 설정에서 오는 값이라 모델이 정하지 않는다)
export function withoutLimitSort(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (a === '--limit' || a === '--sort') {
      i++
      continue
    }
    out.push(a)
  }
  return out
}

export async function prepareQuery(ctx: StageCtx, skill: string): Promise<void> {
  const prefsPath = abs(ctx.root, 'profile/preferences.json')
  if (!existsSync(prefsPath)) throw new ops.ValidationError('찾는 조건', [{ path: 'preferences.json', message: 'profile/preferences.json이 없습니다' }])
  const system = [
    COMMON_RULES,
    skillSection(ctx.repoRoot, 'find-jobs', '검색 인자 정하기'),
    skillSection(ctx.repoRoot, skill, '조건을 검색으로 옮기는 법'),
  ].join('\n\n')
  const user = JSON.stringify(readJson(prefsPath))
  step(ctx, { skill, phase: 'prepare', status: 'running' })
  try {
    const out = await ctx.client.callJson({
      label: `검색 인자 정하기 ${skill}`,
      system,
      user,
      schema: prepareOutput,
      schemaName: 'prepare_output',
      maxTokens: 2000,
      signal: ctx.signal,
    })
    const args = withoutLimitSort(out.args)
    const key = currentPrefsKey(ctx.root)
    if (key === null) {
      ctx.log(`${skill} 검색 인자 정하기: 저장할 검색 키가 없어 저장하지 않았습니다`)
    } else {
      ops.setSourceQuery(ctx.root, skill, args, key, ctx.actor)
    }
    step(ctx, { skill, phase: 'prepare', status: 'done' })
  } catch (e) {
    step(ctx, { skill, phase: 'prepare', status: 'failed' })
    throw e
  }
}
