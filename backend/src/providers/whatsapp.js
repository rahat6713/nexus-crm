import { createHmac, timingSafeEqual } from 'node:crypto'
import { ProviderError, providerJson, requireConfig } from './http.js'

export function verifyMetaSignature(secret, body, header) {
  if (!Buffer.isBuffer(body) || !/^sha256=[a-f0-9]{64}$/i.test(header || '')) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(header.slice(7), 'hex'))
}

export async function sendWhatsApp(env, recipient, body, fetcher, callbackId) {
  requireConfig(env, ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_GRAPH_VERSION'])
  if (!/^v\d+\.\d+$/.test(env.WHATSAPP_GRAPH_VERSION) || !/^\d+$/.test(env.WHATSAPP_PHONE_NUMBER_ID)) {
    throw new ProviderError('The WhatsApp API version or phone ID is invalid', 503)
  }
  const url = `https://graph.facebook.com/${env.WHATSAPP_GRAPH_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`
  const data = await providerJson(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.WHATSAPP_ACCESS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: recipient.slice(1), type: 'text', text: { body }, ...(callbackId ? { biz_opaque_callback_data: callbackId } : {}) })
  }, fetcher)
  if (!data.messages?.[0]?.id) throw new ProviderError('WhatsApp did not confirm acceptance')
  return data.messages[0].id
}
