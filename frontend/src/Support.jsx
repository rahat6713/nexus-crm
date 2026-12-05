import { Headset } from 'lucide-react'
import { EmptyPanel } from './WorkspaceVisuals.jsx'
import { safeAttachmentName } from '../../shared/attachmentName.mjs'
import { Status } from './Presentation.jsx'
import React, { useCallback, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, errorMessage } from './api'
import { EmailBody } from './EmailBody.jsx'
import { GmailDeliveryActions, gmailDeliveryLabel } from './GmailDeliveryActions.jsx'
import { useRecords } from './pages'
import { useGmailUpdates } from './useGmailUpdates'

const states = ['Open', 'Assigned', 'In Progress', 'Waiting for Customer', 'Resolved', 'Closed']
const categories = ['Handover', 'Maintenance', 'Documentation', 'Billing', 'Complaint', 'General']
const priorities = ['Low', 'Normal', 'High', 'Urgent']
const sources = ['Manual', 'Email', 'Phone', 'WhatsApp', 'Walk-in']
const kinds = ['Acknowledgement', 'Progress update', 'Resolution confirmation', 'Satisfaction follow-up']
const transitions = {
  Open: ['In Progress', 'Resolved'], Assigned: ['Open', 'In Progress', 'Waiting for Customer', 'Resolved'],
  'In Progress': ['Waiting for Customer', 'Resolved'], 'Waiting for Customer': ['In Progress', 'Resolved'],
  Resolved: ['Closed', 'Open', 'In Progress'], Closed: ['Open']
}
const time = when => when ? new Date(when).toLocaleString() : '—'
const hours = ms => ms == null ? '—' : (ms / 3600000).toFixed(1) + ' h'
const valuesOf = form => Object.fromEntries([...new FormData(form)].filter(([, value]) => value !== ''))
const options = list => list.map(item => <option key={item}>{item}</option>)

function CustomerLinks({ ticket, creating = false }) {
  const [lookup, setLookup] = useState('')
  const [property, setProperty] = useState('')
  const [leadId, setLead] = useState(ticket?.leadId || '')
  const [quotationId, setSale] = useState(ticket?.quotationId || '')
  const [enquiryId, setEnquiry] = useState(ticket?.enquiryId || '')
  const [productId, setProduct] = useState(ticket?.productId || '')
  const params = new URLSearchParams({ q: lookup, property, ...(leadId ? { leadId } : {}) })
  const { response, error } = useRecords('/support/options?' + params)
  const data = response?.data
  return <fieldset>
    <legend>Customer and sale</legend>
    <label>Search customers<input value={lookup} onChange={event => setLookup(event.target.value)} placeholder="Name, email or phone" /></label>
    <label>Existing customer<select name="leadId" required={!creating} value={leadId} onChange={event => {
      setLead(event.target.value); setSale(''); setEnquiry(''); setProduct('')
    }}>
      <option value="">{creating ? 'Enter customer name manually' : 'Select customer'}</option>
      {ticket?.leadId && !data?.customers.some(row => row._id === ticket.leadId) &&
        <option value={ticket.leadId}>{ticket.customerName}</option>}
      {leadId && leadId !== ticket?.leadId && !data?.customers.some(row => row._id === leadId) && <option value={leadId}>Selected customer</option>}
      {data?.customers.map(row => <option key={row._id} value={row._id}>{row.name}{row.email && ' · ' + row.email}</option>)}
    </select></label>
    {creating && !leadId && <label>Customer name<input name="customerName" maxLength={120} required /></label>}
    {leadId && <>
      <label>Completed sale<select name="quotationId" value={quotationId} onChange={event => setSale(event.target.value)}>
        <option value="">Select separately or leave unlinked</option>
        {data?.sales.map(row => <option key={row.quotationId} value={row.quotationId}>
          {row.propertyName} · {row.enquiryTitle || 'Original opportunity'} · {time(row.saleCompletedAt)}
        </option>)}
      </select></label>
      {!quotationId && <>
        <label>Enquiry<select name="enquiryId" value={enquiryId} onChange={event => setEnquiry(event.target.value)}>
          <option value="">No linked enquiry</option>
          {data?.enquiries.map(row => <option key={row._id} value={row._id}>{row.title}</option>)}
        </select></label>
        <label>Search properties<input value={property} onChange={event => setProperty(event.target.value)} /></label>
        <label>Linked property<select name="productId" value={productId} onChange={event => setProduct(event.target.value)}>
          <option value="">No linked property</option>
          {productId && !data?.products.some(row => row._id === productId) &&
            <option value={productId}>{productId === ticket?.productId ? ticket.propertyName : 'Selected property'}</option>}
          {data?.products.map(row => <option key={row._id} value={row._id}>{row.title} · {row.reference}</option>)}
        </select></label>
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </fieldset>
}

function TicketFields({ ticket, staff, canManage }) {
  return <>
    <label>Category<select name="category" defaultValue={ticket?.category || 'General'}>{options(categories)}</select></label>
    <label>Priority<select name="priority" defaultValue={ticket?.priority || 'Normal'}>{options(priorities)}</select></label>
    <label>Communication source<select name="source" defaultValue={ticket?.source || 'Manual'}>{options(sources)}</select></label>
    {canManage && <label>Assigned staff<select name="assigneeId" defaultValue={ticket?.assigneeId || ''}>
      <option value="">{ticket ? 'Unassigned' : 'Use automatic assignment rules'}</option>
      {staff.map(row => <option value={row._id} key={row._id}>{row.name}</option>)}
    </select></label>}
  </>
}

function SupportSettings({ close, mutate, busy, revision }) {
  const { response, error } = useRecords('/support/settings', revision)
  const settings = response?.data
  return <section className="card workspace-form">
    <h2>Support SLA settings</h2>
    <p>Deadline changes apply to new and reopened tickets. The clock runs in elapsed hours.</p>
    {error && <p role="alert">{error}</p>}
    {settings && <form onSubmit={event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      mutate(async () => {
        await api.patch('/support/settings', { autoAssign: form.has('autoAssign'), responseHours: +form.get('responseHours'),
          resolutionHours: +form.get('resolutionHours'), reminderHours: +form.get('reminderHours') })
        close()
      })
    }}>
      <label className="appointment-email-approval"><input name="autoAssign" type="checkbox" defaultChecked={settings.autoAssign} /> Automatically assign available support staff</label>
      <label>First response deadline (hours)<input name="responseHours" type="number" min="1" max="720" required defaultValue={settings.responseHours} /></label>
      <label>Resolution deadline (hours)<input name="resolutionHours" type="number" min="1" max="2160" required defaultValue={settings.resolutionHours} /></label>
      <label>Reminder lead time (hours)<input name="reminderHours" type="number" min="0" max="168" required defaultValue={settings.reminderHours} /></label>
      <button className="primary" disabled={busy}>Save support settings</button>
    </form>}
  </section>
}

function TicketDetail({ id, revision, refresh, canManage, staff, mutate, busy }) {
  const endpoint = '/support/' + id
  const { response, error } = useRecords(endpoint, revision)
  const [panel, setPanel] = useState('')
  const [target, setTarget] = useState('')
  const [kind, setKind] = useState(kinds[0])
  const [draft, setDraft] = useState(null)
  const [suggestion, setSuggestion] = useState(null)
  const { response: threadOptions, error: threadError } = useRecords(panel === 'thread' ? endpoint + '/threads' : null, revision)
  if (error) return <p role="alert">{error}</p>
  if (!response) return <p role="status">Loading ticket…</p>
  const { ticket, incoming, outgoing, files, customer, staff: people, gmailLive, enquiryTitle, quotationReference, canViewQuotation } = response.data
  const names = Object.fromEntries(people.map(row => [row._id, row.name]))
  const toggle = value => setPanel(panel === value ? '' : value)
  async function download(path, name) {
    await mutate(async () => {
      const { data } = await api.get(endpoint + path, { responseType: 'blob' })
      const url = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = url
      link.download = safeAttachmentName(name)
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }, false)
  }
  const submit = (event, method, path, transform = values => values) => {
    event.preventDefault()
    const form = event.currentTarget
    mutate(async () => {
      await api[method](endpoint + path, transform(valuesOf(form), form))
      form.reset()
      setTarget('')
      setPanel('')
    })
  }
  return <section className="card module-panel support-detail">
    <Link to="/support">All support tickets</Link>
    <div className="workspace-detail-head"><span className="workspace-symbol"><Headset size={21} aria-hidden="true" /></span><div>
      <h2>{ticket.reference} · {ticket.subject}</h2><p>{ticket.category} · {ticket.source}</p>
    </div><div className="record-actions"><Status>{ticket.status}</Status><Status>{ticket.priority}</Status></div></div>
    <p>{ticket.description}</p>
    <p>{ticket.customerName}{customer?.email && ' · ' + customer.email}{customer?.phone && ' · ' + customer.phone}</p>
    {ticket.propertyName && <p>Linked property · {ticket.propertyName}</p>}
    {ticket.enquiryId && <p>Linked enquiry · {enquiryTitle || ticket.enquiryId}</p>}
    {ticket.quotationId && <p>Completed sale · {time(ticket.saleCompletedAt)}{quotationReference && ' · ' + quotationReference}{' '}
      {canViewQuotation && <Link to={'/quotations?quotationId=' + ticket.quotationId}>View quotation</Link>}</p>}
    <p>Assigned to {names[ticket.assigneeId] || 'Unassigned'}</p>
    <p>First response due {time(ticket.responseDueAt)} · Resolution due {time(ticket.resolutionDueAt)}</p>
    {ticket.resolution && <p>Resolution · {ticket.resolution}</p>}
    {ticket.reviewPending && <p role="status">Gmail request needs manual review.</p>}
    {ticket.reviewDismissed && <p>Dismissed during support review.</p>}
    {canManage && <>
      <div className="record-actions">
        <button className="secondary" onClick={() => toggle('details')}>Edit ticket</button>
        <button className="secondary" onClick={() => toggle('links')}>Link customer and sale</button>
        {!ticket.mailbox && ticket.customerEmail && <button className="secondary" onClick={() => toggle('thread')}>Link Gmail conversation</button>}
        {ticket.reviewPending
          ? <><button className="primary" disabled={busy} onClick={() => mutate(() => api.patch(endpoint + '/details', { confirmReview: true }))}>Confirm support request</button>
            <button className="secondary" disabled={busy} onClick={() => {
              if (window.confirm('Dismiss this request from the support review queue?')) mutate(() => api.patch(endpoint + '/details', { dismissReview: true }))
            }}>Dismiss request</button></>
          : !ticket.reviewDismissed && <button className="secondary" onClick={() => toggle('status')}>Update status</button>}
        <button className="secondary" disabled={busy} onClick={() => mutate(async () => {
          const { data } = await api.post(endpoint + '/assist')
          setSuggestion(data.data)
        }, false)}>Suggest next steps</button>
      </div>
      {panel === 'details' && <form onSubmit={event => submit(event, 'patch', '/details', values => ({ ...values, assigneeId: values.assigneeId || null }))}>
        <TicketFields ticket={ticket} staff={staff} canManage />
        <button className="primary" disabled={busy}>Save ticket details</button>
      </form>}
      {panel === 'links' && <form onSubmit={event => submit(event, 'patch', '/links')}>
        <CustomerLinks ticket={ticket} />
        <button className="primary" disabled={busy}>Save links</button>
      </form>}
      {panel === 'thread' && <form onSubmit={event => submit(event, 'patch', '/thread')}>
        {threadError && <p role="alert">{threadError}</p>}
        <label>Customer Gmail message<select name="messageId" required>
          <option value="">Select original email</option>
          {threadOptions?.data.map(row => <option key={row._id} value={row._id}>{row.subject} · {time(row.occurredAt)}</option>)}
        </select></label>
        <button className="primary" disabled={busy}>Link selected conversation</button>
      </form>}
      {panel === 'status' && <form onSubmit={event => submit(event, 'patch', '/status', values => ({ ...values, from: ticket.status, to: target }))}>
        <label>Next status<select value={target} onChange={event => setTarget(event.target.value)} required>
          <option value="">Choose a status</option>{options(transitions[ticket.status])}
        </select></label>
        {target === 'Resolved' && <>
          <label>Resolution note<textarea name="resolution" required maxLength={3000} /></label>
          <label>Customer-facing resolution (optional)<textarea name="customerResolution" maxLength={1000} /></label>
        </>}
        <button className="primary" disabled={busy}>Save status</button>
      </form>}
      {suggestion && <section>
        <h3>Suggested next steps · {suggestion.provider}</h3>
        <p>{suggestion.intent} · {suggestion.category} · {suggestion.priority}</p>
        <h4>Issue summary</h4><p>{suggestion.summary}</p>
        <h4>Recommended actions</h4><p>{suggestion.action}</p>
        <h4>Suggested customer response</h4><p>{suggestion.response}</p>
        {draft && <button className="secondary" onClick={() => setDraft({ ...draft, body: suggestion.response })}>Use suggested wording in draft</button>}
      </section>}
      <h3>Internal notes</h3>
      <form onSubmit={event => submit(event, 'post', '/notes')}>
        <label>Internal note<textarea name="note" required maxLength={3000} /></label>
        <button className="secondary" disabled={busy}>Add internal note</button>
      </form>
      <h3>Attachments</h3>
      <form onSubmit={event => submit(event, 'post', '/files', (_values, form) => new FormData(form))}>
        <label>Ticket attachment<input name="attachment" type="file" required /></label>
        <button className="secondary" disabled={busy}>Upload attachment</button>
      </form>
    </>}
    {files.map(file => <p key={file._id}><button className="secondary" onClick={() => download('/files/' + file._id, file.name)}>{file.name}</button></p>)}
    <h3>Communication history</h3>
    {canManage && !ticket.reviewPending && !ticket.reviewDismissed && <>
      <label>Support email type<select value={kind} onChange={event => { setDraft(null); setKind(event.target.value) }}>
        {options(['Resolved', 'Closed'].includes(ticket.status) ? kinds : kinds.slice(0, 2))}
      </select></label>
      <button className="secondary" disabled={busy} onClick={() => mutate(async () => {
        const { data } = await api.get(endpoint + '/email', { params: { kind } })
        setDraft(data.data)
      }, false)}>Prepare support email</button>
      {draft && <form className="card compose-card" onSubmit={event => {
        event.preventDefault()
        if (!window.confirm('Approve and send this email in the existing Gmail conversation?')) return
        mutate(async () => { await api.post(endpoint + '/email', { ...draft, kind, approved: true }, { timeout: 240000 }); setDraft(null) })
      }}>
        <label>Review email<textarea required maxLength={6000} value={draft.body} onChange={event => setDraft({ ...draft, body: event.target.value })} /></label>
        {gmailLive && ticket.mailbox ? <button className="primary" disabled={busy}>Approve and send support email</button>
          : <p>A connected Gmail mailbox and linked original conversation are required to send.</p>}
      </form>}
    </>}
    {incoming.map(mail => <article className="inbox-message" key={mail._id}>
      <strong>{mail.subject}</strong><p>{mail.sender} · {time(mail.occurredAt)}</p>
      <EmailBody body={mail.body} />
      {mail.attachments?.map(file => <button key={file.key} className="secondary attachment-action"
        onClick={() => download('/incoming/' + mail._id + '/attachments/' + encodeURIComponent(file.key), file.name)}>{file.name}</button>)}
    </article>)}
    {outgoing.map(mail => <article className="inbox-message" key={mail._id}>
      <strong>{mail.supportEmailKind && mail.supportEmailKind + ' · '}{mail.subject}</strong><p>{time(mail.occurredAt || mail.createdAt)}</p><pre className="quotation-email-preview">{mail.body}</pre>
      {canManage ? <GmailDeliveryActions message={mail} refresh={refresh} allowRetry={(mail.supportCycle ?? 0) === (ticket.cycle ?? 0) && !ticket.reviewPending && !ticket.reviewDismissed} /> : <small>{gmailDeliveryLabel(mail.deliveryStatus)}</small>}
    </article>)}
    <h3>Audit history</h3>
    {!ticket.audit.some(event => event.action === 'Created') && <p>Legacy ticket created {time(ticket.createdAt)}</p>}
    {!!ticket.audit.length && <ol>{ticket.audit.map(event => <li key={event._id}>
      {time(event.at)} · {names[event.actorId] || 'System'} · {event.action}{event.detail && ' · ' + event.detail}
    </li>)}</ol>}
  </section>
}

export default function Support({ canManage, canConfigure }) {
  const [parameters, setParameters] = useSearchParams()
  const highlight = parameters.get('highlight')
  const [adding, setAdding] = useState(false)
  const [settings, setSettings] = useState(false)
  const [page, setPage] = useState(1)
  const [filters, setFilters] = useState({})
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const query = new URLSearchParams({ ...filters, page })
  const { response, loading, error } = useRecords(highlight ? null : '/support?' + query, revision)
  const { response: overview } = useRecords(highlight ? null : '/support/report', revision)
  const { response: optionData } = useRecords('/support/options', revision)
  const staff = optionData?.data.staff || []
  const report = overview?.data
  async function mutate(action, reload = true) {
    setBusy(true)
    setFailure('')
    try { await action(); if (reload) refresh() }
    catch (exception) { setFailure(errorMessage(exception)) }
    finally { setBusy(false) }
  }
  return <>
    <div className="heading"><h1>Customer support</h1>
      {!highlight && <div className="record-actions">
        {canConfigure && <button className="secondary" onClick={() => setSettings(!settings)}>SLA settings</button>}
        <button className="primary" onClick={() => setAdding(!adding)}>{adding ? 'Close form' : 'New support ticket'}</button>
      </div>}
    </div>
    {(error || failure) && <p className="error" role="alert">{error || failure}</p>}
    {highlight ? <TicketDetail key={highlight} id={highlight} {...{ revision, refresh, canManage, staff, mutate, busy }} /> : <>
      {settings && <SupportSettings close={() => setSettings(false)} {...{ revision, mutate, busy }} />}
      {adding && <form className="card" onSubmit={event => {
        event.preventDefault()
        const values = valuesOf(event.currentTarget)
        mutate(async () => {
          const { data } = await api.post('/support', values)
          setAdding(false)
          setParameters({ highlight: data.data._id })
        })
      }}>
        <h2>New support ticket</h2>
        <CustomerLinks creating />
        <label>Subject<input name="subject" required maxLength={140} /></label>
        <label>Description<textarea name="description" required maxLength={3000} /></label>
        <TicketFields {...{ staff, canManage }} />
        <button className="primary" disabled={busy}>Save ticket</button>
      </form>}
      {report && <section className="card support-overview">
        <h2>Support dashboard</h2>
        <div className="support-status-grid">{Object.entries(report.statuses).map(([name, count]) =>
          <div key={name}><Status>{name}</Status><strong>{count}</strong></div>)}</div>
        <div className="record-actions support-queues">
          <button className="secondary" onClick={() => { setPage(1); setFilters({ queue: 'overdue' }) }}>Overdue · {report.overdue}</button>
          <button className="secondary" onClick={() => { setPage(1); setFilters({ queue: 'review' }) }}>Needs review · {report.review}</button>
        </div>
        <p>Average first response {hours(report.responseMs)} · Average resolution {hours(report.resolutionMs)}</p>
      </section>}
      <form className="card" onSubmit={event => { event.preventDefault(); setPage(1); setFilters(valuesOf(event.currentTarget)) }}>
        <div className="record-actions">
          <label>Ticket reference or subject<input name="q" maxLength={120} /></label>
          <label>Filter by customer<input name="customer" maxLength={120} /></label>
          <label>Filter by property<input name="property" maxLength={120} /></label>
          <label>Filter by status<select name="status" aria-label="Filter by status"><option value="">All</option>{options(states)}</select></label>
          <label>Priority<select name="priority"><option value="">All</option>{options(priorities)}</select></label>
          <label>Category<select name="category"><option value="">All</option>{options(categories)}</select></label>
          <label>Assigned staff<select name="assigneeId"><option value="">All</option>
            {staff.map(row => <option key={row._id} value={row._id}>{row.name}</option>)}</select></label>
        </div>
        <button className="secondary">Apply filters</button>{' '}
        <button type="reset" className="secondary" onClick={() => { setPage(1); setFilters({}) }}>Clear filters</button>
      </form>
      {loading && <p role="status">Loading support tickets…</p>}
      {response && <section className="card module-panel">
        {!response.data.length && <EmptyPanel icon={Headset}>No support tickets match.</EmptyPanel>}
        {response.data.map(ticket => <article className="inbox-message" key={ticket._id}>
          <Link to={'/support?highlight=' + ticket._id}>{ticket.subject}</Link>
          <p>{ticket.reference} · {ticket.customerName}{ticket.propertyName && ' · ' + ticket.propertyName}</p>
          <div className="record-actions"><Status>{ticket.reviewPending ? 'Needs review' : ticket.status}</Status><Status>{ticket.priority || 'Normal'}</Status><small>{ticket.category || 'General'}</small></div>
        </article>)}
        <div className="pagination"><span>{response.total} tickets · Page {response.page}</span>
          <button className="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
          <button className="secondary" disabled={page * response.pageSize >= response.total} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      </section>}
    </>}
  </>
}
