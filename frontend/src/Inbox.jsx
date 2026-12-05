import { Inbox as Tray } from 'lucide-react'
import { EmptyPanel } from './WorkspaceVisuals.jsx'
import { safeAttachmentName } from '../../shared/attachmentName.mjs'
import React, { useCallback, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { EmailBody } from './EmailBody.jsx'
import { GmailDeliveryActions, gmailDeliveryLabel } from './GmailDeliveryActions.jsx'
import { api, errorMessage } from './api'
import { RecordPicker } from './Appointments'
import { useGmailUpdates } from './useGmailUpdates'
import GmailSyncStatus from './GmailSyncStatus.jsx'
import { useRecords } from './pages'

const tabs = [['inbox', 'Inbox'], ['sent', 'Sent'], ['all', 'All Conversations'], ['review', 'Needs Review']]
const labelChannel = channel => channel === 'Email' ? 'Gmail' : channel === 'Call' ? 'Calls' : channel
const date = value => value ? new Date(value).toLocaleString() : ''

function Pager({ response, move, noun }) {
  return <div className="pagination"><span>{response.total} {noun} · Page {response.page}</span>
    <button className="secondary" disabled={response.page === 1} onClick={() => move(response.page - 1)}>Previous</button>
    <button className="secondary" disabled={response.page * response.pageSize >= response.total} onClick={() => move(response.page + 1)}>Next</button>
  </div>
}

const negotiationAmount = (currency, minor) => new Intl.NumberFormat('en-AE', {
  style: 'currency', currencyDisplay: 'code', currency
}).format(minor / 100)

function NegotiationPanel({ message, reply }) {
  const navigate = useNavigate()
  const [details, setDetails] = useState(null)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const [suggestion, setSuggestion] = useState('')
  const [evidence, setEvidence] = useState('')
  const [eventId, setEventId] = useState(() => crypto.randomUUID())
  const path = '/inbox/messages/' + message._id + '/negotiation'
  async function load() {
    setBusy(true)
    setFailure('')
    try {
      const { data } = await api.get(path)
      setDetails(data.data)
      setSuggestion(current => current || data.data.analysis.draft)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  async function assist() {
    setBusy(true)
    setFailure('')
    try {
      const { data } = await api.post(path + '/analysis', {})
      setSuggestion(data.data.draft)
      setEvidence(data.data.evidence)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  async function save(event) {
    event.preventDefault()
    const start = details.canStart && !details.started
    if (!window.confirm(start ? 'Start negotiation for this linked opportunity?' : 'Record this reviewed action and any approved follow-up task?')) return
    const fields = new FormData(event.currentTarget)
    const optionalAmount = name => fields.get(name) ? Math.round(Number(fields.get(name)) * 100) : undefined
    setBusy(true)
    setFailure('')
    try {
      await api.post(path, { action: start ? 'start' : 'note', eventId, approved: true,
        counterofferMinor: optionalAmount('counteroffer'), proposalMinor: optionalAmount('proposal'),
        notes: fields.get('notes') || undefined,
        followUp: fields.get('approveTask') ? fields.get('followUp') || undefined : undefined,
        dueLocal: fields.get('approveTask') ? fields.get('dueLocal') || undefined : undefined })
      setEventId(crypto.randomUUID())
      await load()
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  async function accept() {
    if (!window.confirm('Confirm the customer’s acceptance at ' + negotiationAmount(details.currency, details.total) +
      ' and open the reservation draft? The property will only be held after separate approval.')) return
    setBusy(true)
    setFailure('')
    try {
      const { data } = await api.post('/inbox/messages/' + message._id + '/acceptance', { approved: true, amountMinor: details.total })
      navigate('/quotations?quotationId=' + data.data.quotationId)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <div className="negotiation-panel">
    {!details && <button type="button" className="secondary" disabled={busy} onClick={load}>Review quotation reply</button>}
    {details && <>
      <div className="record-actions">
        <Link to={'/leads/' + details.leadId}>{details.enquiry || 'Customer details'}</Link>
        {details.opportunityId && <Link to="/pipeline">{details.opportunity || 'Opportunity'} · {details.stage}</Link>}
        <Link to={'/quotations?quotationId=' + details.quotationId}>{details.reference}</Link>
        {details.canStart && <Link to={'/quotations?quotationId=' + details.quotationId + '&action=revise'}>Revise quotation</Link>}
      </div>
      <p>{details.analysis.intent}{['counteroffer', 'acceptance', 'rejection', 'ambiguous'].includes(details.analysis.type) &&
        <> · Interest {details.analysis.interest} · Approved {negotiationAmount(details.currency, details.total)}</>}</p>
      {details.analysis.counterofferMinor != null && <p>Customer counteroffer · {negotiationAmount(details.currency, details.analysis.counterofferMinor)}</p>}
      {details.analysis.budgetConcern && <p>Budget concern · {details.analysis.budgetConcern}</p>}
      {details.analysis.paymentRequest && <p>Payment request · {details.analysis.paymentRequest}</p>}
      {details.analysis.paymentAmountMinor != null && <p>Reported payment · {negotiationAmount(details.currency, details.analysis.paymentAmountMinor)}</p>}
      {details.analysis.paymentReference && <p>Payment reference · {details.analysis.paymentReference}</p>}
      {details.canReviewPayment && <Link className="secondary"
        to={'/quotations?quotationId=' + details.quotationId + '&paymentMessageId=' + message._id}>Review booking payment</Link>}
      {['payment', 'documents', 'cancellation'].includes(details.analysis.type) && details.reservationStatus &&
        <Link className="secondary" to={'/quotations?quotationId=' + details.quotationId}>Review existing reservation</Link>}
      <p>Approved payment terms · {details.paymentTerms || 'No payment terms recorded'}</p>
      <p>{details.analysis.nextAction}</p>
      {!details.latest && <p>Review the latest customer reply before confirming any action.</p>}
      {details.canAccept && <button type="button" className="primary" disabled={busy} onClick={accept}>Confirm acceptance and proceed to reservation</button>}
      {details.accepted && !details.reservationStatus && <Link to={'/quotations?quotationId=' + details.quotationId}>Open reservation</Link>}
      {details.aiEnabled && <button type="button" className="secondary" disabled={busy} onClick={assist}>Analyse new reply with AI</button>}
      {evidence && <p>AI-highlighted excerpt · {evidence}</p>}
      <label>Response suggestion<textarea value={suggestion} maxLength={4000} onChange={event => setSuggestion(event.target.value)} /></label>
      {message.threadId && <button type="button" className="secondary" onClick={() => reply(suggestion, message._id)}>Edit in reply composer</button>}
      {!!details.history.length && <details><summary>Negotiation history</summary>{details.history.map(row => <article key={row._id}>
        <p>{row.text}</p><small>{date(row.createdAt)}{row.counterofferMinor != null && ' · Counteroffer ' + negotiationAmount(details.currency, row.counterofferMinor)}
          {row.proposalMinor != null && ' · Proposal ' + negotiationAmount(details.currency, row.proposalMinor)}</small>
      </article>)}</details>}
      {details.latest && (details.canStart || ['rejection', 'ambiguous'].includes(details.analysis.type)) && <form key={eventId} onSubmit={save}>
        {details.canStart && <><label>Customer counteroffer<input type="number" name="counteroffer" min="0.01" max="1000000000" step="0.01"
          defaultValue={details.started || details.analysis.counterofferMinor == null ? '' : details.analysis.counterofferMinor / 100} /></label>
        <label>Salesperson proposal<input type="number" name="proposal" min="0.01" max="1000000000" step="0.01" /></label></>}
        <label>{details.canStart ? 'Negotiation notes' : 'Reply notes'}<textarea name="notes" maxLength={2000} /></label>
        <label>Follow-up action<input name="followUp" maxLength={500} /></label>
        <label>Follow-up due ({details.timezone})<input name="dueLocal" type="datetime-local" /></label>
        <label className="appointment-email-approval"><input type="checkbox" name="approveTask" /> Approve creating the follow-up task</label>
        <button className="primary" disabled={busy}>{details.canStart ? (details.started ? 'Record negotiation action' : 'Start negotiation') : 'Record reply follow-up'}</button>
      </form>}
    </>}
    {failure && <p role="alert" className="error">{failure}</p>}
  </div>
}

function Conversation({ selected, revision, gmailLive, download, reply, canReply, refresh }) {
  const [page, setPage] = useState(1)
  const { response, loading, error } = useRecords('/inbox/conversation?' + new URLSearchParams({ conversation: selected._id, page }), revision)
  const visible = useRef(null)
  if (response) visible.current = response
  const conversation = response || visible.current
  return <section className="card conversation-detail workspace-thread" aria-label="Conversation messages" tabIndex={0}>
    <div className="heading"><div><h2>{selected.subject || selected.leadId?.name || labelChannel(selected.channel)}</h2>
      <p>{selected.leadId?.name} {selected.leadId?.email || selected.leadId?.phone} · {selected.leadId?.status}</p></div>
      {selected.leadId && canReply && <button className="secondary" onClick={() => reply(selected)}>Reply</button>}
    </div>
    {loading && <p role="status" className="loading-state">Loading conversation…</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {conversation?.data.map(message => <article key={message._id} className="inbox-message" data-direction={message.direction}>
      <strong>{message.sender || message.senderAddress || message.direction}</strong>
      <small>{message.recipients?.length ? 'To ' + message.recipients.join(', ') + ' · ' : ''}{message.cc?.length ? 'Cc ' + message.cc.join(', ') + ' · ' : ''}{date(message.occurredAt || message.createdAt)} · {message.direction}</small>
      {message.channel === 'Email' && message.direction === 'Inbound' ? <EmailBody body={message.body} /> : <p>{message.body}</p>}
      {(message.quotationReplyId || message.enquiryId || message.opportunityId || (message.direction === 'Outbound' && message.quotationId)) && <div className="record-actions">
        {(message.quotationReplyId || (message.direction === 'Outbound' && message.quotationId)) &&
          <Link to={'/quotations?quotationId=' + (message.quotationReplyId || message.quotationId)}>Linked quotation</Link>}
        {message.enquiryId && <Link to={'/leads/' + message.leadId + '#enquiry-' + message.enquiryId}>Linked enquiry</Link>}
        {message.opportunityId && <Link to="/pipeline">Linked opportunity</Link>}
      </div>}
      {message.supportTicketId && <Link to={'/support?highlight=' + message.supportTicketId}>Linked support ticket</Link>}
      {message.quotationReplyId &&
        <NegotiationPanel message={message} reply={(text, replyMessageId) => reply(selected, text, replyMessageId)} />}
      {message.channel === 'Email' && message.direction === 'Outbound' && message.providerMailbox && message.deliveryStatus &&
        <GmailDeliveryActions message={message} refresh={refresh} />}
      {message.attachments?.length > 0 && <div className="record-actions">
        {message.attachments.map((file, index) => file.key == null ? <span key={index}>{file.name}</span>
          : <button key={file.key} type="button" className="secondary attachment-action" disabled={!gmailLive || file.size > 5 * 1024 * 1024}
            onClick={() => download(message, file)}>Download {file.name}</button>)}
      </div>}
    </article>)}
    {conversation && conversation.total > conversation.pageSize && <Pager response={conversation} move={setPage} noun="messages" />}
  </section>
}

export default function Inbox({ canSimulate }) {
  const [tab, setTab] = useState('inbox')
  const [filter, setFilter] = useState('')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState(null)
  const [replyTarget, setReplyTarget] = useState(null)
  const [draft, setDraft] = useState('')
  const [mode, setMode] = useState(null)
  const [leadId, setLeadId] = useState('')
  const [channel, setChannel] = useState('WhatsApp')
  const [subjectDraft, setSubjectDraft] = useState('')
  const [eventId, setEventId] = useState('')
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [gmailPage, setGmailPage] = useState(null)
  const [historyStatus, setHistoryStatus] = useState({ state: 'On demand' })
  const [syncNote, setSyncNote] = useState('')
  const [failure, setFailure] = useState('')
  const listUrl = tab === 'review' ? '/inbox/gmail/review?page=' + page
    : '/inbox/conversations?' + new URLSearchParams({ page, tab, search, ...(filter ? { channel: filter } : {}) })
  const { response: loaded, loading, error } = useRecords(listUrl, revision)
  const retainedList = useRef(null)
  if (loaded && !loading) retainedList.current = { url: listUrl, response: loaded }
  const response = retainedList.current?.url === listUrl ? retainedList.current.response : null
  const invalidate = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(invalidate)
  const providers = useRecords('/inbox/providers', revision)
  const channels = providers.response?.data.channels || []
  const liveReply = !mode?.startsWith('simulate') && channels.some(provider => provider.channel === channel && provider.live && channel !== 'Call')
  const gmailLive = channels.some(provider => provider.channel === 'Email' && provider.live)
  const simulate = mode === 'simulate'

  async function syncGmail(continueHistory = false) {
    if (continueHistory) setHistoryStatus({ state: 'Importing' })
    else { setSaving(true); setFailure(''); setSyncNote('') }
    try {
      const endpoint = continueHistory ? '/inbox/gmail/history-import' : '/inbox/gmail/sync'
      const { data } = await api.post(endpoint, { pageToken: continueHistory ? gmailPage || undefined : undefined }, { timeout: 150000 })
      if (continueHistory) {
        setGmailPage(data.data.nextPageToken)
        setHistoryStatus({ state: data.data.nextPageToken ? 'Batch complete' : 'Complete', imported: data.data.imported })
      }
      if (!continueHistory) setSyncNote(`Imported ${data.data.imported}, skipped ${data.data.skipped}, duplicates ${data.data.duplicates}, threads for review ${data.data.review}.`)
      setPage(1)
      setRevision(value => value + 1)
    } catch (error) {
      if (continueHistory) {
        if (error.response?.status === 400) setGmailPage(null)
        setHistoryStatus({ state: 'Paused', error: errorMessage(error) })
      } else { setFailure(errorMessage(error)) }
    } finally { if (!continueHistory) setSaving(false) }
  }

  function open(next, target = null, suggestedText = '', replyMessageId) {
    setReplyTarget(target && { ...target, replyMessageId })
    setDraft(suggestedText)
    setSubjectDraft('')
    if (target) setChannel(target.channel)
    else if (next === 'compose') setChannel('Email')
    if (!target && next === 'reply' && channel === 'Call' && channels.some(provider => provider.channel === 'Call' && provider.live)) setChannel('Email')
    setMode(next)
    setLeadId(target?.leadId?._id || '')
    setFailure('')
    setEventId('')
  }

  function choose(conversation) {
    setSelected(conversation)
    if (!conversation.unread) return
    api.patch('/inbox/conversation/read', { conversation: conversation._id })
      .then(() => setRevision(value => value + 1))
      .catch(error => setFailure(errorMessage(error)))
  }

  async function review(item, action) {
    setSaving(true)
    setFailure('')
    try {
      await api.patch('/inbox/gmail/review/' + item._id, { action }, { timeout: 30000 })
      setRevision(value => value + 1)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setSaving(false) }
  }

  async function downloadAttachment(message, attachment) {
    setFailure('')
    try {
      const { data } = await api.get(`/inbox/messages/${message._id}/attachments/${encodeURIComponent(attachment.key)}`, {
        responseType: 'blob', timeout: 30000
      })
      const url = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = url
      link.download = safeAttachmentName(attachment.name)
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) {
      const payload = error.response?.data
      if (!(payload instanceof Blob)) return setFailure(errorMessage(error))
      try { setFailure(JSON.parse(await payload.text()).error) }
      catch { setFailure(errorMessage(error)) }
    }
  }

  async function chooseTemplate(kind) {
    if (!kind || !leadId) return
    setSaving(true)
    setFailure('')
    try {
      const { data } = await api.get('/inbox/email-template', { params: { kind, leadId, threadId: replyTarget?.threadId } })
      setDraft(data.data.body)
      setEventId('')
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setSaving(false) }
  }

  async function approvedEmailKey(values, file) {
    const fingerprint = async data => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
      .map(byte => byte.toString(16).padStart(2, '0')).join('')
    const attachment = file?.name ? [file.name, await fingerprint(await file.arrayBuffer())] : null
    const digest = await fingerprint(new TextEncoder().encode(JSON.stringify([values, attachment])))
    const storageKey = 'nexus-gmail-intent:' + digest
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey))
      if (saved?.key && saved.expires > Date.now()) return { key: saved.key, storageKey }
      const key = crypto.randomUUID()
      localStorage.setItem(storageKey, JSON.stringify({ key, expires: Date.now() + 7 * 86400000 }))
      return { key, storageKey }
    } catch { return { key: eventId || crypto.randomUUID(), storageKey: null } }
  }

  async function submit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setFailure('')
    setSaving(true)
    try {
      const fields = {
        channel, body: form.get('body'),
        ...(simulate ? { customer: form.get('customer'), address: form.get('address') } : {
          leadId, ...(replyTarget?.threadId ? { threadId: replyTarget.threadId } : {}),
          ...(replyTarget?.replyMessageId ? { replyMessageId: replyTarget.replyMessageId } : {}),
          ...(mode === 'compose' ? { subject: form.get('subject') } : {})
        })
      }
      const file = form.get('attachment')
      const intent = !simulate && channel === 'Email' && liveReply
        ? await approvedEmailKey(fields, file) : { key: eventId || crypto.randomUUID() }
      fields.eventId = intent.key
      setEventId(intent.key)
      let payload = fields
      if (file?.name) {
        payload = new FormData()
        for (const [name, value] of Object.entries(fields)) payload.append(name, value)
        payload.append('attachment', file)
      }
      const result = await api.post('/inbox/' + (simulate ? 'simulate' : 'reply'), payload, { timeout: liveReply ? 240000 : 10000 })
      if (!simulate && channel === 'Email' && liveReply) {
        if (intent.storageKey && result.data.data.deliveryStatus === 'Accepted') {
          try { localStorage.removeItem(intent.storageKey) } catch { /* Browser storage is optional. */ }
        }
        setTab('sent')
        setSelected(null)
        setSearch('')
        setFilter('')
        setSyncNote(result.data.data.deliveryStatus === 'Accepted' ? 'Email sent.'
          : 'Open the outgoing email in Sent to check delivery or retry.')
      }
      setPage(1)
      setRevision(previous => previous + 1)
      setMode(null)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setSaving(false) }
  }

  return <>
    <div className="heading">
      <div><h1>Unified inbox</h1><p>WhatsApp, email and call activity.</p></div>
      <div className="record-actions">
        {gmailLive && canSimulate && <button className="secondary" disabled={saving} onClick={() => syncGmail()}>Sync Gmail</button>}
        {gmailLive && canSimulate && <button className="secondary" disabled={historyStatus.state === 'Importing' || saving} onClick={() => syncGmail(true)}>
          {gmailPage ? 'Continue older emails' : 'Import older emails'}</button>}
        {canSimulate && providers.response?.data.simulationEnabled && <button className="secondary" disabled={saving} onClick={() => open('simulate')}>Simulate enquiry</button>}
        {gmailLive && <button className="primary" disabled={saving} onClick={() => open('compose')}>Compose</button>}
        <button className="secondary" disabled={saving} onClick={() => open('reply')}>{channels.some(provider => provider.live && provider.channel !== 'Call') ? 'Reply to lead' : 'Log mock reply'}</button>
      </div>
    </div>
    {!mode && failure && <p className="error" role="alert">{failure}</p>}
    {syncNote && <p role="status">{syncNote}</p>}
    <GmailSyncStatus automatic={providers.response?.data.automaticGmail} />
    {gmailLive && canSimulate && <div aria-label="Historical Gmail imports" role="status">
      <p className="muted">Historical Gmail imports · {historyStatus.state}{historyStatus.imported != null && ` · ${historyStatus.imported} imported in this batch`}</p>
      {historyStatus.error && <p className="error">{historyStatus.error}</p>}
    </div>}
    {channels.length > 0 && <div className="record-actions">{channels.map(provider => <span className="pill" key={provider.channel}>
      {provider.channel} · {provider.live ? provider.mode : provider.mode === 'mock' ? 'Mock' : 'Unavailable'}
    </span>)}</div>}
    {mode && <form className="card compose-card" onSubmit={submit} onChange={() => setEventId('')}>
      <h2>{simulate ? 'Simulate incoming enquiry' : mode === 'compose' ? 'Compose email' : liveReply ? 'Send live reply' : 'Log mock reply'}</h2>
      {mode !== 'compose' && !replyTarget && <label>Channel<select aria-label="Channel" value={channel} onChange={event => setChannel(event.target.value)}>
        <option>WhatsApp</option><option>Email</option>{(simulate || !channels.some(provider => provider.channel === 'Call' && provider.live)) && <option>Call</option>}
      </select></label>}
      {simulate ? <div className="form-grid">
        <label>Customer name<input name="customer" maxLength={120} required /></label>
        <label>{channel === 'Email' ? 'Email address' : 'International phone number'}
          <input name="address" type={channel === 'Email' ? 'email' : 'tel'} maxLength={254} required />
        </label>
      </div> : replyTarget ? <p>Reply to {replyTarget.leadId?.name}</p> : <RecordPicker kind="leads" label="Customer lead" id={leadId} onChange={setLeadId} />}
      {mode === 'compose' && <label>Subject<input name="subject" required maxLength={100} value={subjectDraft} onChange={event => setSubjectDraft(event.target.value)} /></label>}
      {!simulate && channel === 'Email' && !replyTarget?.replyMessageId && <label>Email template<select defaultValue="" disabled={!leadId || saving} onChange={event => { void chooseTemplate(event.target.value); event.target.value = '' }}>
        <option value="">Choose a template</option><option value="viewing">Appointment invitation</option><option value="quote">Quotation follow-up</option>
      </select></label>}
      <label>{channel === 'Call' ? 'Call notes' : 'Message'}<textarea name="body" required maxLength={mode === 'compose' ? 6000 : 4000} value={draft} onChange={event => setDraft(event.target.value)} /></label>
      {liveReply && channel === 'Email' && <label>Attachment (up to 5 MiB)<input type="file" name="attachment" /></label>}
      {failure && <p className="error" role="alert">{failure}</p>}
      <button className="primary" disabled={saving || (!simulate && !leadId)}>{simulate ? 'Run simulation' : mode === 'compose' ? 'Send email' : liveReply ? 'Send reply' : 'Save mock reply'}</button>{' '}
      <button type="button" className="secondary" disabled={saving} onClick={() => open(null)}>Cancel</button>
    </form>}
    <div className="record-actions inbox-folders workspace-inbox-folders" aria-label="Inbox folders">
      {tabs.filter(([value]) => value !== 'review' || (gmailLive && canSimulate)).map(([value, label]) =>
        <button key={value} className={tab === value ? 'primary' : 'secondary'} aria-pressed={tab === value} onClick={() => {
          setTab(value); setPage(1); setSelected(null)
        }}>{label}</button>)}
    </div>
    {tab !== 'review' && <form className="record-actions inbox-filters workspace-inbox-search" onSubmit={event => {
      event.preventDefault()
      setSearch(new FormData(event.currentTarget).get('search').trim())
      setPage(1); setSelected(null)
    }}>
      <input name="search" aria-label="Search customer, sender or subject" placeholder="Search customer, sender or subject" maxLength={100} />
      <select aria-label="Filter channel" value={filter} onChange={event => { setFilter(event.target.value); setPage(1); setSelected(null) }}>
        <option value="">All channels</option><option value="Email">Gmail</option><option>WhatsApp</option><option value="Call">Calls</option>
      </select>
      <button className="secondary">Search</button>
    </form>}
    {loading && <p role="status" className="loading-state">Loading inbox…</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {response && (tab === 'review' ? <section className="card">
      {!response.data.length && <p className="muted">No Gmail enquiries need review.</p>}
      {response.data.map(item => <article className="inbox-message" key={item._id}>
        <strong>{item.subject || 'No subject'}</strong><small>{item.address} · {date(item.occurredAt)}</small>
        <p>{item.preview}</p>
        {item.issues?.length ? <ul>{item.issues.map(issue => <li key={issue.providerId}>
          {issue.subject || 'No subject'} · {issue.reason}
        </li>)}</ul> : item.reason && <p>{item.reason}</p>}
        <div className="record-actions"><button className="primary" disabled={saving} onClick={() => review(item, 'approve')}>{item.reason ? 'Recheck routing' : 'Import thread'}</button>
          <button className="secondary" disabled={saving} onClick={() => review(item, 'ignore')}>Ignore</button></div>
      </article>)}
      <Pager response={response} move={setPage} noun="items" />
    </section> : <div className="conversation-layout">
      <section className="card conversation-list" aria-label="Conversation list" tabIndex={0}>
        {!response.data.length && <EmptyPanel icon={Tray}>No conversations found.</EmptyPanel>}
        {response.data.map(item => <button className="conversation-entry" aria-pressed={selected?._id === item._id} key={item._id} onClick={() => choose(item)}>
          <span><strong>{item.subject || item.leadId?.name || labelChannel(item.channel)}</strong>{item.unread > 0 && <b className="pill">{item.unread} unread</b>}
            {tab === 'sent' && item.outgoing?.status && <b className="pill">{gmailDeliveryLabel(item.outgoing.status)}</b>}</span>
          <small>{item.leadId?.name} · {labelChannel(item.channel)} · {date(item.latest)}</small>
          <span className="conversation-preview">{item.preview}</span>
        </button>)}
        <Pager response={response} move={value => { setPage(value); setSelected(null) }} noun="conversations" />
      </section>
      {selected ? <Conversation key={selected._id} refresh={invalidate} selected={selected} revision={revision} gmailLive={gmailLive}
        download={downloadAttachment} reply={(target, text, replyMessageId) => open('reply', target, text, replyMessageId)}
        canReply={selected.channel === 'Email' ? gmailLive || channels.some(provider => provider.channel === 'Email' && provider.mode === 'mock') :
          selected.channel === 'WhatsApp' || channels.some(provider => provider.channel === 'Call' && provider.mode === 'mock')} />
        : <section className="card muted">Select a conversation to see its messages.</section>}
    </div>)}
  </>
}
