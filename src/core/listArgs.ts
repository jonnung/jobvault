// 공고 소스의 검색 인자(목록 스크립트 list.ts 의 인자). 저장하기 전에 스크립트가 받는 꼴인지 보고, 검색어가 여럿이면 하나씩 나눈다.
// 틀린 인자를 저장하면 다음 실행부터 그 소스가 통째로 0건이 되거나, 되풀이한 검색어 가운데 마지막 것만 쓰인다.
// 규격은 각 스킬의 scripts/list.ts 와 같아야 한다(test/list-args.test.ts 가 맞춰 본다)
import { parseArgs } from 'node:util'

type ListSpec = {
  strings: string[]
  booleans?: string[]
  oneOf?: string[] // 이 가운데 하나는 있어야 한다
  urlPrefix?: string
  repeat?: string // 되풀이할 수 있는 인자. 수집기가 값마다 한 번씩 검색한다
}

export const LIST_SPECS: Record<string, ListSpec> = {
  'source-wanted': { strings: ['url', 'category', 'years-min', 'years-max', 'locations'], urlPrefix: 'https://www.wanted.co.kr/' },
  'source-jumpit': { strings: ['url', 'category', 'career', 'locations', 'keyword'], oneOf: ['category', 'url'], urlPrefix: 'https://jumpit.saramin.co.kr/' },
  'source-groupby': { strings: ['url'], oneOf: ['url'], urlPrefix: 'https://groupby.kr/positions' },
  'source-linkareer': { strings: ['url'], oneOf: ['url'], urlPrefix: 'https://linkareer.com/' },
  'source-saramin': { strings: ['query', 'loc-mcd', 'loc-cd', 'exp-cd', 'exp-min', 'exp-max', 'page'], booleans: ['exp-none', 'include-agency'], oneOf: ['query'], repeat: 'query' },
  'source-jobkorea': { strings: ['query', 'career-type', 'career-min', 'career-max', 'region', 'page'], booleans: ['headhunting-only'], oneOf: ['query'], repeat: 'query' },
}

function parse(spec: ListSpec, args: string[]) {
  return parseArgs({
    args,
    options: {
      ...Object.fromEntries(spec.strings.map((k) => [k, { type: 'string' as const, multiple: true as const }])),
      ...Object.fromEntries((spec.booleans ?? []).map((k) => [k, { type: 'boolean' as const, multiple: true as const }])),
    },
    tokens: true,
  })
}

// 스크립트가 받지 못할 까닭. 문제가 없으면 null. 규격을 모르는 소스(직접 만든 스킬)는 검사하지 않는다
export function listArgsProblem(skill: string, args: string[]): string | null {
  const spec = LIST_SPECS[skill]
  if (!spec) return null
  const names = [...spec.strings, ...(spec.booleans ?? [])].map((k) => `--${k}`).join(', ')
  let values: Record<string, unknown>
  try {
    values = parse(spec, args).values
  } catch (e) {
    return `목록 스크립트가 받지 않는 인자입니다: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}. 쓸 수 있는 인자: ${names}`
  }
  for (const [k, v] of Object.entries(values)) {
    const list = v as (string | boolean)[]
    if (list.some((x) => typeof x === 'string' && x.trim() === '')) return `--${k} 값이 비었습니다`
    if (list.length > 1 && k !== spec.repeat) return `--${k} 는 한 번만 쓸 수 있습니다(여러 값을 받는 인자는 쉼표로 잇습니다)`
  }
  if (spec.oneOf && !spec.oneOf.some((k) => k in values)) return `${spec.oneOf.map((k) => `--${k}`).join(' 또는 ')} 가 필요합니다`
  const url = (values.url as string[] | undefined)?.[0]
  if (url !== undefined && spec.urlPrefix && !url.startsWith(spec.urlPrefix)) return `--url 은 ${spec.urlPrefix} 로 시작해야 합니다`
  return null
}

// 되풀이한 검색어를 하나씩 나눈 인자 묶음. 나눌 것이 없으면 받은 그대로 하나다
export function splitSearches(skill: string, args: string[]): { label: string; args: string[] }[] {
  const spec = LIST_SPECS[skill]
  if (!spec?.repeat || listArgsProblem(skill, args) !== null) return [{ label: '', args }]
  const rest: string[] = []
  const words: string[] = []
  for (const t of parse(spec, args).tokens) {
    if (t.kind !== 'option') continue
    if (t.name === spec.repeat) words.push((t.value as string).trim())
    else rest.push(t.rawName, ...(typeof t.value === 'string' ? [t.value] : []))
  }
  return [...new Set(words)].map((word) => ({ label: word, args: [`--${spec.repeat}`, word, ...rest] }))
}

// 검색마다 읽은 목록을 하나씩 번갈아 섞는다. 앞쪽 검색어가 한 실행의 몫을 다 쓰지 않게 하고, start 로 먼저 고를 검색을 돌린다
export function interleave<T extends { url: string }>(lists: T[][], start = 0): T[] {
  const turn = lists.length ? start % lists.length : 0
  const order = [...lists.slice(turn), ...lists.slice(0, turn)]
  const out = new Map<string, T>()
  for (let i = 0; i < Math.max(0, ...order.map((l) => l.length)); i++) {
    for (const l of order) {
      const it = l[i]
      if (it && !out.has(it.url)) out.set(it.url, it)
    }
  }
  return [...out.values()]
}
