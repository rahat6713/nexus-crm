import { Link, useSearchParams } from 'react-router-dom'
import React, { useCallback, useRef, useState } from 'react'
import { api, errorMessage } from './api'
import { DocumentationPanel } from './Documentation.jsx'
import { GmailDeliveryActions } from './GmailDeliveryActions.jsx'
import { useRecords } from './pages'
import { useGmailUpdates } from './useGmailUpdates'

const minor = value => Math.round(Number(value) * 100)

export function ReservationSettings({ close }) {
  const { response, error } = useRecords('/quotations/reservation-settings')
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  async function save(event) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setSaving(true)
    setFailure('')
    try {
      await api.patch('/quotations/reservation-settings', {
        checklist: data.get('checklist').split('\n').map(line => line.trim()).filter(Boolean).map(line => ({
          name: line.replace(/^\?\s*/, ''), required: !line.startsWith('?')
        })),
        instructions: data.get('instructions'), documents: data.get('documents').split('\n').map(line => line.trim()).filter(Boolean), verified: true
      })
      close()
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setSaving(false) }
  }
  return <section className="card module-panel">
    <h2>Reservation settings</h2>
    {response && <form onSubmit={save}>
      <label>Required documents, one per line<textarea name="documents" defaultValue={response.data.documents.join('\n')} /></label>
      <label>Documentation checklist, one per line. Prefix optional items with ?.
        <textarea name="checklist" defaultValue={response.data.checklist.map(item => (item.required ? '' : '? ') + item.name).join('\n')} />
      </label>
      <label>Company-verified payment and reservation instructions<textarea name="instructions" maxLength={1500} defaultValue={response.data.instructions} /></label>
      <label className="appointment-email-approval"><input type="checkbox" required /> I verified these company instructions.</label>
      <button className="primary" disabled={saving}>Save reservation settings</button>
    </form>}
    {(error || failure) && <p role="alert" className="error">{error || failure}</p>}
  </section>
}

function Documents({ row }) {
  return <fieldset>
    <legend>Required documents received</legend>
    {!row.documents.length && <p>No documents configured.</p>}
    {row.documents.map(item => <label className="appointment-email-approval" key={item.name}>
      <input type="checkbox" name="document" value={item.name} defaultChecked={item.received} /> {item.name}
    </label>)}
  </fieldset>
}

export function ReservationPanel({ quote, canApprove, gmailLive }) {
  const endpoint = '/quotations/' + quote._id + '/reservation'
  const [params] = useSearchParams()
  const paymentMessageId = params.get('paymentMessageId')
  const reservationUrl = paymentMessageId ? endpoint + '?' + new URLSearchParams({ paymentMessageId }) : endpoint
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  const { response, error } = useRecords(reservationUrl, revision)
  const retained = useRef(null)
  if (response?.data) retained.current = { url: reservationUrl, data: response.data }
  const data = retained.current?.url === reservationUrl ? retained.current.data : null
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [kind, setKind] = useState('Instructions')
  const [body, setBody] = useState(null)
  const [draftKey, setDraftKey] = useState()
  const [deliveryNotice, setDeliveryNotice] = useState('')
  async function action(action, values = {}) {
    if (action !== 'save' && !window.confirm('Confirm this reservation action?')) return
    setBusy(true)
    setFailure('')
    try {
      await api.patch(endpoint, { action, approved: true, ...values })
      refresh()
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  async function communication(send) {
    if (send && !window.confirm('Send this reviewed message to the customer in the existing Gmail thread?')) return
    setBusy(true)
    setFailure('')
    try {
      if (send) {
        const { data } = await api.post(endpoint + '/communication', { approved: true, kind: messageKind, body, draftKey }, { timeout: 240000 })
        setDeliveryNotice(data.blockedReason || (data.data.deliveryStatus === 'Accepted' ? 'Gmail accepted the message.' : 'Check Reservation email history for delivery status.'))
        setBody(null)
        setDraftKey(undefined)
        refresh()
      } else {
        const { data } = await api.get(endpoint + '/communication', { params: { kind: messageKind } })
        setKind(messageKind)
        setBody(data.data.body)
        setDraftKey(data.data.draftKey)
        setDeliveryNotice('')
      }
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  if (!data) return <div><p>{error || 'Loading reservation…'}</p>{error && paymentMessageId &&
    <Link to={'/quotations?quotationId=' + quote._id}>Open reservation without payment review</Link>}</div>
  const { reservation: row, availability, active, timezone, paymentReview: review } = data
  const money = value => new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: row.currency }).format(value / 100)
  const expiry = row.expiresAt ? new Intl.DateTimeFormat('sv-SE', {
    dateStyle: 'short', timeStyle: 'short', timeZone: timezone
  }).format(new Date(row.expiresAt)).replace(' ', 'T') : ''
  const finalPayment = ['Verified', 'Waived'].includes(row.paymentStatus)
  const paymentLocked = !canApprove && finalPayment
  const paymentStatus = review && row.paymentStatus === 'Pending' ? 'Awaiting verification' : row.paymentStatus
  const reviewMatchesVerified = Boolean(finalPayment && review && (row.paymentMessageId === review.messageId ||
    (review.reference && review.reference.toUpperCase() === row.paymentReference?.toUpperCase() &&
      review.amountMinor === row.paymentAmountMinor)))
  const displayReview = review && !reviewMatchesVerified
  const messageKinds = [
    ...(data.hasInstructions && gmailLive ? ['Instructions', ...(data.canRequestPayment ? ['Payment'] : [])] : []),
    ...(gmailLive ? ['Documents'] : []),
    ...(data.canConfirmPayment ? ['Payment confirmation'] : [])
  ]
  const messageKind = messageKinds.includes(kind) ? kind : messageKinds[0]
  const hasDraft = messageKind === kind && body != null
  return <section className="card reservation-workspace">
    <h3>Reservation</h3>
    <p>{data.saleClosed ? 'Completed sale' : row.status === 'Approved' && !active ? 'Hold no longer active' : row.status} · Property {availability}</p>
    <p className="reservation-financial">Agreed amount {money(row.agreedAmountMinor)}{row.bookingMinor != null && ' · Booking amount ' + money(row.bookingMinor)}
      {' · Payment ' + row.paymentStatus}{expiry && ' · Expires ' + expiry.replace('T', ' ') + ' (' + timezone + ')'}</p>
    {data.saleClosed && <details><summary>Booking payment and reservation documents</summary>
      <p>{row.paymentStatus}{row.paymentAmountMinor != null && ' · ' + money(row.paymentAmountMinor)}
        {row.paymentReference && ' · ' + row.paymentReference}</p>
      {!!row.documents?.length && <ul>{row.documents.map(document => <li key={document.name}>
        {document.name} · {document.received ? 'Received' : 'Outstanding'}
      </li>)}</ul>}
    </details>}
    {review && <section aria-label="Booking payment review">
      <h4>Reported booking payment</h4>
      {review.amountMinor != null && <p>Customer-reported amount · {money(review.amountMinor)}</p>}
      {review.reference && <p>Customer reference · {review.reference}</p>}
      {review.amountMinor != null && row.bookingMinor != null && review.amountMinor !== row.bookingMinor &&
        <p className="error">The reported amount differs from the reservation booking amount.</p>}
      <p>{reviewMatchesVerified ? 'This payment report has already been reviewed.'
        : 'Check the reported amount and reference against company payment records before verifying.'}</p>
      <Link to={'/quotations?quotationId=' + quote._id}>Close payment review</Link>
    </section>}
    <details><summary>Customer acceptance evidence</summary>
      <p>{data.evidence.sender} · {new Date(data.evidence.receivedAt).toLocaleString('en-AE', { timeZone: timezone })}</p>
      <blockquote>{data.evidence.emailExcerpt}</blockquote>
    </details>
    {row.status === 'Draft' && <form key={row.updatedAt} onSubmit={event => {
      event.preventDefault()
      const data = new FormData(event.currentTarget)
      action('save', { bookingMinor: minor(data.get('booking')), expiresLocal: data.get('expiry'),
        documentsReceived: data.getAll('document'), notes: data.get('notes') })
    }}>
      <label>Booking amount<input name="booking" type="number" min="0" max={row.agreedAmountMinor / 100} step="0.01" required defaultValue={row.bookingMinor == null ? '' : row.bookingMinor / 100} /></label>
      <label>Reservation expiry ({timezone})<input name="expiry" type="datetime-local" required defaultValue={expiry} /></label>
      <Documents row={row} />
      <label>Reservation notes<textarea name="notes" maxLength={2000} defaultValue={row.notes} /></label>
      <button className="secondary" disabled={busy}>Save reservation draft</button>
    </form>}
    <div className="record-actions">
      {row.status === 'Draft' && row.bookingMinor != null && <button className="secondary" disabled={busy} onClick={() => action('submit')}>Submit reservation for approval</button>}
      {row.status === 'Pending approval' && canApprove && <button className="primary" disabled={busy || availability !== 'Available'} onClick={() => action('approve')}>Approve and hold property</button>}
      {row.status === 'Pending approval' && canApprove && <button className="secondary" disabled={busy} onClick={() => action('return')}>Return reservation to draft</button>}
      {!data.saleClosed && row.status !== 'Cancelled' && (row.status !== 'Approved' || canApprove) && <button className="secondary" disabled={busy} onClick={() => action('cancel')}>Cancel reservation workflow</button>}
    </div>
    {active && <form key={row.updatedAt + (review?.messageId || '')} onSubmit={event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      action('payment', { paymentStatus: form.get('payment') || row.paymentStatus,
        paymentReference: form.get('reference') ?? row.paymentReference,
        paymentAmountMinor: form.get('amount') ? minor(form.get('amount')) : row.paymentAmountMinor,
        paymentMessageId: review?.messageId, verifiedAgainstRecords: form.has('verifiedAgainstRecords'),
        documentsReceived: form.getAll('document') })
    }}>
      <label>Payment status<select name="payment" defaultValue={paymentStatus} disabled={paymentLocked}>
        {(canApprove || paymentLocked ? ['Pending', 'Awaiting verification', 'Verified', 'Waived'] : ['Pending', 'Awaiting verification']).map(status =>
          <option key={status}>{status}</option>)}
      </select></label>
      <label>Payment amount<input name="amount" type="number" min="0.01" step="0.01"
        defaultValue={(displayReview ? review.amountMinor : row.paymentAmountMinor) != null
          ? (displayReview ? review.amountMinor : row.paymentAmountMinor) / 100 : ''} disabled={paymentLocked} /></label>
      <label>Payment reference<input name="reference" maxLength={150}
        defaultValue={displayReview ? (review.reference || row.paymentReference) : row.paymentReference} disabled={paymentLocked} /></label>
      {canApprove && <label className="appointment-email-approval"><input type="checkbox" name="verifiedAgainstRecords" />
        I checked the payment against company records
      </label>}
      <Documents row={row} />
      <button className="secondary" disabled={busy}>{paymentLocked ? 'Record documents' : 'Record payment and documents'}</button>
    </form>}
    <DocumentationPanel quote={quote} canStart={data.canStartDocumentation} canApprove={canApprove} onStarted={refresh} />
    {active && messageKinds.length > 0 && <form className="card compose-card" onSubmit={event => { event.preventDefault(); communication(hasDraft) }}>
      <label>Reservation message<select value={messageKind} onChange={event => { setKind(event.target.value); setBody(null) }}>
        {messageKinds.map(value => <option key={value} value={value}>{value}</option>)}
      </select></label>
      {hasDraft && <label>Review and edit before sending<textarea required maxLength={6000} value={body} onChange={event => setBody(event.target.value)} /></label>}
      {hasDraft && !gmailLive ? <p>Gmail sending is unavailable. You can review the draft here.</p>
        : <button className="secondary" disabled={busy}>{hasDraft ? 'Approve and send reservation message' : 'Prepare reservation message'}</button>}
    </form>}
    {active && gmailLive && !data.hasInstructions && <p>Configure verified company instructions before preparing reservation instructions or payment requests.</p>}
    {!!data.messages.length && <h4>Reservation email history</h4>}
    {deliveryNotice && <p role="status">{deliveryNotice}</p>}
    {!!data.messages.length && data.messages.map(message => <article key={message._id}>
      <p><strong>{message.eventId?.startsWith('sale-confirmation:') ? 'Sale confirmation' : ({ Documents: 'Document request', Documentation: 'Document request', Payment: 'Payment request' })[
        message.eventId?.split(':')[2]] || message.eventId?.split(':')[2] || 'Reservation email'}</strong> · {message.subject}</p>
      {['Accepted', 'Delivered'].includes(message.deliveryStatus) && message.occurredAt &&
        <p>Sent {new Date(message.occurredAt).toLocaleString('en-AE', { timeZone: timezone })} ({timezone})</p>}
      {data.documentRequestBlock?.messageId === message._id && <p>{data.documentRequestBlock.reason}</p>}<GmailDeliveryActions message={message} refresh={refresh}
        allowRetry={data.canRequestPayment || !message.eventId?.endsWith(':Payment')} />
    </article>)}
    {!!row.history.length && <details><summary>Reservation history</summary>{row.history.map(item => <p key={item._id}>
      {item.status} · {item.paymentStatus} · {new Date(item.at).toLocaleString('en-AE', { timeZone: timezone })}
    </p>)}</details>}
    {(error || failure) && <p role="alert" className="error">{error || failure}</p>}
  </section>
}
