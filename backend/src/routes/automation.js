import { Router } from 'express'
import { z } from 'zod'
import { AutomationSettings } from '../models/index.js'
import { authenticate, authorize } from '../middleware/auth.js'

export const automation = Router()
export const defaultAutomation = { reminderEnabled: true, reminderHours: 24, followUpEnabled: true }
const form = z.object({
  reminderEnabled: z.boolean(), reminderHours: z.number().int().min(1).max(168), followUpEnabled: z.boolean()
})
automation.use(authenticate, authorize('organization-admin', 'sales-manager'))
automation.get('/', async (req, res) => {
  const settings = await AutomationSettings.findOne(req.tenant).select('-_id reminderEnabled reminderHours followUpEnabled').lean()
  res.json({ data: settings || defaultAutomation })
})
automation.put('/', async (req, res) => {
  const data = form.parse(req.body)
  await AutomationSettings.updateOne(req.tenant, { $set: data }, { upsert: true, runValidators: true })
  res.json({ data })
})
