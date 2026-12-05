import { parseFragment } from 'parse5'

const maxEncodedBytes = 256 * 1024
const omitted = new Set(['head', 'title', 'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'svg', 'math', 'template'])
const blocks = new Set(['p', 'div', 'section', 'article', 'li', 'ul', 'ol', 'table', 'tr', 'hr', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const attribute = (node, name) => node.attrs?.find(item => item.name === name)?.value || ''
const header = (payload, field) => payload.headers?.find(row => row.name.toLowerCase() === field)?.value || ''

function decode(bytes, charset) {
  try { return new TextDecoder(charset || 'utf-8').decode(bytes) }
  catch { return new TextDecoder().decode(bytes) }
}

export function decodeMimeHeader(value) {
  return value.replace(/(\?=)\s+(?==\?)/g, '$1').replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (match, charset, encoding, text) => {
    try {
      const bytes = encoding.toLowerCase() === 'b' ? Buffer.from(text, 'base64')
        : Buffer.from(text.replace(/_/g, ' ').replace(/=([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1')
      return decode(bytes, charset)
    } catch { return match }
  }).replace(/[\r\n]+/g, ' ').trim()
}

export function htmlEmailText(html) {
  const tree = parseFragment(String(html).slice(0, maxEncodedBytes))
  const segments = []
  const append = text => segments.push(text)
  function visit(node, quote = false, depth = 0) {
    if (depth > 80 || omitted.has(node.tagName) || node.nodeName === '#comment') return
    if (node.nodeName === '#text') { append(node.value.replace(/\s+/g, ' ')); return }
    const style = attribute(node, 'style')
    if (/\b(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style) ||
        node.attrs?.some(item => item.name === 'hidden') || attribute(node, 'aria-hidden') === 'true') return
    const block = blocks.has(node.tagName)
    const isQuote = node.tagName === 'blockquote' || /(?:^|\s)(?:gmail_quote|yahoo_quoted|protonmail_quote)(?:\s|$)/i.test(attribute(node, 'class')) ||
      /^(?:divRplyFwdMsg|appendonsend)$/i.test(attribute(node, 'id'))
    if (isQuote && !quote) {
      const start = segments.length
      for (const child of node.childNodes || []) visit(child, true, depth + 1)
      const quoted = segments.splice(start).join('').trim()
      if (quoted) append('\n' + quoted.split('\n').map(line => '> ' + line.trim()).join('\n') + '\n')
      return
    }
    if (block || node.tagName === 'br') append('\n')
    for (const child of node.childNodes || []) visit(child, quote, depth + 1)
    if (block) append('\n')
    else if (node.tagName === 'td' || node.tagName === 'th') append(' ')
  }
  visit(tree)
  return segments.join('').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n')
    .replace(/[\t ]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function emailPartText(payload, type, limit) {
  if (!payload || payload.filename || /^attachment\b/i.test(header(payload, 'content-disposition'))) return ''
  if (payload.mimeType === type && payload.body?.data) {
    const contentType = header(payload, 'content-type')
    const charset = /charset\s*=\s*["']?([^"'\s;]+)/i.exec(contentType)?.[1]
    const value = decode(Buffer.from(payload.body.data.slice(0, maxEncodedBytes), 'base64url'), charset)
    return (type === 'text/html' ? htmlEmailText(value) : value).slice(0, limit)
  }
  if (payload.mimeType === 'message/rfc822') return ''
  for (const part of payload.parts || []) {
    const text = emailPartText(part, type, limit)
    if (text.trim()) return text
  }
  return ''
}

export function emailBodyText(payload, snippet, limit = 12000) {
  return (emailPartText(payload, 'text/plain', limit).trim() || emailPartText(payload, 'text/html', limit).trim() ||
    String(snippet || '').slice(0, limit).trim()).replace(/\u0000/g, '')
}
