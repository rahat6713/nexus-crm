import { afterAll, beforeAll, expect, test } from '@jest/globals'
import { randomBytes } from 'node:crypto'
import bcrypt from 'bcryptjs'
import mongoose from 'mongoose'
import request from 'supertest'
import { app } from '../src/app.js'
import { env, validateEnv } from '../src/config/env.js'
import { cleanExpiredDemos } from '../src/services/publicDemo.js'
import * as models from '../src/models/index.js'

const origin = 'https://nexus-demo.example'
const settings = { PUBLIC_DEMO: 'true', DEMO_MODE: 'true', EMAIL_PROVIDER: 'mock', WHATSAPP_PROVIDER: 'mock',
  TELEPHONY_PROVIDER: 'mock', AI_PROVIDER: 'mock', FRONTEND_URL: origin, BACKEND_URL: 'https://api.nexus-demo.example',
  MONGODB_URI: 'mongodb+srv://demo:fixture@atlas.example/nexus_crm_demo',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex') }
const prior = Object.fromEntries(Object.keys(settings).map(key => [key, env[key]]))
const verify = process.env.NEXUS_PUBLIC_DEMO_TEST_URI ? test : test.skip

beforeAll(async () => {
  if (!process.env.NEXUS_PUBLIC_DEMO_TEST_URI) return
  const uri = new URL(process.env.NEXUS_PUBLIC_DEMO_TEST_URI)
  if (uri.hostname !== '127.0.0.1' || uri.pathname !== '/nexus_crm_demo') throw new Error('Public demo tests require local isolated MongoDB')
  await mongoose.connect(uri.href, { serverSelectionTimeoutMS: 6000 })
  await Promise.all(Object.values(models).filter(model => model?.schema).map(model => model.init()))
  Object.assign(env, settings)
})

afterAll(async () => {
  if (mongoose.connection.readyState === 1 && process.env.NEXUS_PUBLIC_DEMO_TEST_URI) {
    await cleanExpiredDemos(new Date(Date.now() + 86400_000))
    await mongoose.disconnect()
  }
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
})

test('fails closed if public demo would point at private data or allow live providers', () => {
  Object.assign(env, settings)
  expect(() => validateEnv()).not.toThrow()
  env.MONGODB_URI = 'mongodb+srv://demo:fixture@atlas.example/nexus_crm'
  expect(() => validateEnv()).toThrow(/isolated demo database/)
  env.MONGODB_URI = settings.MONGODB_URI
  env.EMAIL_PROVIDER = 'gmail'
  expect(() => validateEnv()).toThrow(/mock providers/)
  env.EMAIL_PROVIDER = 'mock'
})

verify('issues isolated demo sessions, keeps approvals and external routes guarded, and removes expired tenants', async () => {
  const api = '/api/v1'
  await request(app).post(api + '/auth/demo').set('Origin', 'https://other.example').send({}).expect(403)
  await request(app).post(api + '/auth/login').send({ identifier: 'admin@example.test', password: 'fixture' }).expect(401)
  const signIn = () => request(app).post(api + '/auth/demo').set('Origin', origin).send({}).expect(200)
  const [first, second] = await Promise.all([signIn(), signIn()])
  const auth = (result, method, url) => request(app)[method](api + url).set('Authorization', 'Bearer ' + result.body.data.accessToken)
  const orgA = first.body.data.user.organization._id
  const orgB = second.body.data.user.organization._id
  expect(orgA).not.toBe(orgB)
  expect(first.headers['set-cookie'][0]).toMatch(/HttpOnly.*SameSite=Strict/i)
  const dashboard = (await auth(first, 'get', '/dashboard').expect(200)).body.data
  expect(dashboard.revenueBreakdown).toEqual([expect.objectContaining({
    _id: { currency: 'AED', revenueType: 'Demonstration' }, bookedTotalMinor: 280000000
  })])
  const lead = await models.Lead.findOne({ organizationId: orgA }).lean()
  await auth(second, 'get', '/leads/' + lead._id).expect(404)
  await auth(first, 'post', '/integrations/gmail/connect').expect(404)
  await request(app).post('/webhooks/whatsapp').send({}).expect(404)
  const canNegotiate = await models.Message.findOne({ organizationId: orgA, eventId: 'demo-in-0' })
  await auth(first, 'get', '/inbox/messages/' + canNegotiate.id + '/negotiation').expect(200)
    .expect(({ body }) => expect(body.data.analysis.type).toBe('counteroffer'))
  await auth(second, 'get', '/inbox/messages/' + canNegotiate.id + '/negotiation').expect(404)
  const refresh = first.headers['set-cookie'][0].split(';')[0]
  const refreshed = await request(app).post(api + '/auth/refresh').set('Cookie', refresh).expect(200)
  expect(refreshed.body.data.user.demo).toBe(true)
  await models.Organization.updateOne({ _id: orgA }, { demoExpiresAt: new Date(Date.now() - 180_000) })
  await auth(first, 'get', '/dashboard').expect(401)
  const rotated = refreshed.headers['set-cookie'][0].split(';')[0]
  await request(app).post(api + '/auth/refresh').set('Cookie', rotated).expect(401)
  await cleanExpiredDemos()
  expect(await models.Lead.countDocuments({ organizationId: orgA })).toBe(0)
  expect(await models.User.countDocuments({ organizationId: orgA })).toBe(0)
  await auth(second, 'get', '/dashboard').expect(200)
})

verify('signs registered users into their persistent workspace while the demo is enabled', async () => {
  const username = 'fixture-' + randomBytes(6).toString('hex')
  const password = randomBytes(24).toString('hex')
  const workspace = await models.Organization.create({ slug: username, name: 'Persistent fixture', industry: 'real-estate' })
  const user = await models.User.create({ organizationId: workspace.id, email: username + '@example.test',
    username, role: 'organization-admin', passwordHash: await bcrypt.hash(password, 4) })
  try {
    const login = '/api/v1/auth/login'
    await request(app).post(login).send({ identifier: username, password: 'incorrect' }).expect(401)
    const browser = request.agent(app)
    const signedIn = await browser.post(login).send({ identifier: username.toUpperCase(), password }).expect(200)
    const check = async response => {
      const { user: profile, accessToken } = response.body.data
      expect(profile.organization._id).toBe(workspace.id)
      expect(profile.demo).toBeUndefined()
      expect(profile.role).toBe('organization-admin')
      await request(app).get('/api/v1/dashboard').set('Authorization', 'Bearer ' + accessToken).expect(200)
    }
    await check(signedIn)
    await check(await browser.post('/api/v1/auth/refresh').expect(200))
  } finally {
    await models.Session.deleteMany({ userId: user.id })
    await models.User.deleteOne({ _id: user.id })
    await models.Organization.deleteOne({ _id: workspace.id })
  }
})

verify('allows Gmail OAuth only for the opted-in persistent tenant while keeping demo providers mock', async () => {
  const workspace = await models.Organization.create({ slug: 'private-gmail-fixture', name: 'Private Gmail fixture', industry: 'real-estate' })
  const password = randomBytes(24).toString('hex')
  const user = await models.User.create({ organizationId: workspace.id, email: 'private-gmail-fixture@example.test',
    role: 'organization-admin', passwordHash: await bcrypt.hash(password, 4) })
  const config = { PRIVATE_GMAIL_ORG_SLUG: workspace.slug, GOOGLE_CLIENT_ID: 'fixture-client',
    GOOGLE_CLIENT_SECRET: 'fixture-client-secret', ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    GOOGLE_REDIRECT_URI: origin + '/api/integrations/gmail/callback' }
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, env[key]]))
  Object.assign(env, config)
  try {
    const login = await request(app).post('/api/v1/auth/login').send({ email: user.email, password }).expect(200)
    const demo = await request(app).post('/api/v1/auth/demo').set('Origin', origin).send({}).expect(200)
    const token = result => 'Bearer ' + result.body.data.accessToken
    const status = '/api/v1/integrations/gmail/status'
    const allowed = await request(app).get(status).set('Authorization', token(login)).expect(200)
    expect(allowed.body.data.canConnect).toBe(true)
    const connect = await request(app).post('/api/v1/integrations/gmail/connect').set('Authorization', token(login)).expect(200)
    expect(new URL(connect.body.data.authorizationUrl).searchParams.get('redirect_uri')).toBe(config.GOOGLE_REDIRECT_URI)
    await request(app).get(status).set('Authorization', token(demo)).expect(403)
    await request(app).get('/api/v1/inbox/gmail/review').set('Authorization', token(demo)).expect(404)
    const providers = await request(app).get('/api/v1/inbox/providers').set('Authorization', token(demo)).expect(200)
    expect(providers.body.data.channels.every(channel => channel.mode === 'mock' && !channel.live)).toBe(true)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    await models.GmailOAuthState.deleteMany({ organizationId: workspace.id })
    await models.GmailConnection.deleteMany({ organizationId: workspace.id })
    await models.Session.deleteMany({ userId: user.id })
    await models.User.deleteOne({ _id: user.id })
    await models.Organization.deleteOne({ _id: workspace.id })
  }
})
