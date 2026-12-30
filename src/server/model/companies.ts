// 회사 이름 ↔ id 도우미(docs/model-mode.md §3.6). 회사 파일은 data/companies/<id>.json.
import { existsSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { companyId } from '../../shared/schema/common.ts'
import { abs, readJson } from '../../core/store.ts'

// 이름과 별칭만 본다. 파일 전체가 회사 규격까지 맞을 필요는 없다
const companyNames = z.object({ name: z.string(), aliases: z.array(z.string()).default([]) })

// 회사 파일을 읽되 읽거나 견줄 수 없으면 null(목록 만들 때 하나 때문에 전체가 멈추지 않게)
function readCompany(root: string, file: string): { name: string; aliases: string[] } | null {
  try {
    const parsed = companyNames.safeParse(readJson(abs(root, `companies/${file}`)))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// 이름 정규화: 소문자, 공백 제거, (주)·㈜·주식회사·inc.·co.,ltd. 제거, 괄호와 그 안 글 제거.
// 회사 파일의 name 과 aliases 를 같은 방식으로 견준다
export function normalizeCompanyName(name: string): string {
  // deepest-first 로 괄호 쌍을 반복 제거한다(한 번의 replace 는 '((a)(b))'에서 '(a)'가 남는다)
  let out = name.toLowerCase()
  let prev: string
  do {
    prev = out
    out = out.replace(/\([^()]*\)/g, '')
  } while (out !== prev)
  // 짝이 안 맞고 남은 '(' ')' 도 걷는다
  out = out.replace(/[()]/g, '')
  return out
    .replace(/\s+/g, '')
    .replace(/㈜|주식회사|inc\.|co\.,ltd\./g, '')
}

export function findCompanyByName(root: string, name: string): string | null {
  const dir = abs(root, 'companies')
  if (!existsSync(dir)) return null
  const wanted = normalizeCompanyName(name)
  if (wanted === '') return null
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue
    const id = file.slice(0, -'.json'.length)
    const company = readCompany(root, file)
    if (!company) continue
    if (normalizeCompanyName(company.name) === wanted) return id
    if (company.aliases.some((a) => normalizeCompanyName(a) === wanted)) return id
  }
  return null
}

// 이름에서 id 로 쓸 수 있는 부분: 소문자 영자와 숫자만 남긴다. 한글 등은 사라진다
function asciiSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

export function newCompanyId(root: string, suggestion: string | null, name: string): string {
  const dir = abs(root, 'companies')
  const taken = existsSync(dir) ? new Set(readdirSync(dir).map((f) => f.replace(/\.json$/, ''))) : new Set<string>()
  let base: string
  if (suggestion !== null && companyId.safeParse(suggestion).success) {
    base = suggestion
  } else {
    base = asciiSlug(name)
    if (base === '') base = `company-${createHash('sha1').update(name).digest('hex').slice(0, 6)}`
  }
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}