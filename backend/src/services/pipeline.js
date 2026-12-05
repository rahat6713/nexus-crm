const shared = ['Qualified', 'Quotation Sent', 'Negotiation']
const outcomes = ['Closed Won', 'Closed Lost']

export const pipelines = {
  'real-estate': [
    shared[0], 'Property Shortlisted', 'Viewing Scheduled', 'Viewing Completed',
    ...shared.slice(1), 'Reservation', 'Documentation', ...outcomes
  ],
  automotive: [
    shared[0], 'Vehicle Shortlisted', 'Test Drive Scheduled', 'Test Drive Completed',
    ...shared.slice(1), 'Financing or Payment Confirmation', 'Reservation', 'Documentation', ...outcomes
  ]
}
export const terminalStages = outcomes

export function storedStages(stage) {
  return stage === 'Qualified' ? ['Qualified', 'Open'] : [stage]
}
