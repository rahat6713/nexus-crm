import { Router } from 'express'
import { z } from 'zod'
import { Appointment, Lead, Message, SupportTicket, supportStatuses } from '../models/index.js'
import { bookedSalesForReport } from '../services/bookedSales.js'
import { currentSupportStatusCounts, normalizeStatus } from '../services/supportWorkflow.js'
import { authenticate, authorize } from '../middleware/auth.js'

export const reports = Router()
const isoDate = z.string().date()
const day = 24 * 3600000
const rangeScope = 'Selected UTC dates'
const snapshotScope = 'Current snapshot (all dates)'
const majorCurrency = new Intl.NumberFormat('en', {
  minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false
})
const csvCell = value => {
  const string = String(value ?? '')
  const neutral = /^[\s]*[=+@-]/.test(string) ? "'" + string : string
  return '"' + neutral.replace(/"/g, '""') + '"'
}

function recordedStatus({ action, detail }) {
  if (action === 'Assigned') return 'Assigned'
  if (action === 'Dismissed non-support request') return 'Closed'
  if (action === 'Status changed' || action === 'Reopened') return normalizeStatus(detail?.split(' → ')[1]?.split(' · ')[0])
  try { return normalizeStatus(JSON.parse(detail)?.status) } catch { return undefined }
}

async function supportActivity(tenant, bounds) {
  const actions = ['Assigned', 'Dismissed non-support request', 'Status changed', 'Reopened', 'Updated ticket details', 'Confirmed support request']
  const relevant = { action: { $in: actions }, at: bounds }
  const created = await SupportTicket.countDocuments({ ...tenant, createdAt: bounds })
  const counts = new Map()
  const events = SupportTicket.aggregate([
    { $match: { ...tenant, audit: { $elemMatch: relevant } } },
    { $project: { audit: 1 } },
    { $unwind: '$audit' },
    { $match: { 'audit.action': relevant.action, 'audit.at': relevant.at } },
    { $project: { _id: 0, action: '$audit.action', detail: '$audit.detail' } }
  ]).cursor()
  for await (const event of events) {
    const status = recordedStatus(event)
    if (supportStatuses.includes(status)) counts.set(status, (counts.get(status) || 0) + 1)
  }
  return [
    ...(created ? [{ group: 'Tickets created', count: created }] : []),
    ...supportStatuses.filter(status => counts.has(status)).map(status => ({ group: 'Entered ' + status, count: counts.get(status) }))
  ]
}

reports.get('/activity', authenticate, authorize('organization-admin', 'sales-manager'), async (req, res) => {
  const { from, through, format } = z.object({
    from: isoDate, through: isoDate, format: z.enum(['json', 'csv']).default('json')
  }).parse(req.query)
  const begin = new Date(from + 'T00:00:00.000Z')
  const end = new Date(Date.parse(through + 'T00:00:00.000Z') + day)
  if (begin >= end || end - begin > 366 * day) return res.status(400).json({ error: 'Choose a date range of up to 366 days' })
  const bounds = { $gte: begin, $lt: end }
  const groupCount = (model, dateField, key) => model.aggregate([
    { $match: { ...req.tenant, [dateField]: bounds } },
    { $group: { _id: key, count: { $sum: 1 } } },
    { $sort: { _id: 1 } }
  ])
  const [leads, appointments, messages, tickets, activity, sales] = await Promise.all([
    groupCount(Lead, 'createdAt', '$source'),
    groupCount(Appointment, 'startsAt', { kind: '$kind', status: '$status' }),
    groupCount(Message, 'createdAt', { channel: '$channel', simulated: '$simulated' }),
    currentSupportStatusCounts(req.tenant),
    supportActivity(req.tenant, bounds),
    bookedSalesForReport({ ...req.tenant, archivedAt: null }, bounds)
  ])
  const rows = [
    ...leads.map(row => ({ category: 'Lead source', group: row._id || 'Unknown', count: row.count })),
    ...appointments.map(row => ({ category: 'Appointments', group: row._id.kind + ' · ' + row._id.status, count: row.count })),
    ...messages.map(row => ({ category: 'Inbox activity', group: row._id.channel + (row._id.simulated ? ' · Mock' : ' · Live'), count: row.count })),
    ...activity.map(row => ({ category: 'Historical support activity', ...row })),
    ...sales.map(row => ({ category: 'Sales completed', group: row._id.currency || 'Unknown currency', currency: row._id.currency,
      revenueType: row._id.revenueType, count: row.count, revenueMinor: row.bookedTotalMinor,
      revenueMajor: majorCurrency.format(row.bookedTotalMinor / 100) }))
  ].map(row => ({ ...row, scope: rangeScope }))
  rows.push(...Object.entries(tickets).filter(([, count]) => count > 0).map(([group, count]) => ({
    category: 'Current support tickets', group, count, scope: snapshotScope
  })))
  if (format === 'csv') {
    const output = [['Category', 'Group', 'Count', 'Scope', 'From (UTC)', 'Through (UTC)', 'Currency', 'Revenue type', 'Booked revenue (major units)'],
      ...rows.map(row => [row.category, row.group, row.count, row.scope, row.scope === rangeScope ? from : null,
        row.scope === rangeScope ? through : null, row.currency, row.revenueType, row.revenueMajor])
    ].map(row => row.map(csvCell).join(',')).join('\r\n')
    return res.attachment(`crm-activity-${from}-${through}.csv`).type('text/csv').send(output)
  }
  res.json({ data: rows, from, through, timezone: 'UTC' })
})
