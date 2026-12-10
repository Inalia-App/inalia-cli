import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { CliError } from './errors'

const frontmatterPattern = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/

export function addInaliaAddon(content: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const match = content.match(frontmatterPattern)
  const doc = parseDocument(match ? match[1] : '')
  if (doc.errors.length)
    throw new CliError(`Invalid slide frontmatter: ${doc.errors[0].message}`, 'configuration')
  if (doc.contents !== null && !isMap(doc.contents))
    throw new CliError('Slide frontmatter must be a YAML mapping.', 'configuration')

  const addons = doc.get('addons', true)
  if (addons !== undefined && !isSeq(addons))
    throw new CliError('Frontmatter addons must be a YAML sequence.', 'configuration')

  // Slidev accepts both the full package name and its shorthand.
  if (addons?.items.some(item => isScalar(item) && ['inalia', 'slidev-addon-inalia'].includes(item.value as string)))
    return content

  if (addons)
    addons.add('slidev-addon-inalia')
  else
    doc.set('addons', ['slidev-addon-inalia'])

  const yaml = doc.toString().replace(/\r?\n/g, eol)
  const frontmatter = `---${eol}${yaml}---`
  return match
    ? frontmatter + content.slice(match[0].length)
    : frontmatter + eol + eol + content
}
