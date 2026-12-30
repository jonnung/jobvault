import { parse, parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { z } from 'zod'
import { job } from '../shared/schema/job.ts'
import { login, unreadable } from './fetchPosting.ts'
import { clean, linesOf, sections } from './postingText.ts'

type Node = DefaultTreeAdapterTypes.Node
const text = z.string().transform(clean).nullish()
const page = z.object({
  recruitment: z.object({
    addressKey: text, externalTitle: text, title: text, companyName: text,
    affiliation: z.object({ title: text }).nullish(),
    jobLocations: z.array(z.object({ placeName: text, addressName: text })).nullish(),
    employmentType: z.array(z.string()).nullish(),
    career: z.object({ type: text, range: z.object({
      over: z.int().positive().catch(0), below: z.int().positive().catch(0),
    }).nullish() }).nullish(),
    deadlineType: text, endAt: text, reception: z.object({ endAt: text }).nullish(),
  }),
  jobPosting: z.object({ content: z.string().max(300_000) }),
})

export function parseNinehire(html: string, url: URL) {
  const doc = parse(html)
  const stack: Node[] = [doc]
  let data = ''
  while (stack.length) {
    const n = stack.pop()!
    if ('attrs' in n && n.tagName === 'input' && n.attrs.some(a => a.name === 'type' && a.value === 'password')) throw login()
    if ('attrs' in n && n.tagName === 'script' && n.attrs.some(a => a.name === 'id' && a.value === '__NEXT_DATA__')) {
      const child = n.childNodes[0]
      if (child && 'value' in child) data = child.value
    }
    if ('childNodes' in n) for (const child of n.childNodes) stack.push(child)
  }
  const result = page.safeParse(data ? parseProps(data) : null)
  if (!result.success) {
    if (linesOf(doc).some(l => /^(Sign in|Log in)$|로그인(이 필요| 후)|로그인해 주세요/i.test(l) || (!data && l === '로그인'))) throw login()
    throw unreadable()
  }
  const { recruitment: r, jobPosting } = result.data
  const title = r.externalTitle || r.title
  const affiliation = r.affiliation?.title
  const companyName = affiliation && title?.startsWith('[' + affiliation + ']') ? affiliation : r.companyName || affiliation
  const postingId = url.pathname.split('/')[2]!
  if (!title || !companyName || companyName.length > 200 || (r.addressKey && postingId !== r.addressKey)) throw unreadable()
  const rolling = r.deadlineType === 'until_filled'
  const end = r.reception?.endAt || r.endAt
  const date = !rolling && end && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(end) && Number.isFinite(Date.parse(end))
    ? new Date(Date.parse(end) + 9 * 3600000).toISOString().slice(0, 10) : null
  const type = r.employmentType?.length === 1 ? r.employmentType[0]?.replace('_', '-') : null
  return {
    title, companyName, ...sections(linesOf(parseFragment(jobPosting.content))),
    source: { skill: 'source-ninehire', site: '나인하이어', url: url.href, postingId },
    location: { text: r.jobLocations?.map(l => l.placeName || l.addressName).filter(Boolean).join(', ') ?? '', coords: null },
    employmentType: job.shape.employmentType.catch('unknown').parse(type),
    experience: { min: r.career?.range?.over || null, max: r.career?.range?.below || null,
      any: r.career?.type === 'any', newGradOk: r.career?.type === 'newcomer' },
    deadline: { rolling, date },
  }
}

function parseProps(json: string) {
  try { return JSON.parse(json)?.props?.pageProps } catch { return null }
}
