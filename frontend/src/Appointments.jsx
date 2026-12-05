import { CalendarDays, CalendarCheck, CalendarClock } from 'lucide-react'
import { EmptyPanel, MetricStrip } from './WorkspaceVisuals.jsx'
import { gmailDeliveryLabel } from './GmailDeliveryActions.jsx'
import { useLocation, useSearchParams } from 'react-router-dom'
import { Avatar, Status } from './Presentation.jsx'
import React, { useCallback, useState } from 'react'
import { api, errorMessage } from './api'
import { useGmailUpdates } from './useGmailUpdates'
import { useRecords } from './pages'

export function RecordPicker({ kind, label, id, onChange, selectedRecord }) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const { response, error, loading } = useRecords(`/${kind}?search=${encodeURIComponent(search)}`)
  const records = response?.data.filter(record => kind === 'leads' || ['Available', 'Reserved'].includes(record.status)) || []
  const choices = selectedRecord && !records.some(record => record._id === selectedRecord._id) ? [selectedRecord, ...records] : records
  return <div>
    <label>Search {label.toLowerCase()}
      <span className="search">
        <input value={query} maxLength={100} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            if (search !== query.trim()) onChange('')
            setSearch(query.trim())
          }
        }} />
        <button type="button" className="secondary" onClick={() => {
          if (search !== query.trim()) onChange('')
          setSearch(query.trim())
        }}>Find</button>
      </span>
    </label>
    {error && <p role="alert" className="error">{error}</p>}
    <label>{label}<select aria-label={label} required value={id} onChange={event => onChange(event.target.value, choices.find(item => item._id === event.target.value))} disabled={loading}>
      <option value="">{loading ? 'Loading…' : 'Select a result'}</option>
      {choices.map(record => <option key={record._id} value={record._id}>
        {record.title || record.name} · {record.reference || record.email || record.phone}
      </option>)}
    </select></label>
  </div>
}

export const appointmentTime = (value, timezone = 'Asia/Dubai') => new Intl.DateTimeFormat('en-AE', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: timezone
}).format(new Date(value))

function LinkedListings({ leadId, enquiryId, product, select, receive }) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [rank, setRank] = useState('')
  const params = new URLSearchParams({ leadId, enquiryId, search, ...(rank ? { rank } : {}) })
  const { response, loading, error } = useRecords('/appointments/context?' + params)
  const info = response?.data
  React.useEffect(() => { if (info) receive(info) }, [info, receive])
  return <>
    {loading && <p role="status">Finding matching listings…</p>}
    {error && <p role="alert" className="error">{error}</p>}
    {info && <>
      <p><strong>{info.customer}</strong> · {info.enquiry}</p>
      <p>Opportunity: {info.opportunity || 'No opportunity yet'} · Salesperson: {info.employee || 'Unassigned'}</p>
      <p>Budget: {info.budget == null ? 'Unspecified' : new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: info.currency }).format(info.budget)}</p>
      {info.requirements && <p>{info.requirements}</p>}
      <div className="record-actions">
        <input aria-label="Find alternative listings" value={query} onChange={event => setQuery(event.target.value)} maxLength={100} />
        <button className="secondary" type="button" onClick={() => { setRank(''); setSearch(query.trim()) }}>Find alternatives</button>
        {info.aiEnabled && <button className="secondary" type="button" onClick={() => setRank(rank ? '' : 'ai')}>{rank ? 'Use standard ranking' : 'Get AI suggestions'}</button>}
      </div>
      {info.aiNote && <p role="status">{info.aiNote}</p>}
      <label>Listing<select aria-label="Listing" required value={product?._id || ''} onChange={event => select(info.products.find(item => item._id === event.target.value))}>
        <option value="">Choose an available listing</option>
        {product && !info.products.some(item => item._id === product._id) && <option value={product._id}>{product.title}</option>}
        {info.products.map(item => <option key={item._id} value={item._id}>{item.title} · {item.warnings.length ? 'Alternative' : 'Matches requirements'}</option>)}
      </select></label>
      {product?.warnings?.length > 0 && <p role="status" className="error">{product.warnings.join(' · ')}. You can still choose this listing.</p>}
      <p className="muted">{info.followUp}</p>
    </>}
  </>
}

function AppointmentLinkPicker({ options, value, choose }) {
  return <label>Enquiry or opportunity<select value={value?.enquiryId || value?.opportunityId || ''}
    onChange={event => choose(options.find(row => (row.enquiryId || row.opportunityId) === event.target.value) || null)}>
    <option value="">Leave unlinked</option>
    {options.map(row => <option key={row.enquiryId || row.opportunityId} value={row.enquiryId || row.opportunityId}>{row.title}</option>)}
  </select></label>
}

function BookingLinks({ leadId, value, choose }) {
  const { response, error } = useRecords('/appointments/links/' + leadId)
  return <>{error && <p className="error" role="alert">{error}</p>}
    {!!response?.data.length && <AppointmentLinkPicker options={response.data} value={value} choose={choose} />}
  </>
}

function AppointmentForm({ existing, title, submit, orgTimezone }) {
  const [parameters] = useSearchParams()
  const [link, setLink] = useState(parameters.get('enquiryId') ? { enquiryId: parameters.get('enquiryId') } : null)
  const linked = link?.enquiryId
  const [leadId, setLeadId] = useState(parameters.get('leadId') || '')
  const [product, setProduct] = useState(null)
  const [context, setContext] = useState(null)
  const [location, setLocation] = useState('')
  const [saving, setSaving] = useState(false)
  const timezone = existing.timezone || context?.timezone || orgTimezone
  function select(item) { setProduct(item); setLocation(item?.location || '') }
  async function save(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const time = { localStart: form.get('startsAt'), duration: Number(form.get('duration')) }
    setSaving(true)
    try {
      if (existing._id) await submit('patch', `/appointments/${existing._id}/schedule`, { ...time, previousStart: existing.startsAt })
      else await submit('post', '/appointments', {
        ...time, leadId, enquiryId: linked, opportunityId: linked ? context?.opportunityId : link?.opportunityId,
        productId: product._id, location, notes: form.get('notes')
      })
    } finally { setSaving(false) }
  }
  return <form className="card workspace-form appointment-editor" onSubmit={save}>
    <h2>{existing._id ? 'Reschedule appointment' : `Schedule ${title.toLowerCase()}`}</h2>
    {existing._id ? <p>{existing.customerName} · {existing.productTitle} · {existing.location}</p> : <>
      {!parameters.get('enquiryId') && <RecordPicker kind="leads" label="Customer lead" id={leadId} onChange={id => {
        setLeadId(id); setLink(null); setContext(null); select(null)
      }} />}
      {leadId && !parameters.get('enquiryId') && <BookingLinks key={leadId} leadId={leadId} value={link} choose={value => {
        setLink(value); setContext(null)
      }} />}
      {linked ? <LinkedListings key={linked} leadId={leadId} enquiryId={linked} product={product} select={select} receive={setContext} />
        : <RecordPicker kind="products" label="Listing" id={product?._id || ''} onChange={(_id, item) => select(item)} />}
    </>}
    <div className="form-grid">
      <label>Start time ({timezone})<input type="datetime-local" name="startsAt" step="900" required /></label>
      <label>Duration (minutes)<input type="number" name="duration" defaultValue={existing.duration || 30} min="15" max="240" step="15" required /></label>
    </div>
    {!existing._id && <>
      <label>Location<input name="location" value={location} onChange={event => setLocation(event.target.value)} readOnly={Boolean(product?.location)} maxLength={150} required /></label>
      <label>Notes<textarea name="notes" maxLength={2000} /></label>
    </>}
    <button className="primary" disabled={saving || (!existing._id && (!leadId || !product || (linked && !context)))}>Save appointment</button>
  </form>
}

function ViewingFeedback({ item, timezone, submit, close }) {
  const [assistance, setAssistance] = useState(null)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const existing = item.completion || {}
  const edit = item.status === 'Completed'
  async function assist(form) {
    setWorking(true)
    setError('')
    try {
      const { data } = await api.post('/appointments/' + item._id + '/feedback-assistance', fields(form))
      setAssistance(data.data)
    } catch (failure) { setError(errorMessage(failure)) }
    finally { setWorking(false) }
  }
  function fields(form) {
    const values = new FormData(form)
    return { interest: values.get('interest'), feedback: values.get('feedback'), concerns: values.get('concerns'),
      nextAction: values.get('nextAction'), followUpLocal: values.get('followUpLocal') || undefined,
      createFollowUp: values.has('createFollowUp') }
  }
  return <form onSubmit={async event => {
    event.preventDefault()
    if (await submit('patch', '/appointments/' + item._id + (edit ? '/feedback' : '/completion'), fields(event.currentTarget))) close()
  }}>
    <h3>{edit ? 'Viewing feedback' : 'Complete viewing'}</h3>
    <label>Customer interest<select name="interest" defaultValue={existing.interest || 'Undecided'}>
      {['Interested', 'Considering', 'Not interested', 'Undecided'].map(value => <option key={value}>{value}</option>)}
    </select></label>
    <label>Feedback<textarea name="feedback" maxLength={2000} defaultValue={item.feedback || ''} /></label>
    <label>Concerns<textarea name="concerns" maxLength={2000} defaultValue={existing.concerns || ''} /></label>
    <label>Next action<input name="nextAction" maxLength={500} defaultValue={existing.nextAction || ''} /></label>
    <label>Follow-up date and time ({timezone})<input type="datetime-local" name="followUpLocal" defaultValue={existing.followUpAt ?
      new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' })
        .format(new Date(existing.followUpAt)).replace(' ', 'T') : undefined} /></label>
    {item.followUpTaskId ? <p>Follow-up task recorded in Lead Details.</p>
      : <label className="appointment-email-approval"><input name="createFollowUp" type="checkbox" /> Approve creating a follow-up task</label>}
    <div className="record-actions">
      <button className="primary">{edit ? 'Save feedback' : 'Confirm completion'}</button>
      <button type="button" className="secondary generate-action" aria-busy={working} disabled={working} onClick={event => assist(event.currentTarget.form)}>Suggest alternatives and follow-up</button>
      <button type="button" className="secondary" onClick={close}>Close feedback form</button>
    </div>
    {assistance && <><p>{assistance.alternatives.length ? assistance.alternatives.join(' · ') : 'No matching alternatives are available.'}</p>
      {assistance.draft && <label>Draft for review<textarea defaultValue={assistance.draft} key={assistance.draft} /></label>}</>}
    {error && <p role="alert" className="error">{error}</p>}
  </form>
}

function AppointmentDetail({ id, revision, submit, reschedule, orgTimezone }) {
  const { response, loading, error } = useRecords('/appointments/' + id, revision)
  const item = response?.data
  const [approve, setApprove] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [link, setLink] = useState(null)
  const [draft, setDraft] = useState(null)
  const [draftNote, setDraftNote] = useState('')
  const [drafting, setDrafting] = useState(false)
  async function suggestDraft() {
    setDrafting(true)
    setDraftNote('')
    try {
      const { data } = await api.get('/appointments/' + id, { params: { draft: 'ai' } })
      setDraft(data.draft.body)
      setDraftNote(data.aiNote || '')
    } catch (error) { setDraftNote(errorMessage(error)) }
    finally { setDrafting(false) }
  }
  if (loading && !response) return <p role="status">Loading appointment…</p>
  if (error || !item) return <p role="alert" className="error">{error}</p>
  const change = (status, email) => submit('patch', `/appointments/${item._id}/status`, { from: item.status, status, ...(email ? { email } : {}) })
  const emailPath = '/appointments/' + item._id + '/email'
  return <section className="card module-panel appointment-detail">
    <div className="workspace-detail-head"><Avatar name={item.customerName} /><div>
      <h2>{item.customerName} · {item.productTitle}</h2>
      <p>{appointmentTime(item.startsAt, item.timezone || orgTimezone)} · {item.location}</p>
    </div><Status>{item.status}</Status></div>
    <div className="record-actions">
      {['Scheduled', 'Confirmed', 'No-show'].includes(item.status) && <button className="secondary" onClick={() => reschedule(item)}>Reschedule</button>}
      {item.active && <button className="secondary danger-action" onClick={() => { if (window.confirm('Cancel this appointment?')) change('Cancelled') }}>Cancel appointment</button>}
      {item.active && Date.parse(item.startsAt) <= Date.now() && <>
        <button className="secondary" onClick={() => setFeedbackOpen(true)}>Mark completed</button>
        <button className="secondary" onClick={() => change('No-show')}>Mark no-show</button>
      </>}
    </div>
    {item.status === 'Completed' && <button className="secondary" onClick={() => setFeedbackOpen(!feedbackOpen)}>Enter or edit feedback</button>}
    {feedbackOpen && <ViewingFeedback item={item} timezone={item.timezone || orgTimezone} submit={submit} close={() => setFeedbackOpen(false)} />}
    {!item.opportunityId && response.links.some(row => !item.enquiryId || row.enquiryId === item.enquiryId) &&
      <div className="record-actions">
        <AppointmentLinkPicker options={response.links.filter(row => !item.enquiryId || row.enquiryId === item.enquiryId)} value={link} choose={setLink} />
        <button className="secondary" disabled={!link} onClick={() => {
          if (window.confirm('Associate this appointment with the selected enquiry or opportunity?')) submit('patch', '/appointments/' + id + '/link', {
            enquiryId: link.enquiryId, opportunityId: link.opportunityId
          })
        }}>Associate appointment</button>
      </div>}
    {(item.status === 'Scheduled' || response.canApproveEmail) && <form onSubmit={event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      if (approve && !window.confirm('Approve this email and any scheduled appointment updates for this customer?')) return
      const approval = approve ? { approved: true, body: values.get('body'), ...(values.get('hours') ? { reminderHours: Number(values.get('hours')) } : {}) } : null
      if (item.status === 'Scheduled') change('Confirmed', approval)
      else if (approval) submit('patch', emailPath, approval)
    }}>
      <label className="appointment-email-approval"><input type="checkbox" disabled={!response.emailAvailable} checked={approve} onChange={event => setApprove(event.target.checked)} /> Approve confirmation email and later rescheduling or cancellation emails</label>
      {approve && <>
        <label>Confirmation email draft<textarea name="body" maxLength={4000} required value={draft ?? response.draft.body} onChange={event => setDraft(event.target.value)} /></label>
        {response.aiEnabled && <button type="button" className="secondary generate-action" aria-busy={drafting} disabled={drafting} onClick={suggestDraft}>Suggest email wording with AI</button>}
        {draftNote && <p role="status">{draftNote}</p>}
        <label>Send reminder this many hours before the appointment<input type="number" name="hours" min="1" max="168" placeholder="Optional" /></label>
      </>}
      <button className="primary" disabled={item.status === 'Confirmed' && !approve}>{item.status === 'Scheduled' ? 'Confirm appointment' : 'Approve and queue email'}</button>
    </form>}
    {response.canApproveCancellation && <button className="secondary" onClick={() => {
      if (window.confirm('Approve the cancellation email for this customer?')) submit('patch', emailPath, { approved: true })
    }}>Approve cancellation email</button>}
    <h3>Appointment history</h3>
    {item.history?.length ? item.history.map(entry => <p key={entry._id}>
      {entry.status}{entry.at && <> · Recorded {appointmentTime(entry.at, item.timezone || orgTimezone)}</>}
      {' · Appointment '}{appointmentTime(entry.startsAt, item.timezone || orgTimezone)}
      {entry.previousStart && <> · Previously {appointmentTime(entry.previousStart, item.timezone || orgTimezone)}</>}
    </p>) : <p className="muted">No earlier changes recorded.</p>}
    {!!item.emailJobs?.length && <><h3>Email activity</h3>{item.emailJobs.map(job => <div className="record-actions" key={job._id}>
      <p>{job.kind} · {gmailDeliveryLabel(job.status)}{job.failure && <> · {job.failure}</>}
        {job.status === 'Pending' && <> · {appointmentTime(job.dueAt, item.timezone || orgTimezone)}</>}
      </p>
      {job.status === 'Unknown' && <>
        {job.nextCheckAt && <small role="status">Gmail check queued</small>}
        <button className="secondary" onClick={() =>
          submit('patch', emailPath, { approved: true, jobId: job._id, checkOnly: true })}>Check Gmail Sent</button>
      </>}
      {response.emailAvailable && response.retryableEmails.includes(job._id) && <button className="secondary" onClick={() => {
        const prompt = job.status === 'Unknown'
          ? 'Check Gmail Sent and approve a retry if the email is missing?'
          : 'Approve retrying this appointment email?'
        if (window.confirm(prompt)) submit('patch', emailPath, { approved: true, jobId: job._id })
      }}>Approve retry</button>}
    </div>)}</>}
  </section>
}

export default function Appointments(props) {
  const { key } = useLocation()
  return <AppointmentPage key={key} {...props} />
}

function AppointmentPage({ industry, timezone = 'Asia/Dubai' }) {
  const title = industry === 'real-estate' ? 'Viewing' : 'Test drive'
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [parameters] = useSearchParams()
  const target = parameters.get('appointmentId')
  const [selected, setSelected] = useState(target)
  const [form, setForm] = useState(() => parameters.has('enquiryId') && !target ? {} : null)
  const [writeError, setWriteError] = useState('')
  const [working, setWorking] = useState(false)
  const refresh = useCallback(() => setRevision(previous => previous + 1), [])
  useGmailUpdates(refresh)
  const requestedAction = parameters.get('action')
  React.useEffect(() => {
    if (!target || requestedAction !== 'reschedule') return
    const controller = new AbortController()
    api.get('/appointments/' + target, { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setForm(data.data)
    }).catch(failure => {
      if (!controller.signal.aborted) setWriteError(errorMessage(failure))
    })
    return () => controller.abort()
  }, [target, requestedAction])
  const { response, error, loading } = useRecords(`/appointments?page=${page}`, revision)
  async function submit(method, url, body) {
    setWriteError('')
    setWorking(true)
    try {
      const result = await api[method](url, body)
      if (method === 'post') { setPage(1); setSelected(result.data.data._id) }
      setForm(null)
      refresh()
      return true
    } catch (failure) { setWriteError(errorMessage(failure)); return false }
    finally { setWorking(false) }
  }
  return <>
    <div className="heading"><div><h1>Appointments</h1><p>Schedule {title.toLowerCase()} appointments and manage their status.</p></div>
      <button className="primary" onClick={() => setForm(form ? null : {})}>{form ? 'Close form' : 'New appointment'}</button>
    </div>
    {response && <MetricStrip label="Appointment overview" items={[
      ['Appointments', response.total, CalendarDays],
      ['Scheduled on this page', response.data.filter(item => item.status === 'Scheduled').length, CalendarClock],
      ['Confirmed on this page', response.data.filter(item => item.status === 'Confirmed').length, CalendarCheck]
    ]} />}
    {form && <AppointmentForm key={form._id || 'new'} existing={form} title={title} submit={submit} orgTimezone={timezone} />}
    {(error || writeError) && <p role="alert" className="error">{error || writeError}</p>}
    {selected && <AppointmentDetail key={selected} id={selected} revision={revision} submit={submit} reschedule={setForm} orgTimezone={timezone} />}
    {loading && <p role="status">Loading appointments…</p>}
    {response && <section className="card workspace-register appointment-register">
      {response.data.length ? <div className="table-wrap"><table>
        <thead><tr><th>Customer</th><th>Listing</th><th>Time</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>{response.data.map(item => <tr key={item._id}>
          <td><div className="customer-cell"><Avatar name={item.customerName} /><strong>{item.customerName}</strong></div></td>
          <td>{item.productTitle}<small>{item.location}</small></td>
          <td>{appointmentTime(item.startsAt, item.timezone || timezone)}<small>{item.duration} minutes</small></td>
          <td><Status>{item.status}</Status></td>
          <td><button className="secondary" disabled={working} onClick={() => setSelected(item._id)}>View appointment</button></td>
        </tr>)}</tbody>
      </table></div> : <EmptyPanel icon={CalendarDays}>No appointments scheduled.</EmptyPanel>}
      <div className="pagination"><span>{response.total} appointments · Page {response.page}</span>
        <button className="secondary" disabled={page === 1} onClick={() => { setForm(null); setPage(page - 1) }}>Previous</button>
        <button className="secondary" disabled={page * response.pageSize >= response.total} onClick={() => { setForm(null); setPage(page + 1) }}>Next</button>
      </div>
    </section>}
  </>
}
