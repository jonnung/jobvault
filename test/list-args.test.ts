// 검색 인자 검사와 나누기(src/core/listArgs.ts), 수집기가 검색어마다 한 번씩 검색하는지
import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIST_SPECS, interleave, listArgsProblem, splitSearches } from '../src/core/listArgs.ts'
import { skillSection } from '../src/server/model/prompts.ts'
import * as ops from '../src/core/ops.ts'

const REPO = process.cwd()

describe('listArgsProblem', () => {
  it('2026-12-25에 저장돼 0건이 된 인자를 막는다', () => {
    expect(listArgsProblem('source-groupby', ['--years-min', '13', '--years-max', '18', '--locations', 'seoul.all'])).toContain('받지 않는 인자')
    expect(listArgsProblem('source-jumpit', ['https://jumpit.saramin.co.kr/positions?jobCategory=1'])).toContain('받지 않는 인자')
  })
  it('필요한 인자가 없거나, 되풀이할 수 없는 인자를 되풀이하거나, 다른 사이트 주소면 막는다', () => {
    expect(listArgsProblem('source-saramin', ['--exp-min', '3'])).toContain('--query')
    expect(listArgsProblem('source-wanted', ['--category', '872', '--category', '674'])).toContain('한 번만')
    expect(listArgsProblem('source-groupby', ['--url', 'https://example.com/'])).toContain('시작해야')
    expect(listArgsProblem('source-saramin', ['--query', ' '])).toContain('비었습니다')
  })
  it('맞는 인자와 규격을 모르는 소스는 통과한다', () => {
    expect(listArgsProblem('source-groupby', ['--url', 'https://groupby.kr/positions?positionTypes=백엔드'])).toBeNull()
    expect(listArgsProblem('source-saramin', ['--query', '백엔드', '--query', 'AX', '--exp-none'])).toBeNull()
    expect(listArgsProblem('source-mine', ['--anything'])).toBeNull()
  })
  it('저장할 때도 막고, 막히면 전에 저장한 인자가 남는다', () => {
    const root = join(mkdtempSync(join(tmpdir(), 'jv-list-args-')), 'data')
    ops.initVault(root)
    ops.setSourceQuery(root, 'source-saramin', ['--query', '백엔드'], 'k', 'user')
    expect(() => ops.setSourceQuery(root, 'source-saramin', ['--keyword', 'x'], 'k', 'user')).toThrow(ops.ValidationError)
    expect(JSON.parse(readFileSync(join(root, 'sources.json'), 'utf8')).skills['source-saramin'].query.args).toEqual(['--query', '백엔드'])
  })
})

describe('규격과 스킬이 맞는지', () => {
  for (const [skill, spec] of Object.entries(LIST_SPECS)) {
    it(`${skill}: list.ts 의 인자와 같고, 모델에게 줄 문서 절이 있다`, () => {
      const src = readFileSync(join(REPO, '.agents/skills', skill, 'scripts/list.ts'), 'utf8')
      const block = /parseArgs\(\{([\s\S]*?)\n\}\)/.exec(src)![1]!
      const inScript = [...block.matchAll(/'?([\w-]+)'?: \{ type: '(string|boolean)'/g)].map((m) => `${m[1]}:${m[2]}`)
      const inSpec = [...spec.strings.map((k) => `${k}:string`), ...(spec.booleans ?? []).map((k) => `${k}:boolean`)]
      expect(inScript.filter((k) => k !== 'limit:string' && k !== 'sort:string').sort()).toEqual(inSpec.sort())
      for (const h of ['조건을 검색으로 옮기는 법', '목록 읽는 법', 'jv로 더하기']) expect(skillSection(REPO, skill, h), h).not.toBe('')
    })
  }
})

describe('splitSearches, interleave', () => {
  it('검색어마다 나머지 인자를 그대로 붙이고 같은 검색어는 한 번만 쓴다', () => {
    expect(splitSearches('source-saramin', ['--query', '백엔드', '--query', 'AX', '--query=AX', '--exp-min', '13', '--exp-none'])).toEqual([
      { label: '백엔드', args: ['--query', '백엔드', '--exp-min', '13', '--exp-none'] },
      { label: 'AX', args: ['--query', 'AX', '--exp-min', '13', '--exp-none'] },
    ])
    expect(splitSearches('source-wanted', ['--category', '872'])).toEqual([{ label: '', args: ['--category', '872'] }])
  })
  it('검색들을 번갈아 섞고 중복은 한 번만 두며, 먼저 고를 검색을 돌린다', () => {
    const l = (...ids: string[]) => ids.map((url) => ({ url }))
    expect(interleave([l('a1', 'a2', 'a3'), l('b1', 'a1')]).map((x) => x.url)).toEqual(['a1', 'b1', 'a2', 'a3'])
    expect(interleave([l('a1'), l('b1'), l('c1')], 4).map((x) => x.url)).toEqual(['b1', 'c1', 'a1'])
    expect(interleave([], 3)).toEqual([])
  })
})

// 가짜 사람인 스킬로 수집기를 통째로 돌린다. 목록 스크립트는 받은 검색어를 표시 파일에 남긴다
describe('scripts/collect.ts 검색 나누기', () => {
  const collect = (words: string[]) => {
    const repo = mkdtempSync(join(tmpdir(), 'jv-multi-'))
    const dir = join(repo, '.agents/skills/source-saramin')
    mkdirSync(join(dir, 'scripts'), { recursive: true })
    cpSync(join(REPO, '.agents/skills/source-saramin/SKILL.md'), join(dir, 'SKILL.md'))
    writeFileSync(join(dir, 'scripts/list.ts'), `import { appendFileSync } from 'node:fs'
const a = process.argv; const q = a[a.indexOf('--query') + 1]; const max = a[a.indexOf('--limit') + 1]
appendFileSync(process.env.MARK, q + ':' + max + ' ')
if (q === '없음') { console.log(JSON.stringify({ ok: false, step: 'read-list', message: '없음' })); process.exit(1) }
if (q === '막힘') { console.log(JSON.stringify({ ok: false, step: 'blocked', message: '확인 화면' })); process.exit(1) }
console.log(JSON.stringify({ ok: true, items: [1, 2].map((n) => ({ id: q + n, title: q, url: 'https://example.com/' + q + n })) }))
`)
    writeFileSync(join(dir, 'scripts/detail.ts'), `console.log(JSON.stringify({ ok: true, title: 't', body: '본문이 스무 글자를 넘도록 넉넉하게 적은 시험 공고' }))\n`)
    const data = join(repo, 'data')
    ops.initVault(data)
    const mark = join(repo, 'mark.txt')
    writeFileSync(mark, '')
    const r = spawnSync(process.execPath, [join(REPO, 'scripts/collect.ts'), '--skill', 'source-saramin', '--limit', '2', '--delay', '1', '--', ...words.flatMap((w) => ['--query', w])], { cwd: repo, env: { ...process.env, JOBVAULT_DATA: data, MARK: mark }, encoding: 'utf8', timeout: 60_000 })
    return { mark: readFileSync(mark, 'utf8').trim(), out: JSON.parse(r.stdout.trim()), err: r.stderr }
  }
  it('검색어마다 한 번씩 검색하고, 몫을 검색들이 나눠 쓴다', () => {
    const { mark, out } = collect(['a', 'b'])
    expect(mark).toBe('a:25 b:25')
    expect(out).toMatchObject({ ok: true, listed: 4, read: 2 })
    expect(out.files.some((f: string) => f.includes('a1')) && out.files.some((f: string) => f.includes('b1'))).toBe(true)
  }, 30_000)
  it('결과가 없는 검색이 섞여도 나머지로 이어 가고, 어느 검색인지 알린다', () => {
    const { out, err } = collect(['없음', 'b'])
    expect(out).toMatchObject({ ok: true, listed: 2 })
    expect(err).toContain('「없음」')
  }, 30_000)
  it('자동 접근 확인 화면이 뜨면 앞 검색이 됐어도 멈춘다', () => {
    const { mark, out } = collect(['a', '막힘', 'b'])
    expect(mark).toBe('a:17 막힘:17')
    expect(out).toMatchObject({ ok: false, step: 'list' })
  }, 30_000)
})
