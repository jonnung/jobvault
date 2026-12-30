import { parse, parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { z } from 'zod'
import { job } from '../shared/schema/job.ts'
import { fetchPosting, login, PostingError, unreadable } from './fetchPosting.ts'
import { parseNinehire } from './ninehire.ts'
import { clean, linesOf, sections } from './postingText.ts'
import { extractPosting } from './extractPosting.ts'

type RecordValue = Record<string, unknown>
function record(x: unknown): RecordValue {
  return x && typeof x === 'object' && !Array.isArray(x) ? x as RecordValue : {}
}
const string = (v: unknown) => typeof v === 'string' ? clean(v) : ''
const list = (v: unknown) => Array.isArray(v) ? v : [v]

// JSON-LD는 문서에 들어 있는 값만 읽는다. 외부 @context, URL, 스크립트는 따라가지 않는다.
function inspect(doc: DefaultTreeAdapterTypes.Document) {
  const postings: RecordValue[] = []
  let password = false
  const stack: DefaultTreeAdapterTypes.Node[] = [doc]
  while (stack.length) {
    const n = stack.pop()!
    if ('childNodes' in n) for (const child of n.childNodes) stack.push(child)
    if (!('attrs' in n)) continue
    const attr = (key: string) => n.attrs.find(a => a.name === key)?.value
    if (n.tagName === 'input' && attr('type')?.toLowerCase() === 'password') password = true
    if (n.tagName !== 'script' || !attr('type')?.toLowerCase().startsWith('application/ld+json')) continue
    const child = n.childNodes[0]
    const raw = child && 'value' in child ? child.value.trim() : ''
    let data: unknown
    try { data = JSON.parse(raw || attr('textcontent') || '') } catch { continue }
    const pending = list(data)
    while (pending.length) {
      const obj = record(pending.pop())
      if (list(obj['@type']).includes('JobPosting')) postings.push(obj)
      for (const key of ['@graph', 'mainEntity']) if (obj[key]) for (const sub of list(obj[key])) pending.push(sub)
    }
  }
  if (postings.length > 1) throw new PostingError('unsupported', '공고가 여러 건입니다. 상세 링크 한 건을 넣어 주세요.')
  return { posting: postings[0], password }
}

function locationOf(place: unknown) {
  const address = record(place).address
  const a = record(address)
  return string(address) || [...new Set([a.addressRegion, a.addressLocality, a.streetAddress].map(string).filter(Boolean))].join(' ') || string(record(place).name)
}

function structured(p: RecordValue, lines: string[]) {
  const title = string(p.title)
  const companyName = string(record(p.hiringOrganization).name) || string(p.hiringOrganization)
  const description = linesOf(parseFragment(typeof p.description === 'string' ? p.description : ''))
  if (!title || !companyName || companyName.length > 200 || !description.length) return null
  // 랠릿 등은 description에 업무만 싣고 요건, 마감은 화면 본문에 따로 둔다.
  const start = lines.findIndex(l => /^(주요업무|담당업무|업무내용)$/.test(l.replace(/\s/g, '')))
  const fields = sections(start >= 0 ? lines.slice(start) : description)
  const requirements = list(p.qualifications).flatMap(x => linesOf(parseFragment(string(x))))
  if (!fields.requirements.length) fields.requirements = requirements
  const career = [title, ...fields.requirements].join('\n')
  const range = career.match(/(\d{1,2})\s*년?\s*[~–-]\s*(\d{1,2})\s*년/)
  const min = range?.[1] ?? career.match(/(?:경력\s*)?(\d{1,2})\s*년(?:차)?\s*이상/)?.[1]
  const max = range?.[2] ?? career.match(/(\d{1,2})\s*년(?:차)?\s*이하/)?.[1]
  const rolling = [...lines, ...description].some(l => /^(?:마감일|접수기간)?\s*[:：]?\s*(채용\s*시\s*마감|상시\s*(채용|모집)|until filled)$/i.test(l))
  const end = string(p.validThrough)
  const date = /^\d{4}-\d{2}-\d{2}(T|$)/.test(end) && !end.startsWith('9999-') ? z.iso.date().safeParse(end.slice(0, 10)).data : null
  const type = string(p.employmentType).toLowerCase().replaceAll('_', '-')
  return {
    title, companyName, ...fields,
    location: { text: list(p.jobLocation).map(locationOf).filter(Boolean).join(', '), coords: null },
    employmentType: job.shape.employmentType.catch('unknown').parse(type === 'contractor' ? 'contract' : type),
    deadline: { rolling, date: rolling ? null : date ?? null },
    experience: { min: min ? Number(min) : null, max: max ? Number(max) : null,
      any: /경력\s*무관/.test(career), newGradOk: /신입\s*(가능|지원)/.test(career) },
  }
}

export async function readPosting(root: string, value: string) {
  const { html, original, url } = await fetchPosting(value)
  if (/\.ninehire\.site$/.test(url.hostname) && /^\/job_posting\/[\w-]+\/?$/.test(url.pathname)) {
    const result = parseNinehire(html, url)
    result.source.url = original.href
    return result
  }
  const doc = parse(html)
  const { posting, password } = inspect(doc)
  const lines = linesOf(doc)
  const related = lines.findIndex(l => /^(비슷한 채용 공고|관련 공고|추천 공고|similar jobs|related jobs)$/i.test(l))
  if (related >= 0) lines.length = related
  const text = lines.join('\n').slice(0, 40000)
  if (!posting && (password || /로그인(이 필요| 후에?만)|로그인해 주세요|sign in to (view|continue)/i.test(text) ||
    (text.length < 100 && /로그인|sign in|log in/i.test(text)))) throw login()
  const parsed = posting && structured(posting, lines)
  if (!parsed && (text.length < 30 || /^(loading|로딩 중)\W*$/i.test(text))) throw unreadable()
  const fields = parsed || await extractPosting(root, text)
  const host = url.hostname.replace(/^www\./, '')
  const site = host === 'rallit.com' ? '랠릿' : host
  return { ...fields, source: { skill: 'source-url', site, url: original.href, postingId: null } }
}
