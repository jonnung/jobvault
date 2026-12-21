import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as ops from '../src/core/ops.ts'
import { basisAt, rescoreTargets } from '../src/core/rescore.ts'

let root: string
const by = 'agent:test'

const titles = ['백엔드 개발자', '프론트엔드 개발자', '데이터 엔지니어', 'DevOps 엔지니어']
const add = (n: number) =>
  ops.addJob(root, {
    title: titles[n - 1] ?? `개발자 ${n}`,
    companyId: 'noeul-labs',
    companyName: '노을랩스',
    source: { skill: 'source-wanted', site: '원티드', url: `https://www.wanted.co.kr/wd/${n}` },
  }, by).id

// fit과 출처의 open, mergedInto를 시험에 맞게 직접 바꾼다(ops.setJob은 scoredAt을 지금으로 찍는다)
const editJob = (id: string, fn: (job: Record<string, unknown>) => void) => {
  const path = join(root, 'jobs', `${id}.json`)
  const job = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  fn(job)
  writeFileSync(path, JSON.stringify(job, null, 2) + '\n')
}

const setStaleFit = (id: string) => editJob(id, (job) => {
  job.fit = { score: 70, reasons: ['예전 이력으로 매김'], gaps: [], scoredAt: '2026-12-09T00:00:00+09:00' }
})
const closeJob = (id: string) => editJob(id, (job) => {
  job.sources = (job.sources as { open: boolean }[]).map((s) => ({ ...s, open: false }))
})

// 이력 기준 시각을 2026-12-10T00:00:00Z로 고정한다
const setBasis = (at: string) => {
  ops.setSingle(root, 'career', { education: [], experiences: [], projects: [], certifications: [] }, by)
  const path = join(root, 'profile', 'career.json')
  const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  doc.updatedAt = at
  writeFileSync(path, JSON.stringify(doc, null, 2) + '\n')
}

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-rescore-')), 'data')
  ops.initVault(root)
})

describe('basisAt', () => {
  it('이력 세 파일의 updatedAt 중 가장 늦은 것을 쓴다', () => {
    expect(basisAt(root)).toBeNull()
    setBasis('2026-12-10T00:00:00Z')
    expect(basisAt(root)).toBe('2026-12-10T00:00:00.000Z')
  })
})

describe('rescoreTargets: 일괄', () => {
  it('메모만 저장해도 기존 점수를 다시 매긴 것으로 처리하지 않는다', () => {
    const id = add(1)
    setBasis('2026-12-10T00:00:00Z')
    setStaleFit(id)
    ops.setJob(root, id, { note: '확인 중' }, by)
    expect(rescoreTargets(root, null).ids).toEqual([id])
  })
  it('열린 공고 중 적합도가 낡은 것만 고른다(적합도가 없는 공고, 닫힌 공고, 합쳐진 공고는 뺀다)', () => {
    const a = add(1)
    const b = add(2)
    add(3) // 적합도가 없는 공고
    const d = add(4)
    setBasis('2026-12-10T00:00:00Z')
    setStaleFit(a)
    setStaleFit(b)
    setStaleFit(d)
    closeJob(b)
    editJob(d, (job) => { job.mergedInto = a })

    expect(rescoreTargets(root, null)).toEqual({ ids: [a], left: 0 })
  })

  it('한도를 넘으면 자르고 남은 수를 센다', () => {
    const a = add(1)
    const c = add(3)
    setBasis('2026-12-10T00:00:00Z')
    setStaleFit(a)
    setStaleFit(c)

    expect(rescoreTargets(root, null, 1)).toEqual({ ids: [a], left: 1 })
    expect(rescoreTargets(root, null, 5)).toEqual({ ids: [a, c], left: 0 })
  })
})

describe('rescoreTargets: 부분', () => {
  it('준 id 중 있는 것만 고르고, 닫힌 공고는 그대로 매긴다(합쳐진 공고는 뺀다)', () => {
    const a = add(1)
    const b = add(2)
    const d = add(4)
    closeJob(b)
    editJob(d, (job) => { job.mergedInto = a })

    expect(rescoreTargets(root, [b, d, 'J-9999'], 40)).toEqual({ ids: [b], left: 0 })
  })
})
