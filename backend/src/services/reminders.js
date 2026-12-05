import { Appointment, AutomationSettings, Notification } from '../models/index.js'

export async function buildAppointmentNotifications(now = new Date(), organizationId) {
  const finalWindow = new Date(now.getTime() + 168 * 3600000)
  const settings = new Map()
  const scope = organizationId ? { organizationId } : {}
  const cursor = Appointment.find({
    ...scope,
    $or: [
      { active: true, startsAt: { $gt: now, $lte: finalWindow } },
      { status: 'Completed', updatedAt: { $gte: new Date(now.getTime() - 7 * 24 * 60 * 60_000) } }
    ]
  }).select('organizationId employeeId startsAt status').lean().cursor()
  for await (const appointment of cursor) {
    const keyId = String(appointment.organizationId)
    if (!settings.has(keyId)) {
      const configured = await AutomationSettings.findOne({ organizationId: appointment.organizationId }).lean()
      settings.set(keyId, configured || { reminderEnabled: true, reminderHours: 24, followUpEnabled: true })
    }
    const rule = settings.get(keyId)
    const completed = appointment.status === 'Completed'
    if (completed && !rule.followUpEnabled) continue
    if (!completed && (!rule.reminderEnabled || appointment.startsAt > new Date(now.getTime() + rule.reminderHours * 3600000))) continue
    const kind = completed ? 'Appointment follow-up' : 'Appointment reminder'
    const key = { organizationId: appointment.organizationId, appointmentId: appointment._id, startsAt: appointment.startsAt, kind }
    try {
      await Notification.updateOne(key, {
        $setOnInsert: { ...key, employeeId: appointment.employeeId, createdAt: now, updatedAt: now }
      }, { upsert: true, timestamps: false })
    } catch (error) {
      if (error.code !== 11000) throw error
    }
  }
}
