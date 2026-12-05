import { Lead, User } from '../models/index.js'

export async function selectAssignee(organizationId) {
  const candidates = await User.find({
    organizationId, role: 'salesperson', active: true, available: true
  }).sort({ _id: 1 }).select('_id').lean()
  if (!candidates.length) return undefined

  const workloads = await Lead.aggregate([
    { $match: {
      organizationId, archivedAt: null, assigneeId: { $in: candidates.map(user => user._id) },
      status: { $nin: ['Lost', 'Unqualified', 'Converted'] }
    } },
    { $group: { _id: '$assigneeId', total: { $sum: 1 } } }
  ])
  const counts = new Map(workloads.map(row => [String(row._id), row.total]))
  const count = user => counts.get(String(user._id)) || 0
  return candidates.reduce((best, user) => count(user) < count(best) ? user : best)._id
}
