import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const example = new URL('../.env.example', import.meta.url)
const destination = new URL('../.env', import.meta.url)
let config = readFileSync(example, 'utf8')
for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY', 'DEMO_PASSWORD']) {
  config = config.replace(`${key}=\n`, `${key}=${randomBytes(key === 'DEMO_PASSWORD' ? 18 : 32).toString('hex')}\n`)
}
try {
  writeFileSync(destination, config, { flag: 'wx', mode: 0o600 })
  console.log('Created backend/.env')
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  console.log('Using existing backend/.env')
}
