import request from 'supertest'
import { app } from '../src/app.js'

describe('API foundation', () => {
  test('exposes liveness and reports missing database readiness', async () => {
    await request(app).get('/health/live').expect(200, { status: 'ok' })
    await request(app).get('/health/ready').expect(503, { status: 'unavailable' })
  })
  test.each(['/dashboard', '/leads', '/products', '/pipeline', '/appointments', '/quotations'])('requires authentication for %s', async path => {
    await request(app).get('/api/v1' + path).expect(401)
  })
  test('rejects structured values in credential fields', async () => {
    await request(app).post('/api/v1/auth/login').send({ email: { $ne: '' }, password: 'example' }).expect(400)
  })
  test('rejects malformed JSON with a bounded error response', async () => {
    await request(app).post('/api/v1/auth/login').type('json').send('{').expect(400, { error: 'Invalid request body' })
  })
})
