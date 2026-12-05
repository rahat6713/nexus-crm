import React, { useEffect, useState } from 'react'
import { api, errorMessage } from './api'

export const gmailDeliveryLabel = status => ({
  Unknown: 'Delivery unverified', Sending: 'Pending', Pending: 'Pending', Accepted: 'Sent', Delivered: 'Sent',
  Sent: 'Sent', Received: 'Received', Failed: 'Failed', Superseded: 'Superseded', Simulated: 'Simulated'
})[status] || status

export function GmailDeliveryActions({ message, refresh, allowRetry = true }) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [result, setResult] = useState('')
  const status = message.deliveryStatus
  const canRecover = message.gmailRecoveryAllowed !== false
  const unknown = status === 'Unknown'
  const [, setClock] = useState(0)
  const attemptAt = Date.parse(message.gmailSendAttemptAt || message.gmailStartedAt || message.createdAt)
  const missing = message.gmailVerification === 'Missing' || Date.parse(message.gmailMissingAt) >= attemptAt
  const retryAt = unknown && missing ? attemptAt + 300000 : null
  const waiting = retryAt !== null && Date.now() < retryAt
  const retry = status === 'Failed' || (retryAt !== null && !waiting && Number.isFinite(retryAt))
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => setClock(value => value + 1), Math.min(300000, retryAt - Date.now()))
    return () => clearTimeout(timer)
  }, [retryAt, waiting])
  async function recover(action, file) {
    if (action === 'retry' && !window.confirm(unknown || message.supportTicketId
      ? 'Check Gmail Sent and approve a retry if the original email is missing?'
      : 'Approve retrying this email?')) return
    setBusy(true)
    setFailure('')
    setResult(action === 'check' ? 'Checking Gmail Sent…' : 'Verifying and processing the retry…')
    try {
      const payload = new FormData()
      payload.append('action', action)
      if (file?.name) payload.append('attachment', file)
      const { data } = await api.patch('/inbox/messages/' + message._id + '/gmail-delivery', payload, { timeout: 240000 })
      const row = data.data
      setResult(row.deliveryStatus === 'Accepted' ? 'Gmail confirmed the email.'
        : row.gmailFailure || 'Delivery is still unverified.')
      refresh()
    } catch (error) { setResult(''); setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <div className="delivery-panel">
    <p><span className="pill status-chip" data-status={status}>{gmailDeliveryLabel(status)}</span>
      {message.gmailFailure && <> · {message.gmailFailure}</>}</p>
    {unknown && canRecover && <button type="button" className="secondary" disabled={busy} onClick={() => recover('check')}>Check Gmail Sent</button>}
    {waiting && canRecover && allowRetry && <p role="status">Retry becomes available five minutes after the last send attempt.</p>}
    {retry && canRecover && allowRetry && <form onSubmit={event => {
      event.preventDefault()
      recover('retry', new FormData(event.currentTarget).get('attachment'))
    }}>
      {(message.retryRequiresAttachment ?? (!message.quotationId && !!message.attachments?.length)) && <label>Original attachment<input type="file" name="attachment" required /></label>}
      <button className="secondary" disabled={busy}>Approve retry</button>
    </form>}
    {result && <p role="status">{result}</p>}
    {failure && <p role="alert" className="error">{failure}</p>}
  </div>
}

