import dotenv from 'dotenv'
import { fileURLToPath } from 'node:url'

dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) })

export const env = process.env

export function validateEnv() {
  for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if ((env[key] || '').length < 32) throw new Error(`${key} must have at least 32 characters`)
  }
  if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) throw new Error('JWT secrets must differ')
  if (env.NODE_ENV === 'production' && env.DEMO_MODE === 'true') {
    throw new Error('Demo mode must be disabled in production')
  }
}
