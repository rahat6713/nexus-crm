import { env } from '../config/env.js'
import { GmailConnection, GmailMailboxSync, Organization } from '../models/index.js'
import { gmailLiveEnabled, gmailAvailableForTenant, privateGmailOrganization } from './gmailConnection.js'
import { createGmailSyncContext, gmailSyncLabel, syncGmailThreads } from './gmailSync.js'
import { withGmailLease } from './gmailSyncLease.js'
import { notifyInbox } from './inboxEvents.js'

const minute = 60_000
const retryDelays = [15_000, 30_000, minute, 2 * minute, 5 * minute]
const recentScanInterval = 5 * minute
const recentScanLookback = 15 * minute
const watchRenewal = 24 * 60 * minute
const historyId = value => typeof value === 'string' && /^\d+$/.test(value)
const safeError = error => {
  const operation = error.providerOperation ? `Gmail ${error.providerOperation}` : 'Gmail API'
  if (error.providerStatus) return `${operation} rejected the request (HTTP ${error.providerStatus})`
  if (error.providerFailure) return `${operation} request failed (${error.providerFailure})`
  return error.status && error.message ? error.message : 'Gmail synchronization could not complete'
}
const configuredTopic = () => env.PUBLIC_DEMO !== 'true' && /^projects\/[^/]+\/topics\/[^/]+$/.test(env.GOOGLE_PUBSUB_TOPIC || '')
const configuredPull = () => configuredTopic() && /^projects\/[^/]+\/subscriptions\/[^/]+$/.test(env.GOOGLE_PUBSUB_SUBSCRIPTION || '')

export async function queueGmailSync(tenant, mailbox) {
  await GmailMailboxSync.updateOne({ ...tenant, mailbox }, {
    $set: { pending: true }, $unset: { nextAttemptAt: 1, watchRetryAt: 1, consecutiveFailures: 1, syncFailed: 1 }
  }, { upsert: true })
}

export async function gmailAutomaticStatus(tenant, mailbox) {
  if (!mailbox || !await gmailAvailableForTenant(tenant)) return { status: 'Inactive' }
  const record = await GmailMailboxSync.findOne({ ...tenant, mailbox: mailbox.trim().toLowerCase() })
    .select('lastSuccess lastAttempt error watchExpiresAt watchError watchTopic leaseUntil historyId historyPage recoveryStartedAt syncFailed nextAttemptAt recentScanAt recentScanError').lean()
  return {
    status: record?.leaseUntil > new Date() ? 'Syncing'
      : record?.error ? record.syncFailed ? 'Failed' : 'Retrying'
      : record?.historyPage || record?.recoveryStartedAt ? 'Syncing'
      : record?.historyId ? 'Active' : 'Starting',
    mode: configuredPull() && !pullError && record?.watchTopic === env.GOOGLE_PUBSUB_TOPIC && record.watchExpiresAt > new Date() && !record.watchError
      ? 'Pub/Sub and polling' : '60-second polling',
    lastSuccess: record?.lastSuccess,
    lastAttempt: record?.lastAttempt,
    nextAttemptAt: record?.nextAttemptAt,
    recentScanAt: record?.recentScanAt,
    recentScanError: record?.recentScanError,
    watchExpiresAt: record?.watchExpiresAt,
    error: record?.error || record?.watchError || pullError
  }
}

async function renewWatch(context, state, change) {
  if (!configuredPull() || state.watchRetryAt > new Date()) return
  if (state.watchTopic === env.GOOGLE_PUBSUB_TOPIC && state.watchExpiresAt > new Date(Date.now() + watchRenewal)) return
  try {
    const watch = await context.client.watch(env.GOOGLE_PUBSUB_TOPIC)
    const expiration = new Date(Number(watch.expiration))
    if (!historyId(watch.historyId) || !(expiration > new Date())) throw new Error('Invalid Gmail watch')
    await change({
      $set: { watchTopic: env.GOOGLE_PUBSUB_TOPIC, watchExpiresAt: expiration },
      $unset: { watchError: 1, watchRetryAt: 1 }
    })
    // A renewed watch does not advance the processed history checkpoint.
  } catch {
    await change({ $set: { watchError: 'Gmail watch registration failed. Polling remains active.', watchRetryAt: new Date(Date.now() + 5 * minute) } })
  }
}

export function historyThreads(response) {
  return [...new Set((response.history || []).flatMap(entry =>
    entry.messagesAdded?.length || entry.labelsAdded?.length
      ? [...(entry.messagesAdded || []), ...(entry.labelsAdded || [])].map(item => item.message?.threadId).filter(Boolean)
      : (entry.messages || []).map(message => message.threadId).filter(Boolean)
  ))].map(id => ({ id }))
}

async function currentHistoryId(context) {
  const { historyId: id } = await context.client.profile()
  if (!historyId(id)) throw new Error('Gmail did not return a history checkpoint')
  return id
}

async function recoverHistory(context, state, change) {
  if (!state.recoveryStartedAt) {
    const recoveryStartedAt = new Date()
    const recoveryBase = await currentHistoryId(context)
    const lastCheckpoint = state.checkpointAt || state.lastSuccess || state.createdAt || recoveryStartedAt
    const recoveryAfter = new Date(lastCheckpoint.getTime() - 5 * minute)
    state = { ...state, recoveryStartedAt, recoveryBase, recoveryAfter, recoveryPage: undefined }
    await change({
      $set: { recoveryStartedAt, recoveryBase, recoveryAfter, pending: true },
      $unset: { recoveryPage: 1, historyPage: 1, historyStartedAt: 1 }
    })
  }
  const from = Math.floor(state.recoveryAfter.getTime() / 1000)
  const until = Math.ceil(state.recoveryStartedAt.getTime() / 1000) + 1
  let page
  try {
    page = await context.client.list(`after:${from} before:${until} -in:spam -in:trash -in:drafts`, state.recoveryPage, undefined, 10)
  } catch (error) {
    if (state.recoveryPage && error.providerStatus === 400) await change({ $unset: { recoveryPage: 1 } })
    throw error
  }
  await importHistoryThreads(context, page.threads || [])
  if (page.nextPageToken) {
    await change({ $set: { recoveryPage: page.nextPageToken, pending: true } })
    return false
  }
  await change({
    $set: { historyId: state.recoveryBase, checkpointAt: state.recoveryStartedAt, pending: true },
    $unset: { recoveryBase: 1, recoveryPage: 1, recoveryStartedAt: 1, recoveryAfter: 1 }
  })
  // Replay changes that arrived while the recovery scan was running.
  return false
}

async function importHistoryThreads(context, threads) {
  if (!threads.length) return
  const label = await gmailSyncLabel(context)
  if (context.settings.mode === 'label' && !label) throw new Error('Configured Gmail label is missing')
  await syncGmailThreads(context, threads, label?.id)
}

async function reconcileRecentThreads(context, state, change) {
  if (!state.recentScanStartedAt && state.recentScanAt > new Date(Date.now() - recentScanInterval)) return
  const through = state.recentScanStartedAt || new Date()
  const previous = state.recentScanAt?.getTime() || +through
  const from = Math.floor((Math.min(previous, +through) - recentScanLookback) / 1000)
  const until = Math.ceil(+through / 1000) + 1
  try {
    const page = await context.client.list(`after:${from} before:${until} {in:inbox in:sent} -in:spam -in:trash -in:drafts`,
      state.recentScanPage, undefined, 12)
    await importHistoryThreads(context, page.threads || [])
    if (page.nextPageToken) {
      await change({ $set: { recentScanStartedAt: through, recentScanPage: page.nextPageToken } })
    } else {
      await change({ $set: { recentScanAt: through }, $unset: { recentScanStartedAt: 1, recentScanPage: 1, recentScanError: 1 } })
    }
  } catch (error) {
    if (state.recentScanPage && error.providerStatus === 400) {
      await change({ $unset: { recentScanStartedAt: 1, recentScanPage: 1 } })
    }
    const reason = safeError(error)
    await change({ $set: { recentScanError: reason } })
    console.warn('Gmail recent reconciliation deferred:', reason)
  }
}

async function advanceHistory(context, state, change) {
  if (state.recoveryStartedAt) return recoverHistory(context, state, change)
  const checkpoint = state.historyId || state.recoveryBase
  const startedAt = state.historyStartedAt || new Date()
  if (!historyId(checkpoint)) {
    await change({ $set: { historyId: await currentHistoryId(context), checkpointAt: startedAt } })
    return true
  }
  let page
  try {
    page = await context.client.history(checkpoint, state.historyPage)
  } catch (error) {
    if (error.providerStatus === 404) return recoverHistory(context, state, change)
    if (state.historyPage && error.providerStatus === 400) await change({ $unset: { historyPage: 1, historyStartedAt: 1 } })
    throw error
  }
  await importHistoryThreads(context, historyThreads(page))
  if (page.nextPageToken) {
    await change({
      $set: { historyId: checkpoint, historyPage: page.nextPageToken, historyStartedAt: startedAt, pending: true },
      $unset: { recoveryBase: 1, recoveryPage: 1 }
    })
    return false
  }
  if (!historyId(page.historyId) || BigInt(page.historyId) < BigInt(checkpoint)) {
    throw new Error('Gmail returned an invalid history checkpoint')
  }
  await change({
    $set: { historyId: page.historyId, checkpointAt: startedAt },
    $unset: { historyPage: 1, historyStartedAt: 1, recoveryBase: 1, recoveryPage: 1 }
  })
  return true
}

export async function syncMailboxAutomatically(tenant, expectedMailbox) {
  const checkpoint = await GmailMailboxSync.findOne({ ...tenant, mailbox: expectedMailbox }).select('nextAttemptAt pending lastAttempt').lean()
  if (checkpoint?.nextAttemptAt > new Date() ||
      (checkpoint && !checkpoint.pending && checkpoint.lastAttempt > new Date(Date.now() - minute))) return false
  let attempted = false
  const result = await withGmailLease(tenant, expectedMailbox, async (state, change) => {
    if (state.nextAttemptAt > new Date()) return false
    if (!state.pending && state.lastAttempt > new Date(Date.now() - minute)) return false
    attempted = true
    await change({ $set: { lastAttempt: new Date(), pending: false } })
    notifyInbox(tenant)
    try {
      const context = await createGmailSyncContext(tenant, false, expectedMailbox)
      await renewWatch(context, state, change)
      const complete = await advanceHistory(context, state, change)
      if (complete) await reconcileRecentThreads(context, state, change)
      await change({
        ...(complete ? { $set: { lastSuccess: new Date() } } : {}),
        $unset: { error: 1, nextAttemptAt: 1, consecutiveFailures: 1, syncFailed: 1, recoveryError: 1 }
      })
      return true
    } catch (error) {
      const failures = Math.min((state.consecutiveFailures || 0) + 1, retryDelays.length)
      const transient = Boolean(error.providerFailure || [400, 408, 429].includes(error.providerStatus) || error.providerStatus >= 500)
      const delay = transient ? retryDelays[failures - 1] : retryDelays.at(-1)
      const reason = safeError(error)
      const syncFailed = !transient || failures === retryDelays.length
      await change({ $set: {
        error: reason, consecutiveFailures: failures, syncFailed, pending: true,
        nextAttemptAt: new Date(Date.now() + Math.max(delay, error.retryAfterMs || 0))
      } })
      console.warn(`Gmail automatic sync (${syncFailed ? 'failed' : 'retrying'}): ${reason}`)
      return false
    }
  })
  if (attempted) notifyInbox(tenant)
  return result
}

let pullError
let pullRetryAt = 0
let googleClient
function pubsubUrl() {
  return 'https://pubsub.googleapis.com/v1/' + env.GOOGLE_PUBSUB_SUBSCRIPTION.split('/').map(encodeURIComponent).join('/')
}

export async function acceptGmailNotifications(received, topic = env.GOOGLE_PUBSUB_TOPIC) {
  const acknowledgements = []
  for (const item of received) {
    let notification
    try { notification = JSON.parse(Buffer.from(item.message.data, 'base64').toString('utf8')) } catch { /* Invalid notices can be discarded. */ }
    if (typeof notification?.emailAddress === 'string' && historyId(notification.historyId)) {
      const mailbox = notification.emailAddress.trim().toLowerCase()
      await GmailMailboxSync.updateMany({ mailbox, watchTopic: topic }, { $set: { pending: true } })
    }
    if (typeof item.ackId === 'string') acknowledgements.push(item.ackId)
  }
  return acknowledgements
}

async function pullGmailNotifications() {
  if (!configuredPull() || Date.now() < pullRetryAt) return
  try {
    if (!googleClient) {
      const { GoogleAuth } = await import('google-auth-library')
      googleClient = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/pubsub'] }).getClient()
    }
    const url = pubsubUrl()
    const { data } = await googleClient.request({
      url: url + ':pull', method: 'POST', data: { maxMessages: 20 }, timeout: 8000, retry: false
    })
    const ackIds = await acceptGmailNotifications(data.receivedMessages || [])
    if (ackIds.length) await googleClient.request({
      url: url + ':acknowledge', method: 'POST', data: { ackIds }, timeout: 8000, retry: false
    })
    pullError = undefined
  } catch {
    pullError = 'Pub/Sub pull is unavailable. Polling remains active.'
    pullRetryAt = Date.now() + minute
  }
}

async function activeMailboxes() {
  const privateOrganization = env.PUBLIC_DEMO === 'true' ? await privateGmailOrganization() : null
  if (env.PUBLIC_DEMO === 'true' && !privateOrganization) return []
  const connections = await GmailConnection.find({ ...(privateOrganization ? { organizationId: privateOrganization._id } : {}), email: { $type: 'string' }, disabled: false, reauthorizationRequired: false })
    .select('organizationId email').lean()
  if (env.PUBLIC_DEMO !== 'true' && env.INTEGRATION_ORG_SLUG && env.GOOGLE_REFRESH_TOKEN && env.GOOGLE_MAILBOX_ADDRESS) {
    const org = await Organization.findOne({ slug: env.INTEGRATION_ORG_SLUG }).select('_id').lean()
    if (org && !await GmailConnection.exists({
      organizationId: org._id, $or: [{ email: { $type: 'string' } }, { disabled: true }]
    })) connections.push({ organizationId: org._id, email: env.GOOGLE_MAILBOX_ADDRESS })
  }
  return connections
}

export function startGmailAutomatic() {
  let scan
  let pull
  function poll() {
    if (!gmailLiveEnabled() && !(env.PUBLIC_DEMO === 'true' && env.PRIVATE_GMAIL_ORG_SLUG)) return
    scan ??= activeMailboxes().then(async connections => {
      for (let index = 0; index < connections.length; index += 4) {
        const batch = connections.slice(index, index + 4)
        await Promise.allSettled(batch.map(item => syncMailboxAutomatically(
          { organizationId: item.organizationId }, item.email.trim().toLowerCase()
        )))
      }
    }).catch(() => console.error('Gmail background scan could not run')).finally(() => { scan = undefined })
    if (env.PUBLIC_DEMO !== 'true') pull ??= pullGmailNotifications().finally(() => { pull = undefined })
  }
  const timer = setInterval(poll, 5000)
  timer.unref()
  poll()
  return async () => {
    clearInterval(timer)
    await Promise.allSettled([scan, pull])
  }
}
