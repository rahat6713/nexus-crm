import { Message } from '../models/index.js'

export const gmailIdentity = (mailbox, id) => mailbox && id ? mailbox.trim().toLowerCase() + ':' + id : undefined

export function gmailProviderRows(tenant, mailbox, providerId, legacy = false) {
  return Message.find({ ...tenant, channel: 'Email', simulated: false, providerId, gmailDuplicateOf: null,
    ...(legacy ? { $or: [{ providerMailbox: mailbox }, { providerMailbox: { $exists: false } }] } : { providerMailbox: mailbox })
  }).limit(2)
}
