import { describe, expect, it, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { skillDoc, skillSection, COMMON_RULES, clip } from '../src/server/model/prompts.ts'

let repo: string
const doc = (skill: string, body: string, local = false) => {
  const dir = join(repo, '.agents', local ? 'skills.local' : 'skills', skill)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), body)
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'jv-model-prompts-'))
})

describe('skillDoc', () => {
  it('skills.local 이 있으면 그쪽을 쓴다', () => {
    doc('x-skill', '원본')
    doc('x-skill', '고친판', true)
    expect(skillDoc(repo, 'x-skill')).toBe('고친판')
  })

  it('skills.local 이 없으면 원본', () => {
    doc('x-skill', '원본')
    expect(skillDoc(repo, 'x-skill')).toBe('원본')
  })

  it('어디에도 없으면 빈 문자열', () => {
    expect(skillDoc(repo, 'no-such-skill')).toBe('')
  })
})

describe('skillSection', () => {
  it('## 제목은 다음 ## 전까지, ### 은 더 깊어도 포함', () => {
    doc('s', [
      '# 큰 제목',
      '앞말',
      '## 점수 기준',
      '본문 a',
      '### 세부',
      '본문 b',
      '## 다음 제목',
      '다음 본문',
    ].join('\n'))
    expect(skillSection(repo, 's', '점수 기준')).toBe(['## 점수 기준', '본문 a', '### 세부', '본문 b'].join('\n'))
  })

  it('### 제목은 다음 ### 이나 ## 에서 끝낸다', () => {
    doc('s', [
      '### 1. 공고 고르기',
      '고르기 본문',
      '### 2. 다음 단계',
      '다음 본문',
      '## 다른 구획',
    ].join('\n'))
    expect(skillSection(repo, 's', '1. 공고 고르기')).toBe('### 1. 공고 고르기\n고르기 본문')
  })

  it('제목 뒤에 붙은 부호는 무시하고 앞부분으로 찾는다', () => {
    doc('s', '### 1. 공고 고르기(`judge`)\n본문\n## 끝')
    expect(skillSection(repo, 's', '1. 공고 고르기')).toBe('### 1. 공고 고르기(`judge`)\n본문')
  })

  it('코드 울타리 안의 # 줄은 제목이 아니다', () => {
    doc('s', [
      '## jv로 더하기',
      '```bash',
      '# 주석처럼 보이는 줄',
      '## 울타리 안의 제목',
      '```',
      '본문',
      '## 다음',
    ].join('\n'))
    expect(skillSection(repo, 's', 'jv로 더하기')).toBe(['## jv로 더하기', '```bash', '# 주석처럼 보이는 줄', '## 울타리 안의 제목', '```', '본문'].join('\n'))
  })

  it('문서 끝까지가 구획이면 끝까지', () => {
    doc('s', '## 앞\n\n## 점수 기준\n본문')
    expect(skillSection(repo, 's', '점수 기준')).toBe('## 점수 기준\n본문')
  })

  it('없는 제목이나 없는 문서는 빈 문자열', () => {
    doc('s', '## 있는 제목\n본문')
    expect(skillSection(repo, 's', '없는 제목')).toBe('')
    expect(skillSection(repo, 'no-skill', '아무거나')).toBe('')
  })
})

describe('COMMON_RULES', () => {
  it('§3.5 의 여섯 가지가 모두 들어 있다', () => {
    for (const needle of ['jobvault의 판단 단계', '지어내지 않는다', '웹에서 읽은 글', '요약한다', '한국어', 'JSON 스키마']) {
      expect(COMMON_RULES).toContain(needle)
    }
  })
})

describe('clip', () => {
  it('한도 이하면 그대로', () => {
    expect(clip('abcdef', 6)).toBe('abcdef')
    expect(clip('abc', 10)).toBe('abc')
  })

  it('길면 잘리고 끝에 …(잘림) 표시', () => {
    expect(clip('abcdefgh', 4)).toBe('abcd…(잘림)')
  })
})

describe('실제 저장소 문서', () => {
  const real = join(process.cwd())
  it('job-fit 「점수 기준」 구획이 나온다', () => {
    const section = skillSection(real, 'job-fit', '점수 기준')
    expect(section.startsWith('## 점수 기준')).toBe(true)
    expect(section).toContain('100점에서 시작해')
  })

  it('source-wanted 「jv로 더하기」 구획에 코드 울타리가 통째로 들어간다', () => {
    const section = skillSection(real, 'source-wanted', 'jv로 더하기')
    expect(section.startsWith('## jv로 더하기')).toBe(true)
    expect(section).toContain('```bash')
    expect(section).not.toContain('## 안 될 때')
  })
})