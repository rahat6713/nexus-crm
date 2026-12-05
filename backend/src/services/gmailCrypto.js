import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { env } from '../config/env.js'
import { ProviderError } from '../providers/http.js'

export const digest = value => createHash('sha256').update(value).digest('base64url')

function configuredKey(value) {
  return /^[a-f0-9]{64}$/i.test(value || '') ? Buffer.from(value, 'hex') : null
}
const keyId = key => digest(key).slice(0, 16)
function encryptionKey() {
  const key = configuredKey(env.ENCRYPTION_KEY)
  if (!key) throw new ProviderError('Gmail OAuth requires a 32-byte hexadecimal ENCRYPTION_KEY', 503)
  return key
}

export function seal(value, context) {
  const key = encryptionKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(context))
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const payload = [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.')
  return 'v1.' + keyId(key) + '.' + payload
}

export function unseal(value, context) {
  const parts = typeof value === 'string' ? value.split('.') : []
  const tagged = parts.length === 5 && parts[0] === 'v1'
  const keys = [encryptionKey(), configuredKey(env.GMAIL_PREVIOUS_ENCRYPTION_KEY)].filter(Boolean)
    .filter(key => !tagged || keyId(key) === parts[1])
  const fields = tagged ? parts.slice(2) : parts
  if (fields.length === 3 && fields.every(field => /^[A-Za-z0-9_-]+$/.test(field))) {
    const [iv, tag, ciphertext] = fields.map(part => Buffer.from(part, 'base64url'))
    if (iv.length === 12 && tag.length === 16) for (const key of keys) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAAD(Buffer.from(context))
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
      } catch { /* Try the previous key for legacy ciphertext during an authorized rotation. */ }
    }
  }
  throw new ProviderError('The stored Gmail authorization could not be read. Contact your administrator.', 503)
}
