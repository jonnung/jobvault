import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ops from '../src/core/ops.ts'
import { Vault } from '../src/server/vault.ts'
import { createApp } from '../src/server/app.ts'

const preferences = {
  roles: ['백엔드 개발'], experienceRange: { min: 5, max: 15, includeAny: true }, skills: [], locations: ['서울'], remote: 'any',
  employmentTypes: ['full-time'], salaryMin: null, avoid: [], commute: { from: '잠실역', fromCoords: null, maxMinutes: 60, mode: 'transit' },
}

it('GET /api/state는 저장된 점수의 신선도와 점수가 없는 공고의 정보 부족을 구별한다', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'jv-fit-state-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  ops.initVault(root)
  const by = 'agent:test'
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  const add = (id: number, requirements: string[], scored = false) => ops.addJob(root, {
    title: `개발자 ${id}`, companyId: 'example', companyName: 'example', requirements,
    source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${id}` },
    ...(scored ? { fit: { score: 80, reasons: ['API'], gaps: [], scoredAt: new Date().toISOString() } } : {}),
  }, by).id
  const old = add(3, ['API 개발'], true)
  vi.setSystemTime(new Date('2026-01-02T00:00:00Z'))
  ops.setSingle(root, 'preferences', preferences, by)
  const expected = {
    [add(1, ['대졸 이상'])]: 'no-info',
    [add(2, ['API 개발'])]: 'unscored',
    [old]: 'stale',
    [add(4, ['API 개발'], true)]: 'current',
  }
  const vault = new Vault(root)
  vault.load()
  const app = createApp(vault, { webDir: join(root, 'no-web'), version: 'test', repoRoot: process.cwd() })
  const response = await app.request('/api/state', { headers: { host: '127.0.0.1:4777' } })
  expect(await response.json()).toHaveProperty('fitStatuses', expected)
})
