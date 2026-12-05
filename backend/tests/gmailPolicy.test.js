import { classifyGmailThread, defaultGmailPolicy } from '../src/services/gmailPolicy.js'

const policy = defaultGmailPolicy('real-estate')
const inbound = overrides => ({
  subject: 'Hello', body: '', direction: 'Inbound', labels: ['INBOX'], ...overrides
})

test('requires contextual evidence before auto-importing an unfamiliar enquiry', () => {
  expect(classifyGmailThread([inbound({ body: 'property' })], policy)).toBe('skip')
  expect(classifyGmailThread([inbound({ body: 'I would like an apartment' })], policy)).toBe('review')
  expect(classifyGmailThread([inbound({ body: 'Can you arrange an apartment viewing?' })], policy)).toBe('import')
  expect(classifyGmailThread([inbound({ body: 'Can you arrange an apartment viewing?' })], { ...policy, mode: 'review' })).toBe('review')
})
test('known leads and tracked threads are eligible, but promotions and unrelated sent mail are excluded', () => {
  expect(classifyGmailThread([inbound({ body: 'Please call back' })], policy, { known: true })).toBe('import')
  expect(classifyGmailThread([inbound({ automated: true, body: 'Job alert: property and apartment viewing positions' })], policy, { known: true })).toBe('skip')
  expect(classifyGmailThread([inbound({ direction: 'Outbound' })], policy)).toBe('skip')
  expect(classifyGmailThread([inbound({ direction: 'Outbound' })], policy, { tracked: true })).toBe('import')
  expect(classifyGmailThread([inbound({ labels: ['TRASH'], labeled: true })], policy)).toBe('skip')
})
