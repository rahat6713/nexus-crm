import { createCipheriv, randomBytes } from 'node:crypto'
import { validateAttachment, safeAttachmentName, documentTypes, emailAttachmentLimit } from '../src/services/emailAttachments.js'
import { normalizeGmailMessage, readGmailAttachment } from '../src/providers/gmail.js'
import { decodeMimeHeader } from '../src/providers/emailMime.js'
import { splitEmailReply } from '../../shared/emailReply.mjs'
import { appointmentMessage, supportMessage } from '../src/services/emailTemplates.js'
import { seal, unseal } from '../src/services/gmailCrypto.js'

const textBody = text => ({ data: Buffer.from(text).toString('base64url') })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=', 'base64')

test('allows only validated bytes, expected MIME and safe filenames', () => {
  expect(safeAttachmentName('../bad\\file\u202epath.PNG')).toBe('file_path.png')
  expect(validateAttachment(png, 'photo.PNG', 'image/png')).toMatchObject({ name: 'photo.png', mime: 'image/png' })
  expect(() => validateAttachment(png.subarray(0, 26), 'photo.png', 'image/png')).toThrow('unsupported')
  expect(() => validateAttachment(png, 'photo.pdf', 'application/pdf')).toThrow('unsupported')
  expect(() => validateAttachment(png, 'photo.png', 'text/html')).toThrow('unsupported')
  expect(() => validateAttachment(Buffer.from('<svg/>'), 'image.svg', 'image/svg+xml')).toThrow('unsupported')
  expect(() => validateAttachment(Buffer.from('<!doctype html><script>example</script>'), 'message.txt')).toThrow('unsupported')
  expect(() => validateAttachment(Buffer.from([255, 254, 0]), 'text.txt')).toThrow('unsupported')
  expect(() => validateAttachment(Buffer.from('Hello'), 'txt')).toThrow('unsupported')
  expect(() => validateAttachment(Buffer.from('مرحبا'), 'text.txt', 'text/plain', documentTypes)).toThrow('PDF, PNG, or JPEG')
  expect(() => validateAttachment(Buffer.alloc(emailAttachmentLimit + 1), 'large.txt')).toThrow('limit')
  expect(validateAttachment(Buffer.alloc(emailAttachmentLimit, 65), 'limit.txt').bytes).toHaveLength(emailAttachmentLimit)
})

test('Gmail attachment access rejects duplicate part IDs and incomplete provider payloads', async () => {
  const settings = { getAccessToken: async () => 'test-token' }
  const part = { filename: 'plain.txt', partId: '1.2', mimeType: 'text/plain', body: { ...textBody('hello'), size: 5 } }
  const response = payload => async () => new Response(JSON.stringify({ payload }))
  await expect(readGmailAttachment(settings, 'message', '1.2', response({ parts: [part] }))).resolves
    .toMatchObject({ name: 'plain.txt', mime: 'text/plain' })
  await expect(readGmailAttachment(settings, 'message', '1.2', response({ parts: [part, part] }))).rejects
    .toMatchObject({ status: 404 })
  await expect(readGmailAttachment(settings, 'message', '1.2', response({ parts: [{ ...part, body: { ...part.body, size: 6 } }] })))
    .rejects.toThrow('complete attachment')
})

test('converts HTML mail into inert readable text and separates multilingual quote blocks', () => {
  const mail = normalizeGmailMessage({ id: 'mail', payload: { mimeType: 'text/html', body: textBody(
    '<p>مرحبًا &amp; bienvenue</p><img src="https://example.test/pixel" onerror="bad()"><script>unreadable script</script>' +
    '<div hidden>tracking metadata</div><div class="gmail_quote"><div>Envoyé par le client</div><p>Ancien message</p></div>'
  ), headers: [{ name: 'From', value: 'Customer <person@example.test>' },
    { name: 'Subject', value: '=?UTF-8?B?' + Buffer.from('عرض أسعار').toString('base64') + '?=' }] } }, 'desk@example.test')
  expect(mail.subject).toBe('عرض أسعار')
  expect(mail.body).not.toMatch(/https:|script|tracking metadata|onerror/)
  expect(splitEmailReply(mail.body)).toMatchObject({ reply: 'مرحبًا & bienvenue', quoted: expect.stringContaining('Ancien message') })
  expect(splitEmailReply('Oui merci.\nLe lundi, Jean a écrit :\nHistorique')).toEqual({
    reply: 'Oui merci.', quoted: 'Le lundi, Jean a écrit :\nHistorique'
  })
  expect(splitEmailReply('شكرا\nفي الاثنين كتب أحمد:\nالسابق').reply).toBe('شكرا')
  expect(decodeMimeHeader('=?ISO-8859-1?Q?Caf=E9?=')).toBe('Café')
})

test('uses readable plain text when supplied and skips attached text', () => {
  const payload = { mimeType: 'multipart/alternative', parts: [
    { mimeType: 'text/plain', filename: 'note.txt', body: textBody('Attachment only') },
    { mimeType: 'text/html', body: textBody('<p>HTML version</p>') },
    { mimeType: 'text/plain', body: textBody('Plain version') }
  ], headers: [{ name: 'From', value: 'customer@example.test' }] }
  expect(normalizeGmailMessage({ id: 'mail', payload }, 'desk@example.test').body).toBe('Plain version')
})

test('reads legacy and versioned Gmail ciphertext through rotation without crossing tenant contexts', () => {
  const original = process.env.ENCRYPTION_KEY
  const previous = process.env.GMAIL_PREVIOUS_ENCRYPTION_KEY
  const oldKey = randomBytes(32)
  process.env.ENCRYPTION_KEY = oldKey.toString('hex')
  const context = 'gmail:org-one:refresh'
  const legacyIv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', oldKey, legacyIv)
  cipher.setAAD(Buffer.from(context))
  const encrypted = Buffer.concat([cipher.update('legacy secret'), cipher.final()])
  const legacy = [legacyIv, cipher.getAuthTag(), encrypted].map(value => value.toString('base64url')).join('.')
  try {
    const versioned = seal('versioned secret', context)
    process.env.GMAIL_PREVIOUS_ENCRYPTION_KEY = oldKey.toString('hex')
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex')
    expect(unseal(legacy, context)).toBe('legacy secret')
    expect(unseal(versioned, context)).toBe('versioned secret')
    expect(() => unseal(versioned, 'gmail:org-two:refresh')).toThrow('could not be read')
    const rotated = seal('rotated secret', context)
    delete process.env.GMAIL_PREVIOUS_ENCRYPTION_KEY
    expect(unseal(rotated, context)).toBe('rotated secret')
    expect(() => unseal(versioned, context)).toThrow('could not be read')
  } finally {
    if (original === undefined) delete process.env.ENCRYPTION_KEY
    else process.env.ENCRYPTION_KEY = original
    if (previous === undefined) delete process.env.GMAIL_PREVIOUS_ENCRYPTION_KEY
    else process.env.GMAIL_PREVIOUS_ENCRYPTION_KEY = previous
  }
})

test('contextual templates use the supplied timezone and exclude internal support notes', () => {
  const reminder = appointmentMessage({ startsAt: new Date('2026-12-04T09:00:00Z'),
    customerName: 'Test customer', kind: 'Viewing', productTitle: 'Family Villa' }, 'Reminder', 'Asia/Dubai')
  expect(reminder.body).toContain('Asia/Dubai')
  expect(reminder.body).toContain('Family Villa')
  expect(reminder.body).toContain('is coming up')
  expect(reminder.body).not.toMatch(/Location:|undefined/)
  const draft = supportMessage({ customerName: 'Test customer', subject: 'Handover',
    resolution: 'Internal investigation only', customerResolution: 'The handover was confirmed.' }, 'Resolution confirmation', 'SUP-TEST')
  expect(draft).toContain('The handover was confirmed.')
  expect(draft).toContain('SUP-TEST')
  expect(draft).not.toContain('Internal investigation only')
})
