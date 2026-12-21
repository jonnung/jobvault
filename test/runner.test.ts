import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ops from '../src/core/ops.ts'
import { agentEnv, closeOrphanRuns, closeIfOpen, errorKeys, rememberBaseline, claudePermissions, commandFor, CLAUDE_TOOL_GUIDE, READERS, buildPrompt, workPrompt, UNTRUSTED_WEB } from '../src/server/runner.ts'
import { readRunLog } from '../src/server/runlog.ts'

const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CLAUDE_CODE_USE_BEDROCK']

describe('agentEnv', () => {
  let saved: Record<string, string | undefined> = {}
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  })
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('API 키 변수를 지우지 않는다(구독 전용 정책 폐기)', () => {
    process.env.ANTHROPIC_API_KEY = 'x'
    process.env.ANTHROPIC_BASE_URL = 'https://proxy.example'
    process.env.OPENAI_API_KEY = 'y'
    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    const env = agentEnv({ JOBVAULT_RUN_ID: 'RUN-1' })
    expect(env.ANTHROPIC_API_KEY).toBe('x')
    expect(env.ANTHROPIC_BASE_URL).toBe('https://proxy.example')
    expect(env.OPENAI_API_KEY).toBe('y')
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1')
    expect(env.JOBVAULT_RUN_ID).toBe('RUN-1')
  })

  it('서버 자신의 환경(process.env)은 바꾸지 않는다', () => {
    process.env.ANTHROPIC_API_KEY = 'x'
    process.env.ANTHROPIC_BASE_URL = 'https://proxy.example'
    agentEnv({})
    expect(process.env.ANTHROPIC_API_KEY).toBe('x')
    expect(process.env.ANTHROPIC_BASE_URL).toBe('https://proxy.example')
  })
})

function vault() {
  const root = join(mkdtempSync(join(tmpdir(), 'jv-runner-')), 'data')
  ops.initVault(root)
  return root
}

describe('closeOrphanRuns', () => {
  it('깨진 실행 기록이 있어도 나머지는 닫는다', () => {
    const root = vault()
    const id = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'import-resume', skills: [] }, 'system').id
    writeFileSync(join(root, 'runs', 'RUN-20200101-000000.json'), '{깨진 파일')
    expect(() => closeOrphanRuns(root)).not.toThrow()
    const run = JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8')) as { status: string }
    expect(run.status).toBe('stopped')
  })
})

describe('closeIfOpen', () => {
  it('find-jobs는 수집 실패 또는 미처리 오류를 성공으로 닫지 않는다', () => {
    for (const failed of [true, false]) {
      const root = vault()
      const { id } = ops.startRun(root, { mode: 'button', agent: 'codex', task: 'find-jobs', skills: [] }, 'system')
      if (failed) ops.stepRun(root, id, { skill: 'source-remember', phase: 'collect', status: 'failed' }, 'system')
      closeIfOpen(root, id, 'done', failed ? [] : ['판단하지 못한 공고 30건'])
      expect(readRun(root, id).status).toBe('failed')
      expect(readRun(root, id).errors.join()).toContain(failed ? 'source-remember' : '30건')
    }
  })

  const readRun = (root: string, id: string) => JSON.parse(readFileSync(join(root, 'runs', `${id}.json`), 'utf8')) as { status: string; errors: string[] }

  it('실행 전부터 있던 검사 오류는 이번 실행 탓으로 세지 않는다', () => {
    const root = vault()
    writeFileSync(join(root, 'stray.txt'), '정해진 자리가 아닌 파일') // 실행 전부터 있던 오류
    const before = errorKeys(root)
    expect(before.size).toBeGreaterThan(0)
    // import-resume 실행은 closeIfOpen이 finishRun 검증을 거친다: 이력이 저장됐어야 done이 된다
    ops.setSingle(root, 'career', { experiences: [], projects: [], education: [], certifications: [] }, 'system')
    const id = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'import-resume', skills: [] }, 'system').id
    rememberBaseline(id, before)
    closeIfOpen(root, id, 'done', [])
    expect(readRun(root, id).status).toBe('done')
  })

  it('이번 실행 동안 새로 생긴 오류가 있으면 check-failed 로 닫고 그 오류만 적는다', () => {
    const root = vault()
    writeFileSync(join(root, 'old.txt'), '전부터 있던 것')
    const before = errorKeys(root)
    ops.setSingle(root, 'career', { experiences: [], projects: [], education: [], certifications: [] }, 'system')
    const id = ops.startRun(root, { mode: 'button', agent: 'claude-code', task: 'import-resume', skills: [] }, 'system').id
    rememberBaseline(id, before)
    writeFileSync(join(root, 'new.txt'), '이번 실행이 만든 것')
    closeIfOpen(root, id, 'done', [])
    const run = readRun(root, id)
    expect(run.status).toBe('check-failed')
    expect(run.errors.join('\n')).toContain('new.txt')
    expect(run.errors.join('\n')).not.toContain('old.txt')
  })
})

describe('readRunLog', () => {
  it('같은 초에 시작해 꼬리(-2)가 붙은 실행 id의 기록도 연다', () => {
    const root = vault()
    mkdirSync(join(root, 'runs'), { recursive: true })
    writeFileSync(join(root, 'runs', 'RUN-20261206-101010-2.log'), JSON.stringify({ type: 'jobvault', text: '사이트를 읽습니다' }) + '\n')
    expect(readRunLog(root, 'RUN-20261206-101010-2')).toEqual([{ kind: 'tool', text: '사이트를 읽습니다' }])
    expect(readRunLog(root, '../secrets')).toBeNull()
  })
})

describe('에이전트 권한', () => {
  it('에이전트가 쓴 고친 판을 에이전트가 직접 돌리지 못한다', () => {
    const p = claudePermissions('/tmp/jv-data', 'find-jobs')
    expect(p.allowed).toContain('Write(.agents/skills.local/**)')
    expect(p.allowed.some((x) => x.includes('node .agents/skills.local'))).toBe(false)
    expect(p.disallowed).toContain('Bash(node .agents/skills.local/*)')
  })

  it('입력 파일 자리에만 쓰고, 그 파일을 에이전트가 돌리지 못한다', () => {
    const p = claudePermissions('/tmp/jv-data', 'import-resume')
    expect(p.allowed).toContain('Write(.cache/agent-input/**)')
    expect(p.disallowed).toContain('Bash(node .cache/*)')
    expect(CLAUDE_TOOL_GUIDE).toContain('.cache/agent-input/')
  })

  it('브라우저와 파일 읽기를 통째로 맡기지 않는다', () => {
    const p = claudePermissions('/tmp/jv-data', 'find-jobs')
    expect(p.allowed.some((x) => x.startsWith('Bash(ego-browser'))).toBe(false)
    expect(p.allowed).not.toContain('Read')
    expect(p.allowed.some((x) => x.startsWith('Bash(cat') || x.startsWith('Bash(cp'))).toBe(false)
    expect(p.allowed).toContain('Read(//tmp/jv-data/**)')
  })

  it('사이트가 고정된 읽기 스크립트는 허용하고, 그 파일이 저장소에 있다', () => {
    const p = claudePermissions('/tmp/jv-data', 'research-company')
    for (const f of READERS) {
      expect(existsSync(f), f).toBe(true)
      expect(p.allowed).toContain(`Bash(node ${f}:*)`)
    }
  })

  it('웹을 읽지 않는 일에는 WebFetch를 주지 않는다', () => {
    expect(claudePermissions('/tmp/d', 'import-resume').allowed).not.toContain('WebFetch')
    expect(claudePermissions('/tmp/d', 'research-company').allowed).toContain('WebFetch')
  })

  it('Codex는 데이터 폴더와 고친 스킬 자리만 쓸 수 있다', () => {
    const repo = mkdtempSync(join(tmpdir(), 'jv-repo-'))
    const cmd = commandFor('codex', '할 일', repo, '/tmp/jv-data', 'find-jobs')
    const at = (flag: string) => cmd.args[cmd.args.indexOf(flag) + 1]
    expect(at('-C')).toBe('/tmp/jv-data')
    expect(at('--add-dir')).toBe(join(repo, '.agents', 'skills.local'))
    expect(cmd.args).toContain(join(repo, '.cache', 'agent-input'))
    expect(cmd.args).not.toContain(repo)
  })

  it('지시문마다 웹 글의 지시를 따르지 않는다는 문장과 저장소 폴더가 들어간다', () => {
    const a = buildPrompt('RUN-20261206-101010', 'research-company', ['company-public'], null, '/d', null, '/repo')
    const b = workPrompt('RUN-20261206-101010', 'find-jobs', '/d', [], '/repo')
    for (const text of [a, b]) {
      expect(text).toContain(UNTRUSTED_WEB)
      expect(text).toContain('저장소 폴더: /repo')
    }
  })
})

describe('Claude Code에게 도구 범위를 먼저 알린다', () => {
  it('시스템 지시에 허용 도구 안내를 붙인다', () => {
    const c = commandFor('claude-code', '할 일', '/repo', '/repo/data', 'find-jobs')
    const i = c.args.indexOf('--append-system-prompt')
    expect(i).toBeGreaterThan(-1)
    expect(c.args[i + 1]).toBe(CLAUDE_TOOL_GUIDE)
  })
  it('안내에 적은 셸 명령은 실제로도 막혀 있다', () => {
    expect(claudePermissions('/tmp/d', 'find-jobs').disallowed).toEqual(expect.arrayContaining(['Bash(cat:*)', 'Bash(cp:*)', 'Bash(mv:*)']))
  })
  it('Codex에는 붙이지 않는다', () => {
    const repo = mkdtempSync(join(tmpdir(), 'jv-codex-'))
    expect(commandFor('codex', '할 일', repo, join(repo, 'data'), 'find-jobs').args).not.toContain('--append-system-prompt')
  })
})

describe('리멤버처럼 서버가 미리 모으지 못하는 소스', () => {
  it('공고 찾기 지시에 읽기 스크립트로 읽으라고 적는다', () => {
    expect(workPrompt('RUN-1', 'find-jobs', '/tmp/d', [])).toMatch(/manualSources.*read\.ts/)
    expect(workPrompt('RUN-1', 'update-jobs', '/tmp/d', [])).not.toMatch(/manualSources/)
  })
})

