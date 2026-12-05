import { attachmentPartPattern, emailAttachmentLimit, safeAttachmentName, validateAttachment } from '../services/emailAttachments.js'
import { decodeMimeHeader, emailBodyText, emailPartText } from './emailMime.js'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { ProviderError, providerJson, requestTimeout, requireConfig } from './http.js'

const root = 'https://gmail.googleapis.com/gmail/v1/users/me'
const address = z.string().email().max(254)

async function accessToken(env, fetcher) {
  if (env.getAccessToken) return env.getAccessToken()
  requireConfig(env, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'])
  const data = await providerJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token'
    })
  }, fetcher)
  if (!data.access_token) throw new ProviderError('Google did not return an access token')
  return data.access_token
}

function encodedSubject(subject) {
  const words = []
  let chunk = ''
  for (const character of subject) {
    if (Buffer.byteLength(chunk + character) > 42) {
      words.push(Buffer.from(chunk).toString('base64'))
      chunk = ''
    }
    chunk += character
  }
  if (chunk) words.push(Buffer.from(chunk).toString('base64'))
  return words.map(word => '=?UTF-8?B?' + word + '?=').join('\r\n ')
}

export const gmailAttachmentLimit = emailAttachmentLimit

function attachmentParts(payload) {
  if (!payload) return []
  if (payload.filename && typeof payload.partId === 'string' && attachmentPartPattern.test(payload.partId)) return [payload]
  return (payload.parts || []).flatMap(attachmentParts)
}

export async function readGmailAttachment(env, messageId, key, fetcher) {
  if (!attachmentPartPattern.test(key)) throw new ProviderError('Attachment not found', 404)
  let token = await accessToken(env, fetcher)
  let refreshed = false
  const get = async target => {
    try { return await providerJson(target, { headers: { Authorization: 'Bearer ' + token } }, fetcher) }
    catch (error) {
      if (error.providerStatus !== 401 || !env.getAccessToken || refreshed) throw error
      refreshed = true
      token = await env.getAccessToken(token)
      return providerJson(target, { headers: { Authorization: 'Bearer ' + token } }, fetcher)
    }
  }
  const target = root + '/messages/' + encodeURIComponent(messageId)
  const message = await get(target + '?format=full')
  const parts = attachmentParts(message.payload).filter(item => item.partId === key)
  if (parts.length !== 1) throw new ProviderError('Attachment not found', 404)
  const [part] = parts
  if (part.body?.size > gmailAttachmentLimit) throw new ProviderError('Attachment exceeds the 5 MiB limit.', 413)
  if (!Number.isInteger(part.body?.size) || part.body.size < 1) throw new ProviderError('Gmail did not provide valid attachment metadata.')
  const payload = part.body.attachmentId
    ? await get(target + '/attachments/' + encodeURIComponent(part.body.attachmentId))
    : part.body
  if (typeof payload.data !== 'string' || payload.data.length > Math.ceil(gmailAttachmentLimit * 4 / 3) + 4 ||
      !/^[A-Za-z0-9_-]+={0,2}$/.test(payload.data) || payload.data.replace(/=+$/, '').length % 4 === 1) {
    throw new ProviderError('Gmail did not provide a supported attachment')
  }
  const bytes = Buffer.from(payload.data, 'base64url')
  if (bytes.length !== part.body.size || (payload.size != null && bytes.length !== payload.size)) {
    throw new ProviderError('Gmail did not return the complete attachment')
  }
  return validateAttachment(bytes, decodeMimeHeader(part.filename), part.mimeType)
}

export async function syncGmailPage(env, pageToken, save, fetcher) {
  const token = await accessToken(env, fetcher)
  const headers = { Authorization: 'Bearer ' + token }
  const params = new URLSearchParams({ labelIds: 'INBOX', q: 'newer_than:7d', maxResults: '15' })
  if (pageToken) params.set('pageToken', pageToken)
  const data = await providerJson(root + '/messages?' + params, { headers }, fetcher)
  let imported = 0
  for (const item of data.messages || []) {
    const message = await providerJson(root + '/messages/' + encodeURIComponent(item.id) + '?format=full', { headers }, fetcher)
    const read = field => message.payload?.headers?.find(header => header.name.toLowerCase() === field)?.value || ''
    const from = read('from').trim()
    const sender = address.safeParse((from.match(/<([^<>]+)>\s*$/)?.[1] || from).toLowerCase())
    if (!sender.success || !message.id) continue
    await save({
      channel: 'Email', address: sender.data, customer: sender.data,
      eventId: 'gmail:' + message.id,
      providerMailbox: env.GOOGLE_MAILBOX_ADDRESS?.toLowerCase(),
      attachments: attachmentParts(message.payload).slice(0, 25).map(part => ({
        key: part.partId, name: safeAttachmentName(decodeMimeHeader(part.filename)), size: part.body?.size || 0
      })),
      body: [decodeMimeHeader(read('subject')), emailBodyText(message.payload, message.snippet, 4000)].filter(Boolean).join('\n\n').slice(0, 4000).trim() || 'Incoming email',
      providerId: message.id, threadId: message.threadId, subject: decodeMimeHeader(read('subject')), replyHeader: read('message-id')
    })
    imported++
  }
  return { imported, nextPageToken: data.nextPageToken || null }
}

export async function findSentGmailMessage(env, messageId, fetcher, timeoutMs) {
  const token = await accessToken(env, fetcher)
  const query = new URLSearchParams({
    labelIds: 'SENT', q: 'rfc822msgid:' + messageId, includeSpamTrash: 'true', maxResults: '1'
  })
  const data = await providerJson(root + '/messages?' + query, {
    headers: { Authorization: 'Bearer ' + token }
  }, fetcher, timeoutMs)
  if (Array.isArray(data?.messages)) {
    if (!data.messages.length) return null
    if (typeof data.messages[0]?.id === 'string' && data.messages[0].id) return { ...data.messages[0], gmailMessageId: messageId }
  } else if (data?.messages == null && data?.resultSizeEstimate === 0) return null
  throw new ProviderError('Gmail did not return a usable Sent lookup result')
}

export async function readGmailSentMetadata(settings, providerId) {
  const token = await accessToken(settings)
  const query = new URLSearchParams({ format: 'metadata', metadataHeaders: 'Message-ID' })
  const data = await providerJson(root + '/messages/' + encodeURIComponent(providerId) + '?' + query,
    { headers: { Authorization: 'Bearer ' + token } })
  const canonical = data?.payload?.headers?.find(header => header.name.toLowerCase() === 'message-id')?.value
  if (data?.id !== providerId || !/^<[^<>\s]+>$/.test(canonical || '')) {
    throw new ProviderError('Gmail did not provide a canonical Message-ID')
  }
  return canonical
}

export async function findRewrittenSentMessage(settings, intent, timeoutMs) {
  const to = address.safeParse(intent.recipient)
  const attemptedAt = +new Date(intent.attemptedAt)
  if (!to.success || !Number.isFinite(attemptedAt) || !intent.subject || typeof intent.body !== 'string') {
    throw new ProviderError('The original send details are incomplete. Review Gmail Sent before retrying.', 409)
  }
  const mailbox = settings.GOOGLE_MAILBOX_ADDRESS.trim().toLowerCase()
  const token = await accessToken(settings)
  const headers = { Authorization: 'Bearer ' + token }
  const from = Math.floor((attemptedAt - 60_000) / 1000)
  const until = Math.ceil((attemptedAt + 10 * 60_000) / 1000)
  const subject = value => String(value || '').replace(/^re:\s*/i, '').trim().slice(0, 96).toLowerCase()
  const text = value => String(value || '').replace(/\r\n/g, '\n').trim()
  let cursor
  const matches = new Map()
  for (let page = 0; page < 2; page++) {
    const query = new URLSearchParams({ labelIds: 'SENT', includeSpamTrash: 'true', maxResults: '12',
      q: `after:${from} before:${until} to:${to.data}` })
    if (cursor) query.set('pageToken', cursor)
    const list = await providerJson(root + '/messages?' + query, { headers }, undefined, timeoutMs)
    if ((!Array.isArray(list.messages) && list.resultSizeEstimate !== 0) || (list.messages || []).some(row => !row?.id)) {
      throw new ProviderError('Gmail returned an incomplete Sent search. Check delivery again before retrying.', 409)
    }
    for (let offset = 0; offset < (list.messages || []).length; offset += 4) {
      const batch = list.messages.slice(offset, offset + 4)
      const candidates = await Promise.all(batch.map(row => providerJson(root + '/messages/' + encodeURIComponent(row.id) + '?format=full', { headers }, undefined, timeoutMs)))
      for (const raw of candidates) {
        if (!raw?.id || !raw.payload) throw new ProviderError('Gmail did not return complete Sent metadata.', 409)
        const mail = normalizeGmailMessage(raw, mailbox)
        if (!mail || !mail.recipients.length) throw new ProviderError('Gmail did not return complete Sent metadata.', 409)
        if (!mail.recipients.includes(to.data.toLowerCase()) || subject(mail.subject) !== subject(intent.subject)) continue
        if (!mail.occurredAt) throw new ProviderError('A possible matching Gmail message has no verification timestamp.', 409)
        if (+mail.occurredAt < attemptedAt - 2000) continue
        const body = emailPartText(raw.payload, 'text/plain', 12_000)
        if (!body) throw new ProviderError('A possible matching Gmail message could not be verified.', 409)
        if (text(body) !== text(intent.body)) continue
        if (mail.attachments.length || intent.hasAttachment || (intent.threadId && intent.threadId !== mail.threadId)) {
          throw new ProviderError('A possible matching Gmail message requires manual review before retrying.', 409)
        }
        matches.set(mail.providerId, { id: mail.providerId, threadId: mail.threadId, sentAt: mail.occurredAt, gmailMessageId: mail.replyHeader })
      }
    }
    cursor = list.nextPageToken
    if (!cursor) {
      if (matches.size > 1) throw new ProviderError('Multiple matching messages were found in Gmail Sent. Review them before retrying.', 409)
      return matches.values().next().value || null
    }
  }
  throw new ProviderError('The Sent search could not be completed safely. Review Gmail before retrying.', 409)
}

export async function sendGmail(env, recipient, body, original, fetcher, attachment) {
  const to = address.parse(recipient)
  requireConfig(env, ['GOOGLE_MAILBOX_ADDRESS'])
  const mailbox = address.safeParse(env.GOOGLE_MAILBOX_ADDRESS)
  if (!mailbox.success) throw new ProviderError('The Gmail mailbox address is invalid', 503)
  let token = await accessToken(env, fetcher)
  const subjectText = (original.subject || 'Your enquiry').replace(/[\r\n]/g, ' ').slice(0, 100)
  const subject = encodedSubject(original.compose || /^re:/i.test(subjectText) ? subjectText : 'Re: ' + subjectText)
  const reference = /^<[^<>\s]+>$/.test(original.replyHeader || '') ? original.replyHeader : null
  const boundary = attachment ? 'nexus-' + randomBytes(18).toString('hex') : null
  const textHeaders = ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64']
  const headers = [
    'From: ' + mailbox.data, 'To: ' + to, 'Subject: ' + subject, 'MIME-Version: 1.0',
    ...(boundary ? ['Content-Type: multipart/mixed; boundary="' + boundary + '"'] : textHeaders),
    ...(original.messageId ? ['Message-ID: ' + original.messageId] : []),
    ...(reference ? ['In-Reply-To: ' + reference, 'References: ' + reference] : [])
  ]
  const encode = bytes => (bytes.toString('base64').match(/.{1,76}/g) || []).join('\r\n')
  const encoded = encode(Buffer.from(body))
  const contents = attachment ? [
    '--' + boundary, ...textHeaders, '', encoded, '--' + boundary,
    'Content-Type: ' + (attachment.mimetype === 'application/pdf' ? 'application/pdf' : 'application/octet-stream'), 'Content-Transfer-Encoding: base64',
    "Content-Disposition: attachment; filename*=UTF-8''" + encodeURIComponent(safeAttachmentName(attachment.originalname)).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16)),
    '', encode(attachment.buffer), '--' + boundary + '--', ''
  ].join('\r\n') : encoded
  const raw = Buffer.from(headers.join('\r\n') + '\r\n\r\n' + contents).toString('base64url')
  const post = async () => {
    if (original.beforeSend) await original.beforeSend()
    return providerJson(root + '/messages/send', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw, ...(reference && original.threadId ? { threadId: original.threadId } : {}) })
    }, fetcher, original.timeoutMs)
  }
  let data
  try {
    try { data = await post() }
    catch (error) {
      if (error.providerStatus !== 401 || !env.getAccessToken) throw error
      token = await env.getAccessToken(token)
      data = await post()
    }
    if (!data.id) throw new ProviderError('Gmail did not confirm acceptance')
  } catch (error) {
    error.gmailSendUncertain = !error.appointmentSuperseded && error.providerOperation !== 'token exchange' &&
      error.providerFailure !== 'UND_ERR_CONNECT_TIMEOUT' && !(error.providerStatus >= 400 && error.providerStatus < 500 && error.providerStatus !== 408)
    throw error
  }
  return original.returnMetadata ? { id: data.id, threadId: data.threadId } : data.id
}

function addresses(value) {
  return [...new Set((value || '').match(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w.-]+\.[A-Za-z]{2,}/g)
    ?.map(email => email.toLowerCase()).filter(email => address.safeParse(email).success) || [])].slice(0, 30)
}

export function normalizeGmailMessage(message, mailbox, labelId) {
  const read = field => message.payload?.headers?.find(header => header.name.toLowerCase() === field)?.value || ''
  const from = read('from')
  const sender = addresses(from).at(-1)
  const displayName = decodeMimeHeader(from.match(/^(.+?)\s*<[^<>]+>\s*$/)?.[1] || '').replace(/^"|"$/g, '')
  const senderName = displayName && /[\p{L}]/u.test(displayName) && !/[@<>\r\n]|^=\?/.test(displayName)
    ? displayName.slice(0, 120) : undefined
  if (!sender || !message.id) return null
  const labels = message.labelIds || []
  const recipients = addresses(read('to'))
  const cc = addresses(read('cc'))
  const direction = labels.includes('SENT') || sender === mailbox ? 'Outbound' : 'Inbound'
  const timestamp = Number(message.internalDate)
  return {
    channel: 'Email', direction, sender, senderName, recipients, cc, labels,
    address: direction === 'Inbound' ? sender : [...recipients, ...cc].find(email => email !== mailbox),
    labeled: Boolean(labelId && labels.includes(labelId)),
    automated: Boolean(read('list-id') || read('list-unsubscribe') || /^(bulk|list|junk)$/i.test(read('precedence')) ||
      (read('auto-submitted') && read('auto-submitted').toLowerCase() !== 'no') || /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon)@/i.test(sender)),
    providerMailbox: mailbox, providerId: message.id, threadId: message.threadId,
    subject: decodeMimeHeader(read('subject')).slice(0, 300), replyHeader: read('message-id').slice(0, 300),
    inReplyTo: (read('in-reply-to').match(/<[^<>\s]+>/) || [])[0],
    references: (read('references').match(/<[^<>\s]+>/g) || []).slice(-25),
    occurredAt: timestamp > 0 && timestamp < Date.now() + 86400000 ? new Date(timestamp) : undefined,
    body: emailBodyText(message.payload, message.snippet) || 'Email with no readable text',
    attachments: attachmentParts(message.payload).slice(0, 25).map(part => ({
      key: part.partId, name: safeAttachmentName(decodeMimeHeader(part.filename)), size: part.body?.size || 0
    }))
  }
}

export async function gmailThreadClient(settings, fetcher, { attempts = 2 } = {}) {
  let token = await accessToken(settings, fetcher)
  const mailbox = settings.GOOGLE_MAILBOX_ADDRESS?.trim().toLowerCase()
  if (!mailbox) throw new ProviderError('Configure the Gmail mailbox address before syncing', 503)
  let refreshed = false
  async function get(path, timeoutMs = requestTimeout(process.env.GMAIL_READ_TIMEOUT_MS, 8000), limit = attempts) {
    for (let attempt = 0; ; attempt++) {
      try { return await providerJson(root + path, { headers: { Authorization: 'Bearer ' + token } }, fetcher, timeoutMs) }
      catch (error) {
        if (error.providerStatus === 401 && !refreshed && settings.getAccessToken) {
          refreshed = true
          token = await settings.getAccessToken(token)
          attempt--
          continue
        }
        const transient = error.providerFailure || [408, 429].includes(error.providerStatus) || error.providerStatus >= 500
        if (!transient || attempt + 1 >= limit) {
          error.providerOperation = path.split('?')[0].split('/')[1]
          throw error
        }
        await new Promise(resolve => setTimeout(resolve, Math.max(500 * 2 ** attempt, error.retryAfterMs || 0)))
      }
    }
  }
  return {
    mailbox,
    async profile() { return get('/profile') },
    async watch(topicName) {
      return providerJson(root + '/watch', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ topicName })
      }, fetcher)
    },
    async history(startHistoryId, pageToken) {
      const params = new URLSearchParams({ startHistoryId, maxResults: '25' })
      params.append('historyTypes', 'messageAdded')
      params.append('historyTypes', 'labelAdded')
      if (pageToken) params.set('pageToken', pageToken)
      const result = await get('/history?' + params, requestTimeout(process.env.GMAIL_HISTORY_TIMEOUT_MS, 15_000), 3)
      if (!result || typeof result.historyId !== 'string' || (result.history != null && !Array.isArray(result.history))) {
        throw new ProviderError('Gmail returned an invalid history page')
      }
      return result
    },
    async labels() { return (await get('/labels')).labels || [] },
    async list(query, pageToken, labelId, maxResults = 12) {
      const params = new URLSearchParams({ q: query, maxResults: String(maxResults) })
      if (labelId) params.append('labelIds', labelId)
      if (pageToken) params.set('pageToken', pageToken)
      const result = await get('/threads?' + params)
      if (!result || (result.threads != null && !Array.isArray(result.threads))) throw new ProviderError('Gmail returned an invalid thread list')
      return result
    },
    async thread(threadId, labelId) {
      const result = await get('/threads/' + encodeURIComponent(threadId) + '?format=full')
      if (!Array.isArray(result?.messages)) throw new ProviderError('Gmail returned an invalid thread')
      return result.messages.map(message => normalizeGmailMessage(message, mailbox, labelId)).filter(Boolean)
    }
  }
}
