import { Lead, Product, ReservationWorkflow } from '../models/index.js'

export const leadDeals = { $concatArrays: [
  [{ $ifNull: ['$opportunity', {}] }],
  { $map: { input: { $ifNull: ['$enquiries', []] }, as: 'enquiry', in: { $ifNull: ['$$enquiry.opportunity', {}] } } }
] }

function completedDeals(leadScope, completedAt) {
  return [
    { $match: leadScope },
    { $project: { deals: leadDeals } },
    { $unwind: '$deals' },
    { $match: { 'deals.stage': 'Closed Won', 'deals.sale.bookedTotalMinor': { $type: 'number' },
      ...(completedAt ? { 'deals.sale.completedAt': completedAt } : {}) } },
  ]
}

export function bookedSalesByCurrency(leadScope, completedAt) {
  return Lead.aggregate([
    ...completedDeals(leadScope, completedAt),
    { $group: { _id: '$deals.sale.currency', count: { $sum: 1 }, bookedTotalMinor: { $sum: '$deals.sale.bookedTotalMinor' } } },
    { $sort: { _id: 1 } }
  ])
}

const trimmed = field => ({ $trim: { input: { $ifNull: [field, ''] } } })
const demoReference = field => ({ $regexMatch: { input: trimmed(field), regex: '^DEMO[-_]', options: 'i' } })

export function bookedSalesForReport(leadScope, completedAt) {
  const { organizationId } = leadScope
  return Lead.aggregate([
    ...completedDeals(leadScope, completedAt),
    { $lookup: {
      from: Product.collection.name, localField: 'deals.sale.productId', foreignField: '_id', as: 'listing',
      pipeline: [{ $match: { organizationId } }, { $project: { fictional: 1, reference: 1 } }]
    } },
    { $lookup: {
      from: ReservationWorkflow.collection.name, localField: 'deals.sale.quotationId', foreignField: 'quotationId', as: 'reservation',
      pipeline: [{ $match: { organizationId } }, { $project: { paymentReference: 1, 'documentation.balanceReference': 1 } }]
    } },
    { $set: { listing: { $first: '$listing' }, reservation: { $first: '$reservation' } } },
    { $set: { revenueType: { $switch: {
      branches: [
        { case: { $or: [
          { $eq: ['$listing.fictional', true] }, demoReference('$listing.reference'),
          demoReference('$deals.sale.paymentReference'), demoReference('$reservation.paymentReference'),
          demoReference('$reservation.documentation.balanceReference')
        ] }, then: 'Demonstration' },
        { case: { $and: [
          { $eq: [{ $type: '$listing._id' }, 'objectId'] }, { $ne: [trimmed('$deals.sale.paymentReference'), ''] }
        ] }, then: 'Actual' }
      ],
      default: 'Unclassified'
    } } } },
    { $group: {
      _id: { currency: '$deals.sale.currency', revenueType: '$revenueType' },
      count: { $sum: 1 }, bookedTotalMinor: { $sum: '$deals.sale.bookedTotalMinor' }
    } },
    { $sort: { '_id.currency': 1, '_id.revenueType': 1 } }
  ])
}
