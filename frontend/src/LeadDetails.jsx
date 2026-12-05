import { GmailDeliveryActions, gmailDeliveryLabel } from './GmailDeliveryActions.jsx'
import { EmailBody } from './EmailBody.jsx'
import { Avatar } from './Presentation.jsx'
import React, { useCallback, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { api, errorMessage } from './api'
import { useGmailUpdates } from './useGmailUpdates'
import { appointmentTime } from './Appointments.jsx'
import { useRecords } from './pages'

const displayDate = value => value ? new Date(value).toLocaleString() : '—'
export default function LeadDetails({ currency, timezone }) {
  const { id } = useParams()
  const path = '/leads/' + id
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [requestId, setRequestId] = useState(() => crypto.randomUUID())
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  const records = useRecords(path, revision)
  const lead = records.response?.data
  const money = new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency })
  async function save(method, action, data, form) {
    setBusy(true)
    setError('')
    try {
      await api[method](path + action, data)
      form?.reset()
      setRevision(value => value + 1)
      return true
    } catch (error) { setError(errorMessage(error)); return false }
    finally { setBusy(false) }
  }
  const activities = lead ? [
    ...lead.messages.map(row => ({ ...row, at: row.occurredAt || row.createdAt, label: row.channel + ' · ' + row.direction, text: [row.subject, row.body].filter(Boolean).join(' · ') })),
    ...(lead.activities || []).map(row => ({ ...row, at: row.createdAt, label: row.kind }))
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) : []
  const followUps = activities.filter(item => item.kind === 'Follow-up' && !item.completedAt)
    .sort((a, b) => (Date.parse(a.dueAt) || Infinity) - (Date.parse(b.dueAt) || Infinity))
  const activity = item => <article className="inbox-message" key={item._id}>
    <strong>{item.label}{item.enquiryId && ' · ' + (lead.enquiries.find(row => row._id === item.enquiryId)?.title || 'Enquiry')}</strong>
    {item.channel === 'Email' && item.direction === 'Inbound'
      ? <>{item.subject && <p>{item.subject}</p>}<EmailBody body={item.body} /></> : <p>{item.text}</p>}
    {item.channel === 'Email' && item.deliveryStatus && (item.direction === 'Outbound' && item.providerMailbox
      ? <GmailDeliveryActions message={item} refresh={refresh} />
      : <small>{gmailDeliveryLabel(item.deliveryStatus)}</small>)}

    {item.quotationId && <Link to={'/quotations?quotationId=' + item.quotationId}>Related quotation</Link>}
    {item.counterofferMinor != null && <p>Customer counteroffer · {new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: item.currency || currency }).format(item.counterofferMinor / 100)}</p>}
    {item.agreedAmountMinor != null && <p>Agreed amount · {new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: item.currency || currency }).format(item.agreedAmountMinor / 100)}</p>}
    {item.proposalMinor != null && <p>Salesperson proposal · {new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: item.currency || currency }).format(item.proposalMinor / 100)}</p>}
    <small>{displayDate(item.at)}{item.dueAt && ' · Due ' + displayDate(item.dueAt)}</small>
    {item.kind === 'Follow-up' && (item.completedAt ? <small>Completed {displayDate(item.completedAt)}</small> : <button className="secondary" disabled={busy} onClick={() => save('patch', '/activities/' + item._id)}>Mark complete</button>)}
  </article>
  return <>
    <Link to="/leads" className="secondary">Back to leads</Link>
    {(error || records.error) && <p className="error" role="alert">{error || records.error}</p>}
    {records.loading && <p role="status">Loading lead…</p>}
    {lead && <>
      <section className="card customer-profile"><div className="customer-cell"><Avatar name={lead.name} /><h1>{lead.name}</h1></div><p>{lead.email || 'No email'} · {lead.phone || 'No phone'}</p>
        <p>{lead.source || 'Unknown source'} · {lead.status} · {lead.assignee?.name || 'Unassigned'}</p>
        {lead.opportunity?.stage && <p>Original opportunity · {lead.opportunity.title} · {lead.opportunity.stage}</p>}
      </section>
      <section className="card module-panel"><h2>Enquiries and opportunities</h2>
        {!lead.enquiries?.length && <p className="muted">No separate enquiries recorded.</p>}
        {lead.enquiries?.map(item => {
          const query = new URLSearchParams({ leadId: id, enquiryId: item._id, enquiry: item.title, customer: lead.name })
          const appointments = lead.appointments.filter(record => record.enquiryId === item._id)
          const latest = appointments[0]
          const title = record => record.productTitle || 'Listing'
          return <article id={'enquiry-' + item._id} key={item._id} className="inbox-message">
            <strong>{item.title} · {item.opportunity?.stage || item.status}</strong>
            <p>{[item.location, item.propertyType, item.bedrooms != null && item.bedrooms + ' bedrooms', item.intent, item.budget != null && money.format(item.budget)].filter(Boolean).join(' · ')}</p>
            {item.requirements && <p>{item.requirements}</p>}
            <details><summary>Edit requirement</summary>
              <form onSubmit={event => {
                event.preventDefault()
                const values = new FormData(event.currentTarget)
                save('patch', '/enquiries/' + item._id, {
                  title: values.get('title'), requirements: values.get('requirements'),
                  budget: values.get('budget') === '' ? null : Number(values.get('budget')),
                  location: values.get('location') || null, propertyType: values.get('propertyType') || null,
                  bedrooms: values.get('bedrooms') === '' ? null : Number(values.get('bedrooms')),
                  intent: values.get('intent') || null
                })
              }}>
                <label>Requirement title<input name="title" defaultValue={item.title} required maxLength={120} /></label>
                <label>Requirements<textarea name="requirements" defaultValue={item.requirements} maxLength={2000} /></label>
                <label>Budget<input name="budget" type="number" min="0" step="0.01" defaultValue={item.budget ?? ''} /></label>
                <label>Location<input name="location" maxLength={120} defaultValue={item.location ?? ''} /></label>
                <label>Property type<input name="propertyType" maxLength={80} defaultValue={item.propertyType ?? ''} /></label>
                <label>Bedrooms<input name="bedrooms" type="number" min="0" max="99" defaultValue={item.bedrooms ?? ''} /></label>
                <label>Intent<input name="intent" maxLength={80} defaultValue={item.intent ?? ''} /></label>
                <button className="secondary" disabled={busy}>Save requirement</button>
              </form>
            </details>
            <div className="record-actions">
              {['New', 'Closed'].includes(item.status) && <button disabled={busy} className="secondary" onClick={() => save('patch', '/enquiries/' + item._id, { status: 'Qualified' })}>Qualify</button>}
              {item.status === 'Qualified' && <button disabled={busy} className="primary" onClick={() => save('patch', '/enquiries/' + item._id, { status: 'Converted' })}>Convert enquiry</button>}
              {['New', 'Qualified'].includes(item.status) && <button disabled={busy} className="secondary" onClick={() => save('patch', '/enquiries/' + item._id, { status: 'Closed' })}>Close enquiry</button>}
              <Link className="secondary" to={'/appointments?' + query}>
                {!latest || latest.status === 'Cancelled' ? 'Schedule appointment' : 'Schedule another viewing'}
              </Link>
              <Link className="secondary" to={'/quotations?' + query}>Draft quotation</Link>
            </div>
            {appointments.map(record => <div className="record-actions" key={record._id}>
              <small>{title(record)} · {appointmentTime(record.startsAt, record.timezone || timezone)} · {record.status}</small>
              <Link className="secondary" to={'/appointments?' + query + '&appointmentId=' + record._id}>View appointment</Link>
              {['Scheduled', 'Confirmed', 'No-show'].includes(record.status) &&
                <Link className="secondary" to={'/appointments?' + query + '&appointmentId=' + record._id + '&action=reschedule'}>Reschedule</Link>}
              {record.active && <button className="secondary" disabled={busy} onClick={async () => {
                if (!window.confirm('Cancel this appointment?')) return
                setBusy(true); setError('')
                try {
                  await api.patch('/appointments/' + record._id + '/status', { from: record.status, status: 'Cancelled' })
                  refresh()
                } catch (failure) { setError(errorMessage(failure)) }
                finally { setBusy(false) }
              }}>Cancel</button>}
            </div>)}
            {lead.quotations.filter(record => record.enquiryId === item._id).map(record => <small key={record._id}>Quotation · {title(record)} · {record.status}</small>)}
          </article>
        })}
      </section>
      <form className="card" onSubmit={async event => {
        event.preventDefault()
        const form = event.currentTarget
        const values = new FormData(form)
        if (await save('post', '/enquiries', {
          requestId, title: values.get('title'), requirements: values.get('requirements'),
          ...(values.get('budget') !== '' ? { budget: Number(values.get('budget')) } : {}),
          createOpportunity: values.has('createOpportunity')
        }, form)) setRequestId(crypto.randomUUID())
      }}>
        <h2>New enquiry</h2><label>Requirement title<input name="title" maxLength={120} required /></label>
        <label>Requirements<textarea name="requirements" maxLength={2000} /></label>
        <label>Budget<input name="budget" type="number" min="0" step="0.01" /></label>
        <label><input name="createOpportunity" type="checkbox" /> Create an opportunity now</label>
        <button className="primary" disabled={busy}>Save enquiry</button>
      </form>
      <section className="card"><h2>Appointments and quotations</h2>
        {lead.appointments.map(row => <div className="record-actions" key={row._id}>
          <p>{row.kind} · {row.productTitle} · {appointmentTime(row.startsAt, row.timezone || timezone)} · {row.status}</p>
          {!row.enquiryId && <small>{row.opportunityId ? 'General opportunity' : 'Unlinked'}</small>}
          <Link className="secondary" to={'/appointments?appointmentId=' + row._id}>{row.opportunityId ? 'View appointment' : 'View or associate appointment'}</Link>
          {row.emailJobs?.filter(job => job.status !== 'Sent').map(job =>
            <small key={job._id}>{job.kind} email · {gmailDeliveryLabel(job.status)}
              {['Failed', 'Unknown'].includes(job.status) && <> · <Link to={'/appointments?appointmentId=' + row._id}>Review email delivery</Link></>}
            </small>)}
        </div>)}
        {lead.quotations.map(row => <p key={row._id}>Quotation · {row.productTitle} · {row.status}{row.acceptance?.messageId &&
          <> · <Link to={'/quotations?quotationId=' + row._id}>Accepted quotation and reservation</Link></>}</p>)}
        {!lead.appointments.length && !lead.quotations.length && <p className="muted">No appointments or quotations.</p>}
      </section>
      <section className="card"><h2>Activity and conversations</h2>
        {followUps.length > 0 && <section aria-labelledby="open-follow-ups">
          <h3 id="open-follow-ups">Open follow-ups ({followUps.length})</h3>
          {followUps.map(activity)}
        </section>}
        {activities.filter(item => item.kind !== 'Follow-up' || item.completedAt).map(activity)}
        <form onSubmit={event => {
          event.preventDefault()
          const form = event.currentTarget
          const values = new FormData(form)
          save('post', '/activities', { text: values.get('text'), kind: values.get('kind'),
            ...(values.get('enquiryId') ? { enquiryId: values.get('enquiryId') } : {}),
            ...(values.get('dueAt') ? { dueAt: new Date(values.get('dueAt')).toISOString() } : {})
          }, form)
        }}>
          <label>Activity type<select name="kind"><option>Note</option><option>Follow-up</option></select></label>
          <label>Enquiry<select name="enquiryId"><option value="">General lead activity</option>{lead.enquiries?.map(item => <option key={item._id} value={item._id}>{item.title}</option>)}</select></label>
          <label>Due date<input type="datetime-local" name="dueAt" /></label>
          <label>Internal details<textarea name="text" maxLength={2000} required /></label>
          <button className="primary" disabled={busy}>Add activity</button>
        </form>
      </section>
    </>}
  </>
}
