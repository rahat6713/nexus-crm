const englishReply = /^\s*on\s.+\bwrote:\s*$/iu
const localizedReply = [
  /^\s*le\s.+\ba écrit\s*:\s*$/iu,
  /^\s*el\s.+\bescribi[oó]\s*:\s*$/iu,
  /^\s*am\s.+\bschrieb\s.+:\s*$/iu,
  /^\s*em\s.+\bescreveu\s*:\s*$/iu,
  /^\s*il\s.+\bha scritto\s*:\s*$/iu,
  /^\s*(?:في|بتاريخ)\s.+(?:كتب|كتبت)(?:\s.+)?\s*[:：]\s*$/u,
  /^\s*.+(?:写道|寫道)\s*[:：]\s*$/u,
  /^\s*.+(?:さんは書きました|のメール)\s*[:：]\s*$/u
]
const forwarded = /^\s*-{2,}\s*(?:original message|forwarded message|message d'origine|mensaje original|ursprüngliche nachricht|الرسالة الأصلية)\s*-{2,}/iu
const from = /^\s*(?:from|de|von|من|发件人|差出人)\s*[:：]/iu
const envelope = /^\s*(?:sent|subject|to|envoyé|objet|à|enviado|asunto|para|gesendet|betreff|إلى|الموضوع|发送时间|主题)\s*[:：]/iu

export function splitEmailReply(body = '') {
  const lines = String(body).replace(/\r\n?/g, '\n').split('\n')
  const boundary = lines.findIndex((line, index) => {
    if (/^\s*>/.test(line) || forwarded.test(line) || /^\s*begin forwarded message:/i.test(line)) return true
    const folded = [line, ...lines.slice(index + 1, index + 3)].join(' ').trim()
    if (englishReply.test(line) || (/^\s*on\s/i.test(line) && englishReply.test(folded)) || localizedReply.some(pattern => pattern.test(line))) return true
    return from.test(line) && lines.slice(index + 1, index + 5).some(next => envelope.test(next))
  })
  return boundary < 0 ? { reply: lines.join('\n').trim(), quoted: '' }
    : { reply: lines.slice(0, boundary).join('\n').trim(), quoted: lines.slice(boundary).join('\n').trim() }
}
