import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import mongoose from 'mongoose'
import { InboxRevision } from '../models/index.js'

export const inboxEvents = new EventEmitter()
export const inboxProcess = randomUUID()

export function notifyInbox(tenant) {
  const organizationId = String(tenant.organizationId)
  inboxEvents.emit('change', organizationId)
  if (mongoose.connection.readyState !== 1) return
  void InboxRevision.updateOne({ organizationId }, { $set: { revision: randomUUID(), origin: inboxProcess } }, { upsert: true })
    .catch(error => {
      if (error.code === 11000) {
        return InboxRevision.updateOne({ organizationId }, { $set: { revision: randomUUID(), origin: inboxProcess } })
          .catch(() => {})
      }
    })
}
