import { randomBytes } from 'node:crypto'
import { defineConfig } from '@playwright/test'

const demo = Boolean(process.env.NEXUS_PUBLIC_DEMO_TEST_URI)
const uri = process.env.NEXUS_PUBLIC_DEMO_TEST_URI || process.env.NEXUS_E2E_URI
if (!uri || (demo && new URL(uri).hostname !== '127.0.0.1') ||
    new URL(uri).pathname !== (demo ? '/nexus_crm_demo' : '/nexus_crm_test')) {
  throw new Error('Set NEXUS_E2E_URI to a MongoDB replica set with the dedicated nexus_crm_test database')
}
const baseURL = 'http://localhost:5180'
export default defineConfig({
  testDir: './e2e',
  ...(demo ? { testMatch: '**/public-demo.spec.mjs' } : { testIgnore: '**/public-demo.spec.mjs' }),
  timeout: 90000,
  workers: 1,
  use: {
    baseURL, browserName: 'chromium', timezoneId: 'UTC', actionTimeout: 10000, trace: 'retain-on-failure',
    launchOptions: process.env.NEXUS_BROWSER_PATH ? { executablePath: process.env.NEXUS_BROWSER_PATH } : {}
  },
  webServer: [
    {
      command: 'node backend/src/server.js',
      url: 'http://localhost:5056/health/ready',
      env: {
        PORT: '5056', BACKEND_URL: 'http://localhost:5056', PUBLIC_DEMO: String(demo), FRONTEND_URL: baseURL, MONGODB_URI: uri, DEMO_MODE: 'true', NODE_ENV: 'test',
        EMAIL_PROVIDER: 'mock', WHATSAPP_PROVIDER: 'mock', TELEPHONY_PROVIDER: 'mock', AI_PROVIDER: 'mock',
        JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex')
      }
    },
    {
      command: 'npm run dev -w frontend -- --port 5180',
      url: baseURL,
      env: { VITE_PUBLIC_DEMO: String(demo), VITE_API_URL: 'http://localhost:5056/api/v1' }
    }
  ]
})
