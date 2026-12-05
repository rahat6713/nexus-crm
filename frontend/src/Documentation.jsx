import { ClipboardCheck, Wallet } from 'lucide-react'
import { Status } from './Presentation.jsx'
import { MetricStrip } from './WorkspaceVisuals.jsx'
import { safeAttachmentName } from '../../shared/attachmentName.mjs'
import React, { useCallback, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, errorMessage } from './api'
import { useRecords } from './pages'
import { useGmailUpdates } from './useGmailUpdates'

function AttachmentMapping({ file, checklist, busy, onLink, onUnlink, current }) {
  const [target, setTarget] = useState('')
  const suggestion = checklist.find(item => item._id === file.suggestedItemId)
  return <div>
    <label>Checklist item for {file.name}<select value={target} onChange={event => setTarget(event.target.value)}>
      <option value="">Choose a checklist item</option>
      {checklist.filter(item => item._id !== current).map(item => <option key={item._id} value={item._id}>{item.name}</option>)}
    </select></label>
    {suggestion && suggestion._id !== current && <span>Suggested match · {suggestion.name} </span>}
    <button type="button" className="secondary" disabled={busy || !target} onClick={() => onLink(target)}>
      {current ? 'Reassign attachment' : 'Link to checklist item'}
    </button>
    {onUnlink && <button type="button" className="secondary" disabled={busy} onClick={onUnlink}>Unlink attachment</button>}
  </div>
}

export function DocumentationPanel({ quote, canStart, canApprove, onStarted }) {
  const path = '/quotations/' + quote._id + '/reservation/documentation'
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  const { response, error } = useRecords(path, revision)
  const retained = useRef(null)
  if (response?.data) retained.current = response.data
  const data = retained.current
  const [failure, setFailure] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [itemId, setItemId] = useState('')
  async function change(method, suffix, payload, confirmText) {
    if (confirmText && !window.confirm(confirmText)) return
    setFailure('')
    setBusy(true)
    try {
      const { data } = await api[method](path + suffix, payload)
      if (suffix === '/sync-checklist') {
        const count = data.data.added
        setNotice(count === 0 ? 'Checklist is up to date.' : count + ' configured checklist ' + (count === 1 ? 'item added.' : 'items added.'))
      }
      refresh()
      onStarted()
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  async function download(file) {
    try {
      const url = file._id ? path + '/files/' + file._id
        : '/inbox/messages/' + file.messageId + '/attachments/' + encodeURIComponent(file.part)
      const { data } = await api.get(url, { responseType: 'blob', timeout: 30000 })
      const objectUrl = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = safeAttachmentName(file.name)
      link.click()
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000)
    } catch (error) { setFailure(errorMessage(error)) }
  }
  const syncControl = data?.active && canApprove && <>
    <button type="button" className="secondary" disabled={busy || !data.missingConfigured.length}
      onClick={() => change('post', '/sync-checklist', { approved: true }, 'Add the missing configured documents to this reservation?')}>
      Sync documentation checklist
    </button>
    {!!data.missingConfigured.length && <p>{data.missingConfigured.length} configured checklist {data.missingConfigured.length === 1 ? 'item is' : 'items are'} missing.</p>}
    {notice && <p role="status">{notice}</p>}
  </>
  if (!data?.started) return <>
    {canStart && <button type="button" className="primary" disabled={busy} onClick={() =>
      change('post', '', { approved: true }, 'Move the linked opportunity to Documentation?')}>Proceed to documentation</button>}
    {syncControl}
    {(failure || error) && <p className="error" role="alert">{failure || error}</p>}
  </>
  const docs = data.documentation
  const checklist = docs.checklist || []
  const outstanding = data.outstandingMandatory.length
  const mandatoryChecklist = checklist.filter(item => item.required)
  const verifiedChecklist = mandatoryChecklist.filter(item => item.status === 'Verified').length
  const selected = itemId || checklist[0]?._id
  const money = amount => new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: data.currency }).format(amount / 100)
  const balanceVerified = Boolean(docs.balanceVerifiedAt && docs.balancePaidMinor === data.remainingMinor)
  return <section className="module-panel documentation-panel" aria-label="Documentation">
    <h3>Documentation</h3>
    {syncControl}
    <MetricStrip label="Documentation summary" items={[
      ['Mandatory checklist items verified', `${verifiedChecklist} of ${mandatoryChecklist.length}`, ClipboardCheck],
      ['Remaining sale balance', money(balanceVerified ? 0 : data.remainingMinor), Wallet]
    ]} />
    {mandatoryChecklist.length > 0 && <progress className="documentation-progress" aria-label="Verified mandatory checklist items"
      value={verifiedChecklist} max={mandatoryChecklist.length} />}
    <p className="documentation-approval">{outstanding} mandatory documents outstanding · {docs.finalApprovedAt && data.ready ? 'Final approval recorded' : 'Final approval pending'}</p>
    {balanceVerified && <p>Balance verified · {docs.balanceReference}</p>}
    {!checklist.length && <p>No documents are configured for this reservation.</p>}
    {checklist.map(item => <article className="inbox-message" key={item._id}>
      <div className="workspace-detail-head document-item-head"><div><strong>{item.name}</strong><p>{item.required ? 'Mandatory' : 'Optional'}</p></div><Status>{item.status}</Status></div>
      {item.notes && <p>{item.notes}</p>}
      {data.files.filter(file => file.itemId === item._id).map(file => <div key={file._id}>
        <button type="button" className="secondary attachment-action" onClick={() => download(file)}>Download {file.name}</button>
        {data.active && file.messageId && <AttachmentMapping file={file} checklist={checklist} busy={busy} current={item._id}
          onLink={target => change('patch', '/files/' + file._id + '/mapping', { approved: true, itemId: target }, 'Reassign this attachment for manual review?')}
          onUnlink={() => change('patch', '/files/' + file._id + '/mapping', { approved: true, itemId: null }, 'Unlink this attachment and keep the original file?')} />}
      </div>)}
      {data.active && canApprove && <form key={item.status + (item.reviewedAt || '')} onSubmit={event => {
        event.preventDefault()
        const values = new FormData(event.currentTarget)
        change('patch', '', { action: 'verify', approved: true, itemId: item._id, status: values.get('status'), notes: values.get('notes') })
      }}>
        <label>Verification status for {item.name}<select name="status" defaultValue={item.status}>
          {['Pending', 'Submitted', 'Verified', 'Rejected'].map(status => <option key={status}>{status}</option>)}
        </select></label>
        <label>Review notes<input name="notes" maxLength={1000} defaultValue={item.notes} /></label>
        <button className="secondary" disabled={busy}>Save document review</button>
      </form>}
    </article>)}
    {data.active && selected && <>
      <label>Checklist item<select value={selected} onChange={event => setItemId(event.target.value)}>
        {checklist.map(item => <option key={item._id} value={item._id}>{item.name}</option>)}
      </select></label>
      <form onSubmit={event => {
        event.preventDefault()
        const payload = new FormData(event.currentTarget)
        payload.set('itemId', selected)
        change('post', '/upload', payload)
      }}>
        <label>Upload document<input name="file" type="file" accept="application/pdf,image/png,image/jpeg" required /></label>
        <button className="secondary" disabled={busy}>Upload for review</button>
      </form>
      {!!data.submissions.length && <div>
        <h4>Documents received by email</h4>
        {data.submissions.flatMap(email => email.attachments.filter(file =>
          !data.files.some(row => row.itemId && row.messageId === email.messageId && row.part === file.key)).map(file =>
          <article className="inbox-message" key={file.attachmentId}>
            <strong>{file.name}</strong>
            <button type="button" className="secondary" onClick={() => download({ ...file, part: file.key, messageId: email.messageId })}>Download</button>
            <AttachmentMapping file={file} checklist={checklist} busy={busy}
              onLink={target => change('post', '/attachment', { itemId: target, attachmentId: file.attachmentId }, 'Link this attachment to the selected checklist item?')} />
          </article>))}
      </div>}
    </>}
    {data.active && canApprove && data.remainingMinor > 0 && !balanceVerified && <form onSubmit={event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      change('patch', '', { action: 'balance', approved: true, checkedCompanyRecords: values.has('verified'),
        amountMinor: Math.round(Number(values.get('balance')) * 100), reference: values.get('reference') })
    }}>
      <label>Verified balance amount<input type="number" name="balance" step="0.01" required defaultValue={data.remainingMinor / 100} /></label>
      <label>Balance payment reference<input name="reference" required maxLength={150} /></label>
      <label className="appointment-email-approval"><input type="checkbox" name="verified" required /> I checked company payment records</label>
      <button className="secondary" disabled={busy}>Record verified balance</button>
    </form>}
    {data.active && canApprove && !docs.finalApprovedAt &&
      <button type="button" className="primary" disabled={busy || !data.ready} onClick={() =>
        change('patch', '', { action: 'approve', approved: true }, 'Approve the verified documentation and payments for sale completion?')}>Final documentation approval</button>}
    {data.active && <form onSubmit={event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      change('patch', '', { action: 'follow-up', approved: true, notes: values.get('notes'), dueLocal: values.get('dueLocal') || undefined })
    }}>
      <label>Documentation follow-up<input name="notes" required maxLength={1000} /></label>
      <label>Due time ({data.timezone})<input name="dueLocal" type="datetime-local" /></label>
      <button className="secondary" disabled={busy}>Add documentation follow-up</button>
    </form>}
    {!!data.activity.length && <details><summary>Documentation activity and follow-ups</summary>
      {data.activity.map(row => <p key={row._id}>{row.text}{row.kind === 'Follow-up' &&
        (row.completedAt ? ' · Completed' : ' · Open')}{row.dueAt && ' · Due ' + new Date(row.dueAt).toLocaleString('en-AE', { timeZone: data.timezone })}</p>)}
      <Link to={'/leads/' + quote.leadId}>Open lead activity</Link>
    </details>}
    {(failure || error) && <p className="error" role="alert">{failure || error}</p>}
  </section>
}
