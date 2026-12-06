import dotenv from 'dotenv'
import { fileURLToPath } from 'node:url'

if (process.env.PUBLIC_DEMO !== 'true') dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) })

export const env = process.env

export function validateEnv() {
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if ((env[key] || '').length < 32) throw new Error(`${key} must have at least 32 characters`)
  }
  if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) throw new Error('JWT secrets must differ')
  if (env.NODE_ENV === 'production' && env.DEMO_MODE === 'true' && env.PUBLIC_DEMO !== 'true') {
    throw new Error('Demo mode must be disabled in production')
  }
  if (env.PUBLIC_DEMO === 'true') {
    let database, frontend, backend
    try {
      database = new URL(env.MONGODB_URI)
      frontend = new URL(env.FRONTEND_URL)
      backend = new URL(env.BACKEND_URL)
    } catch { throw new Error('Public demo requires valid database and application URLs') }
    if (database.pathname !== '/nexus_crm_demo' || env.DEMO_MODE !== 'true' ||
        ['EMAIL_PROVIDER', 'WHATSAPP_PROVIDER', 'TELEPHONY_PROVIDER', 'AI_PROVIDER'].some(key => env[key] !== 'mock')) {
      throw new Error('Public demo requires the isolated demo database and mock providers')
    }
    if (env.NODE_ENV === 'production' && (database.protocol !== 'mongodb+srv:' ||
        !database.username || !database.password || frontend.protocol !== 'https:' || backend.protocol !== 'https:' ||
        frontend.origin !== env.FRONTEND_URL || backend.origin !== env.BACKEND_URL)) {
      throw new Error('Hosted public demo requires Atlas credentials and exact HTTPS origins')
    }
  }
}
