import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import * as ops from '../src/core/ops.ts'
import { findCompanyByName, newCompanyId } from '../src/server/model/companies.ts'

let root: string
const by = 'user'
const company = (id: string, name: string, aliases: string[] = []) => {
  ops.upsertCompany(root, { id, name, aliases }, by)
}

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'jv-model-companies-')), 'data')
  ops.initVault(root)
})

describe('findCompanyByName', () => {
  it('이름이 같으면 id 를 돌려준다', () => {
    company('noeul-labs', '노을랩스')
    expect(findCompanyByName(root, '노을랩스')).toBe('noeul-labs')
  })

  it('(주), ㈜, 주식회사 꾸밈은 무시한다', () => {
    company('scon-ai', '스콘에이아이')
    expect(findCompanyByName(root, '(주)스콘에이아이')).toBe('scon-ai')
    expect(findCompanyByName(root, '㈜스콘에이아이')).toBe('scon-ai')
    expect(findCompanyByName(root, '스콘에이아이(주)')).toBe('scon-ai')
  })

  it('주식회사는 이름 어디에 있어도 걷는다', () => {
    company('daangn', '당근')
    expect(findCompanyByName(root, '당근 주식회사')).toBe('daangn')
  })

  it('공백과 대소문자는 무시한다', () => {
    company('acme-corp', 'Acme Corp')
    expect(findCompanyByName(root, 'acmecorp')).toBe('acme-corp')
    expect(findCompanyByName(root, 'ACME  CORP')).toBe('acme-corp')
  })

  it('inc. 와 co.,ltd. 는 걷는다', () => {
    company('bitcom', 'BitCom')
    expect(findCompanyByName(root, 'BitCom Inc.')).toBe('bitcom')
    expect(findCompanyByName(root, 'bitcom co.,ltd.')).toBe('bitcom')
  })

  it('괄호 안 글은 회사 이름에서 빼고 맞춘다', () => {
    company('scon-ai', '스콘에이아이')
    expect(findCompanyByName(root, '스콘에이아이(SconAI)')).toBe('scon-ai')
    company('kakaoo', '카카오엔터프라이즈')
    expect(findCompanyByName(root, '카카오엔터프라이즈(구 (주)카카오앤조이))')).toBe('kakaoo')
  })

  it('회사가 저장한 name 이 아니라 aliases 로도 맞춘다', () => {
    company('toss', '비바리퍼블리카', ['토스', 'Toss'])
    expect(findCompanyByName(root, '토스')).toBe('toss')
    expect(findCompanyByName(root, '(주)토스')).toBe('toss')
    expect(findCompanyByName(root, 'toss')).toBe('toss')
  })

  it('없는 이름이나 빈 이름이면 null', () => {
    company('noeul-labs', '노을랩스')
    expect(findCompanyByName(root, '없는회사')).toBeNull()
    expect(findCompanyByName(root, '   ')).toBeNull()
  })

  it('companies 폴더가 없으면 null', () => {
    expect(findCompanyByName(root, '노을랩스')).toBeNull()
  })

  it('깨진 회사 파일은 건너뛴다', () => {
    company('good-co', '좋은회사')
    mkdirSync(join(root, 'companies'), { recursive: true })
    writeFileSync(join(root, 'companies', 'broken.json'), '{ 깨진 json')
    expect(findCompanyByName(root, '좋은회사')).toBe('good-co')
  })
})

describe('newCompanyId', () => {
  it('제안이 companyId 규칙에 맞으면 그대로 쓴다', () => {
    expect(newCompanyId(root, 'soop-medi', '숲메디')).toBe('soop-medi')
    expect(newCompanyId(root, 'a1-b2', '아무 이름')).toBe('a1-b2')
  })

  it('규칙 위반 제안(대문자, 한글, 빈 조각)은 거부하고 이름에서 만든다', () => {
    expect(newCompanyId(root, 'Soop Medi', '숲메디')).toBe('company-' + createHash('sha1').update('숲메디').digest('hex').slice(0, 6))
    expect(newCompanyId(root, '숲메디', '숲메디')).toBe('company-' + createHash('sha1').update('숲메디').digest('hex').slice(0, 6))
    expect(newCompanyId(root, 'a--b', '숲메디')).toBe('company-' + createHash('sha1').update('숲메디').digest('hex').slice(0, 6))
  })

  it('이름의 ASCII 부분을 소문자로 바꿔 쓴다', () => {
    expect(newCompanyId(root, null, 'SconAI')).toBe('sconai')
    expect(newCompanyId(root, null, 'Scon AI Inc.')).toBe('scon-ai-inc')
    expect(newCompanyId(root, '제안무시', 'Noeul Labs 2')).toBe('noeul-labs-2')
  })

  it('한글만인 이름은 company-<sha1 앞 6자>', () => {
    const expected = 'company-' + createHash('sha1').update('노을랩스').digest('hex').slice(0, 6)
    expect(newCompanyId(root, null, '노을랩스')).toBe(expected)
  })

  it('이미 있는 id 면 -2, -3 을 붙인다', () => {
    company('noeul-labs', '기존 회사')
    expect(newCompanyId(root, 'noeul-labs', '노을랩스')).toBe('noeul-labs-2')
    company('noeul-labs-2', '두 번째')
    expect(newCompanyId(root, 'noeul-labs', '노을랩스')).toBe('noeul-labs-3')
  })

  it('회사가 없는 새로 만든 폴더에서도 동작한다', () => {
    const fresh = join(mkdtempSync(join(tmpdir(), 'jv-model-companies-')), 'data')
    ops.initVault(fresh)
    expect(newCompanyId(fresh, null, 'SconAI')).toBe('sconai')
  })
})