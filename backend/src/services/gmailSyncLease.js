import { randomUUID } from 'node:crypto'
import { GmailMailboxSync } from '../models/index.js'

const leaseMs = 180_000

export async function withGmailLease(tenant, mailbox, work) {
  const scope = { ...tenant, mailbox }
  const leaseId = randomUUID()
  const now = new Date()
  const locked = { ...scope, leaseId }
  let state
  try {
    state = await GmailMailboxSync.findOneAndUpdate({
      ...scope, $or: [{ leaseUntil: { $lte: now } }, { leaseUntil: null }]
    }, { $set: { leaseId, leaseUntil: new Date(now.getTime() + leaseMs) } }, { upsert: true, new: true })
  } catch (error) {
    if (error.code === 11000) return null
    throw error
  }
  if (!state) return null
  let renewing
  const timer = setInterval(() => {
    renewing ??= GmailMailboxSync.updateOne(locked, {
      $set: { leaseUntil: new Date(Date.now() + leaseMs) }
    }).catch(() => {}).finally(() => { renewing = undefined })
  }, 30_000)
  timer.unref()
  const change = async update => {
    const result = await GmailMailboxSync.updateOne(locked, update)
    if (!result.matchedCount) throw new Error('Mailbox sync lease was lost')
  }
  try {
    return await work(state, change)
  } finally {
    clearInterval(timer)
    await renewing
    await GmailMailboxSync.updateOne(locked, { $unset: { leaseId: 1, leaseUntil: 1 } })
  }
}
