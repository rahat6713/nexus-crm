const supportRecoveryRoles = ['organization-admin', 'sales-manager', 'support-agent']

export function gmailRecoveryAllowed(role, message) {
  return message.channel === 'Email' && message.direction === 'Outbound' && !message.simulated &&
    Boolean(message.providerMailbox) && (message.supportTicketId ? supportRecoveryRoles.includes(role) : role !== 'support-agent')
}

export function emailActivity(role, message) {
  const { attachmentDigest, outboundHeader, gmailIdentity, gmailIntentKey, ...data } = message
  return { ...data, gmailRecoveryAllowed: gmailRecoveryAllowed(role, data),
    retryRequiresAttachment: typeof attachmentDigest === 'string' }
}
