import mongoose from 'mongoose'
import { startGmailAutomatic } from './services/gmailAutomatic.js'
import { attachInboxSocket } from './services/inboxSocket.js'
import { app } from './app.js'
import { releaseExpiredReservations } from './services/reservations.js'
import { reconcileOutgoingGmail } from './services/gmailDelivery.js'
import { sendAppointmentEmails } from './services/appointmentEmail.js'
import { runSupportSla } from './services/supportWorkflow.js'
import { buildAppointmentNotifications } from './services/reminders.js'
import { cleanExpiredDemos } from './services/publicDemo.js'
import { env, validateEnv } from './config/env.js'
import { Appointment, AutomationSettings, DocumentationFile, GmailConnection, GmailMailboxSync, GmailOAuthState, GmailReview, GmailSyncSettings, InboxRevision, Organization, User, Lead, Message, Notification, Product, Quotation, ReservationWorkflow, Session, StoredEmailAttachment, SupportFile, SupportMail, SupportTicket } from './models/index.js'

let server
try {
  validateEnv()
  app.locals.initialized = false
  server = app.listen(Number(env.PORT || 5000), '0.0.0.0', () => console.log('Nexus CRM API is listening'))
  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000, ...(env.PUBLIC_DEMO === 'true' ? { maxPoolSize: 12 } : {}) })
  await Promise.all([Appointment, AutomationSettings, DocumentationFile, GmailConnection, GmailMailboxSync, GmailOAuthState, GmailReview, GmailSyncSettings, InboxRevision, Organization, User, Lead, Message, Notification, Product, Quotation, ReservationWorkflow, Session, StoredEmailAttachment, SupportFile, SupportMail, SupportTicket].map(model => model.init()))
  const notificationIndexes = await Notification.collection.indexes()
  const oldNotificationIndex = 'organizationId_1_appointmentId_1_startsAt_1_kind_1'
  if (notificationIndexes.some(index => index.name === oldNotificationIndex)) {
    await Notification.collection.dropIndex(oldNotificationIndex).catch(error => { if (error.code !== 27) throw error })
  }
  let maintenance
  function runScheduledMaintenance() {
    const demo = env.PUBLIC_DEMO === 'true'
    maintenance ??= Promise.allSettled([releaseExpiredReservations(), buildAppointmentNotifications(),
      demo ? cleanExpiredDemos() : sendAppointmentEmails(), demo && !env.PRIVATE_GMAIL_ORG_SLUG ? Promise.resolve() : reconcileOutgoingGmail(), runSupportSla()])
      .then(results => {
        if (results[0].status === 'rejected') console.error('Expired reservation cleanup failed')
        if (results[1].status === 'rejected') console.error('Appointment notifications scan failed')
        if (results[2].status === 'rejected') console.error(demo ? 'Demo workspace cleanup failed' : 'Appointment email scan failed')
        if (results[4].status === 'rejected') console.error('Support SLA scan failed')
        if (results[3].status === 'rejected') console.error('Gmail delivery reconciliation failed')
      })
      .finally(() => { maintenance = undefined })
  }
  const timer = setInterval(runScheduledMaintenance, 60_000)
  timer.unref()
  const stopSockets = attachInboxSocket(server)
  const stopGmail = env.PUBLIC_DEMO === 'true' && !env.PRIVATE_GMAIL_ORG_SLUG ? () => Promise.resolve() : startGmailAutomatic()
  app.locals.initialized = true
  runScheduledMaintenance()
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      clearInterval(timer)
      stopSockets()
      const gmailStopped = stopGmail()
      server.close(async () => {
        await Promise.allSettled([maintenance, gmailStopped])
        await mongoose.disconnect()
      })
    })
  }
} catch (error) {
  server?.close()
  console.error('API startup failed:', error.name === 'MongooseServerSelectionError' ? 'MongoDB unavailable at configured address' : error.name)
  await mongoose.disconnect()
  process.exitCode = 1
}
