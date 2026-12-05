export function safeAttachmentName(value) {
  const leaf = String(value || '').split(/[/\\]/).pop().normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, '_').trim().replace(/^[. ]+|[. ]+$/g, '')
  const extension = leaf.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] || ''
  const stem = extension ? leaf.slice(0, -extension.length) : leaf
  return (Array.from(stem).slice(0, 160).join('').replace(/[. ]+$/g, '') || 'attachment') + extension.toLowerCase()
}

