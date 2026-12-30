import type { DefaultTreeAdapterTypes } from 'parse5'
import { login, unreadable } from './fetchPosting.ts'

type Node = DefaultTreeAdapterTypes.Node
export function linesOf(root: Node) {
  const parts: string[] = []
  const stack = [root]
  while (stack.length) {
    const n = stack.pop()!
    if ('value' in n) parts.push(n.value)
    if (['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'nav', 'footer'].includes(n.nodeName)) continue
    if ('attrs' in n && n.attrs.some(a => a.name === 'hidden' || (a.name === 'aria-hidden' && a.value === 'true'))) continue
    if (/^(p|li|br|div|h[1-6]|tr|hr|section|article|title|dt|dd|main)$/.test(n.nodeName)) parts.push('\n')
    if ('childNodes' in n) for (let i = n.childNodes.length - 1; i >= 0; i--) stack.push(n.childNodes[i]!)
  }
  return parts.join('').split('\n').map(clean).filter(Boolean)
}
export const clean = (s: string) => s.replace(/[\s\u200b]+/g, ' ').trim()
export function sections(lines: string[]) {
  const fields = { duties: [] as string[], requirements: [] as string[], preferred: [] as string[] }
  const hiring = { steps: [] as string[], notes: [] as string[] }
  let group: keyof typeof fields | 'hiring' | null = null
  for (const line of lines) {
    const key = line.replace(/[^가-힣]/g, '')
    if (/^(주요업무|담당업무|업무내용|입사시함께진행할업무예요|하는일)$/.test(key)) group = 'duties'
    else if (/^(자격요건|지원자격|필수요건|필수사항|이런분과함께하고싶어요|공통자격사항)$/.test(key)) group = 'requirements'
    else if (/^(우대사항|우대조건|우대요건|이런경험을우대해요)$/.test(key)) group = 'preferred'
    else if (/^((지원|채용)?전형(절차|과정)|채용절차|채용전형)$/.test(key)) group = 'hiring'
    else if (/^(안내사항|근무조건|복리후생|혜택|혜택및복지|기술스택|근무지역|근무지|지원방법|유의사항)$/.test(key)) group = null
    else if (group === 'hiring') {
      if (/[▶→>]/.test(line)) hiring.steps.push(...line.split(/[▶→>]/).map(clean).filter(Boolean))
      else hiring.notes.push(line)
    } else if (group && /[\p{L}\p{N}]/u.test(line)) fields[/우대$/.test(line) ? 'preferred' : group].push(line)
  }
  const body = lines.filter(l => /[\p{L}\p{N}]/u.test(l) && !/로딩|불러오|loading|불러올 수 없/i.test(l))
  if (body.length === 1 && /로그인(이 필요| 후)|로그인해 주세요/.test(body[0]!)) throw login()
  if (!body.length || (!Object.values(fields).some(a => a.length) && !body.some(l => l.length >= 15))) throw unreadable()
  return { ...fields, hiring, summary: fields.duties.length ? '' : body.join('\n').slice(0, 1500) }
}

