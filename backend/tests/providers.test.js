import { createHmac } from 'node:crypto'
import { verifyMetaSignature, sendWhatsApp } from '../src/providers/whatsapp.js'
import { gmailThreadClient, syncGmailPage, sendGmail } from '../src/providers/gmail.js'
import { pickListing } from '../src/providers/openai.js'

const json = data => ({ ok: true, json: async () => data })

test('Meta verification uses the exact payload bytes', () => {
  const body = Buffer.from('{"test":true}')
  const signature = 'sha256=' + createHmac('sha256', 'fixture-secret').update(body).digest('hex')
  expect(verifyMetaSignature('fixture-secret', body, signature)).toBe(true)
  expect(verifyMetaSignature('fixture-secret', Buffer.from('{"test": true}'), signature)).toBe(false)
  expect(verifyMetaSignature('fixture-secret', body, 'sha256=bad')).toBe(false)
})

test('WhatsApp sends to the configured Graph version without returning credentials', async () => {
  const settings = { WHATSAPP_PHONE_NUMBER_ID: '12345', WHATSAPP_GRAPH_VERSION: 'v25.0', WHATSAPP_ACCESS_TOKEN: 'fixture-token' }
  const result = await sendWhatsApp(settings, '+12025550125', 'Hello', async (url, request) => {
    expect(url).toBe('https://graph.facebook.com/v25.0/12345/messages')
    expect(JSON.parse(request.body)).toMatchObject({ to: '12025550125', text: { body: 'Hello' } })
    return json({ messages: [{ id: 'wamid.test' }] })
  })
  expect(result).toBe('wamid.test')
  await expect(sendWhatsApp({ ...settings, WHATSAPP_GRAPH_VERSION: 'invalid' }, '+12025550125', 'Hello')).rejects.toMatchObject({ status: 503 })
})

const google = {
  GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret',
  GOOGLE_REFRESH_TOKEN: 'fixture-refresh', GOOGLE_MAILBOX_ADDRESS: 'desk@example.test'
}
test('Gmail refreshes OAuth, reads a message page, and sends a MIME reply in its thread', async () => {
  const messages = []
  const saved = await syncGmailPage(google, undefined, message => messages.push(message), async (url, request) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      expect(request.body.get('grant_type')).toBe('refresh_token')
      return json({ access_token: 'fixture-access' })
    }
    if (url.includes('/messages?')) return json({ messages: [{ id: 'mail-1' }], nextPageToken: 'page-2' })
    return json({ id: 'mail-1', threadId: 'thread-1', payload: {
      mimeType: 'text/plain', body: { data: Buffer.from('Please call me').toString('base64url') },
      headers: [{ name: 'From', value: 'Customer <customer@example.test>' }, { name: 'Subject', value: 'Viewing' },
        { name: 'Message-ID', value: '<message@example.test>' }]
    } })
  })
  expect(saved).toEqual({ imported: 1, nextPageToken: 'page-2' })
  expect(messages[0]).toMatchObject({ address: 'customer@example.test', body: 'Viewing\n\nPlease call me', eventId: 'gmail:mail-1' })
  const id = await sendGmail(google, messages[0].address, 'Yes', messages[0], async (url, request) => {
    if (url.includes('oauth2.googleapis.com')) return json({ access_token: 'fixture-access' })
    const { raw, threadId } = JSON.parse(request.body)
    expect(threadId).toBe('thread-1')
    const decoded = Buffer.from(raw, 'base64url').toString()
    expect(decoded).toContain('To: customer@example.test\r\n')
    expect(decoded).toContain('In-Reply-To: <message@example.test>')
    return json({ id: 'sent-1' })
  })
  expect(id).toBe('sent-1')
})

test('OpenAI receives only allowed candidate fields and an unknown reference is rejected', async () => {
  const options = [{ reference: 'PROP-1', score: 2, price: 500, title: 'Private fixture' }]
  const env = { OPENAI_API_KEY: 'fixture-key', OPENAI_MODEL: 'fixture-model' }
  const respond = reference => async (url, request) => {
    expect(url).toBe('https://api.openai.com/v1/responses')
    const body = JSON.parse(request.body)
    expect(body.store).toBe(false)
    expect(JSON.parse(body.input)).toEqual([{ reference: 'PROP-1', score: 2, price: 500 }])
    return json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify({ reference }) }] }] })
  }
  await expect(pickListing(env, options, respond('PROP-1'))).resolves.toEqual(options[0])
  await expect(pickListing(env, options, respond('OTHER'))).rejects.toMatchObject({ status: 502 })
})

test('Gmail History retries a transient read and reports sanitized transport errors', async () => {
  const settings = { GOOGLE_MAILBOX_ADDRESS: 'fixture@example.test', getAccessToken: async () => 'fixture-token' }
  let attempts = 0
  const client = await gmailThreadClient(settings, async () => {
    if (++attempts === 1) throw new DOMException('request timed out', 'TimeoutError')
    return json({ historyId: '42' })
  })
  await expect(client.history('41')).resolves.toEqual({ historyId: '42' })
  expect(attempts).toBe(2)

  const broken = await gmailThreadClient(settings, async () => {
    throw Object.assign(new Error('private transport details'), { cause: { code: 'ECONNRESET' } })
  })
  await expect(broken.history('41')).rejects.toMatchObject({
    providerOperation: 'history', providerFailure: 'ECONNRESET',
    message: 'The provider response could not be confirmed'
  })
})


test('retries a Google token exchange only after a pre-connection timeout', async () => {
  const { googleToken } = await import('../src/providers/googleOAuth.js')
  const settings = { GOOGLE_CLIENT_ID: 'mock', GOOGLE_CLIENT_SECRET: 'mock' }
  let calls = 0
  const fetcher = async () => {
    if (++calls === 1) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
    return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }))
  }
  await expect(googleToken(settings, { grant_type: 'authorization_code', code: 'mock' }, fetcher))
    .resolves.toMatchObject({ access_token: 'mock-token' })
  expect(calls).toBe(2)
  calls = 0
  await expect(googleToken(settings, { grant_type: 'authorization_code', code: 'mock' }, async () => {
    calls++
    throw new DOMException('response timeout', 'TimeoutError')
  })).rejects.toMatchObject({ providerOperation: 'token exchange', providerFailure: 'timeout' })
  expect(calls).toBe(1)
})


test('supports fixed discounts and exact tax-inclusive totals in minor units', async () => {
  const { calculateQuote } = await import('../src/services/quotations.js')
  const lines = [{ unitPriceMinor: 100, quantity: 1 }]
  expect(calculateQuote({ lines, discountMode: 'fixed', discountMinor: 10, taxBps: 500 }))
    .toEqual({ subtotal: 100, discount: 10, tax: 5, total: 95 })
  expect(calculateQuote({ lines, discountMode: 'target', targetTotalMinor: 95, taxBps: 500 }))
    .toEqual({ subtotal: 100, discount: 10, tax: 5, total: 95 })
  expect(() => calculateQuote({ lines, discountMode: 'target', targetTotalMinor: 10, taxBps: 500 })).toThrow('tax rounding')
  expect(() => calculateQuote({ lines, discountMode: 'fixed', discountMinor: 101 })).toThrow('subtotal')
})

test('classifies current quotation reply intent without using quoted text or treating conditions as acceptance', async () => {
  const { analyseQuotationReply } = await import('../src/services/negotiation.js')
  const quote = { currency: 'AED', amounts: { total: 319970000 } }
  for (const [text, type] of [
    ['I accept at AED 3,199,700. Please send payment instructions.', 'acceptance'],
    ['I accept. Only if you lower the price.', 'ambiguous'],
    ['I accept at USD 3,199,700.', 'ambiguous'],
    ['I am not sure we will proceed.', 'ambiguous'],
    ['I cannot accept the quotation.', 'rejection'],
    ['How do I pay?', 'payment'],
    ['Could you accept AED 3,100,000?', 'counteroffer'],
    ['Thanks for sending this.\n\nOn Monday the agent wrote:\n> I accept at AED 3,199,700.', 'ambiguous']
  ]) expect(analyseQuotationReply(text, quote).type).toBe(type)
})


test('distinguishes reservation reports, enquiries, documents, cancellation and price offers', async () => {
  const { analyseQuotationReply } = await import('../src/services/negotiation.js')
  const quote = { currency: 'AED', amounts: { total: 319970000 } }
  const reservation = { status: 'Approved', bookingMinor: 5000000 }
  const cases = [
    ['I have made a simulated booking payment of AED 50,000. Payment reference DEMO-PAY-1001.', 'paymentSubmission'],
    ['Can I pay the AED 50,000 booking deposit tomorrow?', 'payment'],
    ['Please find attached my passport and signed reservation form.', 'documents'],
    ['Please cancel my reservation.', 'cancellation'],
    ['Could you accept AED 3,100,000 for the property?', 'counteroffer'],
    ['Please send the payment instructions.\n\nOn Monday the agent wrote:\n> Payment reference DEMO-PAY-1001', 'payment']
  ]
  for (const [reply, type] of cases) {
    expect(analyseQuotationReply(reply, quote, reservation).type).toBe(type)
  }
})


test('builds document requests from the current checklist and separates validation failures', async () => {
  const { communicationDraft } = await import('../src/routes/quotationReservations.js')
  const context = {
    quote: { productTitle: 'Family Villa', createdAt: new Date('2026-12-04'), _id: '1234567890' },
    row: { documents: [], bookingMinor: 5000000, paymentStatus: 'Verified',
      documentation: { startedAt: new Date(), checklist: [
        { name: 'Passport copy', required: true, status: 'Pending' },
        { name: 'Mortgage letter', required: false, status: 'Rejected' },
        { name: 'Identity card', required: true, status: 'Submitted' },
        { name: 'Proof of address', required: true, status: 'Verified' }
      ] } },
    org: { name: 'Company', reservationSettings: { instructions: 'Use the company portal.' } },
    lead: { name: 'Customer' }
  }
  const draft = communicationDraft(context, 'Documents')
  expect(draft).toContain('Mandatory documents:\n- Passport copy')
  expect(draft).toContain('Optional documents, if applicable:\n- Mortgage letter')
  expect(draft).toContain('Use the company portal.')
  expect(draft).not.toMatch(/Identity card|Proof of address/)
  expect(() => communicationDraft(context, 'Payment')).toThrow('no outstanding booking payment')
  context.org.reservationSettings.instructions = '   '
  expect(() => communicationDraft(context, 'Instructions')).toThrow('Save verified company instructions')
  expect(communicationDraft(context, 'Documents')).toContain('submitting a document securely')
  context.row.documentation.checklist = [{ name: 'Identity card', required: true, status: 'Submitted' }]
  expect(() => communicationDraft(context, 'Documents')).toThrow('awaiting review')
})


test('does not show payment-request text for document submissions containing a booking receipt', async () => {
  const { analyseQuotationReply } = await import('../src/services/negotiation.js')
  const result = analyseQuotationReply('Please find attached my passport and booking payment receipt. Can you confirm the payment receipt is readable?',
    { currency: 'AED', amounts: { total: 319970000 } })
  expect(result.type).toBe('documents')
  expect(result.paymentRequest).toBeUndefined()
})
