import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { refreshTargets } from '../src/core/refreshTargets.ts'

let root: string
const NOW = Date.parse('2026-12-28T22:00:00+09:00')
const titles = ['백엔드 개발자', '프론트엔드 개발자', '데이터 엔지니어', 'DevOps 엔지니어', '보안 담당자']
const add = (n: number, checkedAt: string | null, more: Record<string, unknown> = {}, source: Record<string, unknown> = {}) => {
  const id = ops.addJob(root, { title: titles[n - 1]!, companyId: 'noeul-labs', companyName: '노을랩스', source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${n}` } }, 'agent:test').id
  const path = join(root, 'jobs', `${id}.json`)
  const job = JSON.parse(readFileSync(path, 'utf8')) as { sources: object[] }
  writeFileSync(path, JSON.stringify({ ...job, ...more, createdAt: '2026-12-20T09:00:00+09:00', sources: job.sources.map((x) => ({ ...x, checkedAt, ...source })) }))
  return id
}
const ids = (only?: string[]) => refreshTargets(root, only ?? null, NOW).targets.map((t) => t.job.id)

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'jv-refresh-')) })

describe('refreshTargets', () => {
  it('관심을 먼저, 그다음은 확인한 지 오래된 것부터 읽는다', () => {
    const a = add(1, '2026-12-24T22:00:00+09:00')
    const b = add(2, '2026-12-20T22:00:00+09:00')
    const c = add(3, null)
    const d = add(4, '2026-12-25T22:00:00+09:00', { triage: 'interested' })
    expect(ids()).toEqual([d, c, b, a])
  })

  it('제외한 공고, 닫힌 출처, 24시간 안에 확인한 것, 다시 읽을 수 없는 출처는 뺀다', () => {
    const old = '2026-12-20T22:00:00+09:00'
    const skipped = add(1, old, { triage: 'skipped' })
    add(2, old, {}, { open: false })
    add(3, '2026-12-28T09:00:00+09:00')
    const url = add(4, old, {}, { skill: 'source-url' })
    const ok = add(5, old)
    expect(ids()).toEqual([ok])
    expect(ids([skipped, url])).toEqual([skipped]) // 직접 고른 공고는 제외했어도 읽는다
  })

  it('한도는 설정을 따르고 남은 수를 알린다', () => {
    for (let n = 1; n <= 5; n++) add(n, null)
    expect(refreshTargets(root, null, NOW)).toMatchObject({ left: 0 })
    ops.setSingle(root, 'settings', { defaultAgent: null, browser: 'ego-lite', mapSite: 'naver', theme: 'system', updateLimit: 10 }, 'user')
    for (let n = 1; n <= 5; n++) {
      const path = join(root, 'jobs', `J-000${n}.json`)
      const job = JSON.parse(readFileSync(path, 'utf8')) as { sources: object[] }
      writeFileSync(path, JSON.stringify({ ...job, sources: [0, 1, 2].map((k) => ({ ...job.sources[0], url: `https://www.wanted.co.kr/wd/${n}${k}`, postingId: `${n}${k}` })) }))
    }
    const r = refreshTargets(root, null, NOW)
    expect([r.targets.length, r.left]).toEqual([10, 5])
  })
})
