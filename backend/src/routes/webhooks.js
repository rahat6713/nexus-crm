import express, { Router } from 'express'
import twilio from 'twilio'
import { env } from '../config/env.js'
import { Message } from '../models/index.js'
import { ProviderError, requireConfig } from '../providers/http.js'
import { verifyMetaSignature } from '../providers/whatsapp.js'
import { liveTenant } from '../services/integrations.js'
import { captureEnquiry } from '../services/intake.js'

export const webhooks = Router()
const phone = /^\+[1-9]\d{7,14}$/
const sid = /^CA[a-f\d]{32}$/i
const metaStatus = { sent: 'Accepted', delivered: 'Delivered', read: 'Delivered', failed: 'Failed' }

webhooks.get('/whatsapp', async (req, res) => {
  await liveTenant('WhatsApp')
  requireConfig(env, ['WHATSAPP_VERIFY_TOKEN'])
  if (req.query['hub.mode'] !== 'subscribe' || req.query['hub.verify_token'] !== env.WHATSAPP_VERIFY_TOKEN ||
      typeof req.query['hub.challenge'] !== 'string' || !/^\d{1,64}$/.test(req.query['hub.challenge'])) return res.sendStatus(403)
  res.type('text/plain').send(req.query['hub.challenge'])
})
webhooks.post('/whatsapp', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
  requireConfig(env, ['WHATSAPP_APP_SECRET', 'WHATSAPP_PHONE_NUMBER_ID'])
  if (!verifyMetaSignature(env.WHATSAPP_APP_SECRET, req.body, req.get('X-Hub-Signature-256'))) return res.sendStatus(403)
  const tenant = await liveTenant('WhatsApp')
  let data
  try { data = JSON.parse(req.body.toString('utf8')) } catch { return res.sendStatus(400) }
  if (data?.object !== 'whatsapp_business_account') return res.sendStatus(204)
  for (const entry of Array.isArray(data.entry) ? data.entry : []) {
    if (env.WHATSAPP_BUSINESS_ACCOUNT_ID && entry.id !== env.WHATSAPP_BUSINESS_ACCOUNT_ID) continue
    for (const change of entry.changes || []) {
      const value = change.value
      if (change.field !== 'messages' || value?.metadata?.phone_number_id !== env.WHATSAPP_PHONE_NUMBER_ID) continue
      for (const message of value.messages || []) {
        const address = '+' + message.from
        if (!phone.test(address) || typeof message.id !== 'string' || message.id.length > 255) continue
        const name = value.contacts?.find(contact => contact.wa_id === message.from)?.profile?.name
        const text = message.type === 'text' && typeof message.text?.body === 'string' ? message.text.body.trim().slice(0, 4000) : ''
        const timestamp = Number(message.timestamp)
        const now = Date.now()
        const providerTime = Number.isFinite(timestamp) && timestamp > 0 && timestamp * 1000 <= now + 60_000
          ? new Date(Math.min(timestamp * 1000, now)) : undefined
        try {
          await captureEnquiry(tenant, {
            channel: 'WhatsApp', address, customer: typeof name === 'string' && name.trim() ? name.trim() : address,
            eventId: 'meta:' + message.id, body: text || 'Incoming WhatsApp attachment or interactive message',
            providerId: message.id, providerTime
          })
        } catch (error) {
          if (error.status !== 409) throw error
        }
      }
      for (const status of value.statuses || []) {
        const next = metaStatus[status.status]
        if (!next || typeof status.id !== 'string') continue
        await Message.updateOne({
          ...tenant, channel: 'WhatsApp', direction: 'Outbound',
          $or: [{ providerId: status.id }, ...(typeof status.biz_opaque_callback_data === 'string' && /^out:[a-f0-9-]{36}$/i.test(status.biz_opaque_callback_data)
            ? [{ eventId: status.biz_opaque_callback_data }] : [])],
          deliveryStatus: { $in: next === 'Delivered' ? ['Sending', 'Accepted', 'Unknown', 'Failed'] : ['Sending', 'Accepted', 'Unknown'] }
        }, { $set: { deliveryStatus: next, providerId: status.id } })
      }
    }
  }
  res.sendStatus(204)
})

function callbackUrl(path) {
  requireConfig(env, ['BACKEND_URL'])
  const base = new URL(env.BACKEND_URL)
  if (base.protocol !== 'https:' && env.NODE_ENV !== 'test') throw new ProviderError('Twilio requires a public HTTPS backend URL', 503)
  return new URL(path, base.origin).href
}
webhooks.use('/twilio', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res, next) => {
  requireConfig(env, ['TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'TWILIO_PHONE_NUMBER'])
  if (!req.body || req.body.AccountSid !== env.TWILIO_ACCOUNT_SID || !sid.test(req.body.CallSid || '') ||
      !twilio.validateRequest(env.TWILIO_AUTH_TOKEN, req.get('X-Twilio-Signature') || '', callbackUrl(req.originalUrl), req.body)) {
    return res.sendStatus(403)
  }
  req.providerTenant = await liveTenant('Call')
  next()
})

const voice = () => new twilio.twiml.VoiceResponse()
const xml = (res, response) => res.type('text/xml').send(response.toString())
async function captureCall(req, discriminator, body) {
  if (!phone.test(req.body.From || '')) return
  try {
    await captureEnquiry(req.providerTenant, {
      channel: 'Call', address: req.body.From, customer: req.body.From, body,
      eventId: `twilio:${req.body.CallSid}:${discriminator}`, providerId: req.body.CallSid
    })
  } catch (error) {
    if (error.status !== 409) throw error
  }
}
webhooks.post('/twilio/incoming-call', async (req, res) => {
  if (req.body.To !== env.TWILIO_PHONE_NUMBER) return res.sendStatus(403)
  await captureCall(req, 'incoming', 'Incoming phone call')
  const response = voice()
  response.gather({ numDigits: 1, timeout: 5, action: callbackUrl('/webhooks/twilio/ivr'), method: 'POST', actionOnEmptyResult: true })
    .say('Press 1 for sales or 2 for customer support.')
  xml(res, response)
})
webhooks.post('/twilio/ivr', async (req, res) => {
  const digit = req.body.Digits
  const response = voice()
  if (digit !== '1' && digit !== '2') {
    await captureCall(req, 'no-selection', 'Call ended without an IVR selection')
    response.say('No department was selected. Please call again.')
    response.hangup()
    return xml(res, response)
  }
  const department = digit === '1' ? 'Sales' : 'Customer support'
  const number = digit === '1' ? env.TWILIO_SALES_NUMBER : env.TWILIO_SUPPORT_NUMBER
  await captureCall(req, 'ivr-' + digit, `Selected ${department}`)
  if (phone.test(number || '') && number !== env.TWILIO_PHONE_NUMBER) {
    response.dial({ action: callbackUrl('/webhooks/twilio/dial-status'), method: 'POST', timeout: 20 }).number(number)
  } else {
    response.say(`${department} is unavailable. Please call again later.`)
    response.hangup()
  }
  xml(res, response)
})
webhooks.post('/twilio/dial-status', async (req, res) => {
  const condition = ['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(req.body.DialCallStatus)
    ? req.body.DialCallStatus : 'unknown'
  await captureCall(req, 'dial-' + condition, `Department call outcome: ${condition}`)
  const response = voice()
  if (condition !== 'completed') response.say('No agent could take your call. Please call again later.')
  response.hangup()
  xml(res, response)
})
webhooks.post('/twilio/call-status', async (req, res) => {
  const condition = req.body.CallStatus
  if (['completed', 'busy', 'no-answer', 'failed', 'canceled'].includes(condition)) {
    await captureCall(req, 'call-' + condition, `Call status: ${condition}`)
  }
  res.sendStatus(204)
})
