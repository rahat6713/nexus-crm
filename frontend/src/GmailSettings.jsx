import React, { useState } from 'react'
import { api, errorMessage } from './api'
import { useRecords } from './pages'

function Cleanup() {
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState([])
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [note, setNote] = useState('')
  const { response, loading, error } = useRecords('/inbox/gmail/cleanup?page=' + page, revision)
  function move(value) { setSelected([]); setPage(value) }
  async function archive() {
    if (!window.confirm(`Archive ${selected.length} selected CRM conversations? Your Gmail messages are unaffected.`)) return
    setBusy(true)
    setFailure('')
    try {
      const { data } = await api.post('/inbox/gmail/cleanup', { conversations: selected, confirmed: true })
      setNote(`Archived ${data.data.conversations} CRM conversations (${data.data.archived} messages).`)
      setSelected([])
      setRevision(value => value + 1)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <section className="card module-panel">
    <h2>Review older imports</h2>
    <p className="muted">Preview potentially irrelevant Gmail conversations before archiving their CRM copies. Existing leads are preserved.</p>
    {loading && <p role="status">Checking older imports…</p>}
    {(failure || error) && <p className="error" role="alert">{failure || error}</p>}
    {note && <p role="status">{note}</p>}
    {response && <>
      {!response.data.length && <p>No cleanup candidates on this page.</p>}
      {response.data.map(message => <article key={message._id} className="inbox-message">
        <label>
          <input type="checkbox" checked={selected.includes(message._id)} disabled={busy} onChange={event => setSelected(items =>
            event.target.checked ? [...items, message._id] : items.filter(id => id !== message._id))} />
          {message.subject || 'No subject'} · {message.senderAddress || message.sender} · {message.messageCount} messages
        </label>
        <small>{message.leadId?.name || 'No linked lead'} {message.leadId?.status && '· ' + message.leadId.status} {message.leadId?.gmailGenerated ? '· Email-generated lead' : message.leadId?.source === 'Email' ? '· Lead sourced from email' : ''}</small>
        <p>{message.body.slice(0, 240)}</p>
      </article>)}
      <div className="pagination">
        <span>Page {page}</span>
        <button className="secondary" disabled={page === 1 || busy} onClick={() => move(page - 1)}>Previous</button>
        <button className="secondary" disabled={page * response.pageSize >= response.total || busy} onClick={() => move(page + 1)}>Next</button>
        <button className="primary" disabled={!selected.length || busy} onClick={archive}>Archive selected conversations</button>
      </div>
    </>}
  </section>
}

export default function GmailSettings() {
  const { response, loading, error } = useRecords('/inbox/gmail/settings')
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const [note, setNote] = useState('')
  const [cleanup, setCleanup] = useState(false)
  const settings = response?.data
  async function save(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const terms = field => [...new Set(form.get(field).split('\n').map(value => value.trim()).filter(Boolean))]
    setSaving(true)
    setFailure('')
    setNote('')
    try {
      await api.put('/inbox/gmail/settings', {
        label: form.get('label'), mode: form.get('mode'), days: Number(form.get('days')),
        matchExisting: form.has('matchExisting'), keywords: terms('keywords'), exclusions: terms('exclusions')
      })
      setNote('Gmail synchronization settings saved. Start a new sync to apply them.')
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setSaving(false) }
  }
  return <>
    {loading && <p role="status">Loading synchronization settings…</p>}
    {(error || failure) && <p role="alert" className="error">{error || failure}</p>}
    {settings && <form className="card workspace-form gmail-preferences" onSubmit={save}>
      <h2>Gmail synchronization</h2>
      <div className="form-grid">
        <label>Gmail label<input name="label" maxLength={80} defaultValue={settings.label} placeholder="CRM" /></label>
        <label>Synchronization mode<select name="mode" defaultValue={settings.mode}>
          <option value="conservative">Conservative</option><option value="label">Label only</option><option value="review">Review new enquiries</option>
        </select></label>
        <label>Look back (days)<input type="number" name="days" defaultValue={settings.days} min="1" max="365" required /></label>
        <label><input type="checkbox" name="matchExisting" defaultChecked={settings.matchExisting} /> Match existing CRM contacts</label>
        <label>Enquiry keywords (one per line)<textarea name="keywords" defaultValue={settings.keywords.join('\n')} /></label>
        <label>Exclusion terms (one per line)<textarea name="exclusions" defaultValue={settings.exclusions.join('\n')} /></label>
      </div>
      {settings.lastSync?.at && <p role="status">{settings.lastSync.status} · {new Date(settings.lastSync.at).toLocaleString()} ·
        {' '}{settings.lastSync.imported} imported · {settings.lastSync.skipped} skipped · {settings.lastSync.duplicates} duplicates · {settings.lastSync.review} for review</p>}
      {note && <p role="status">{note}</p>}
      <div className="record-actions"><button className="primary" disabled={saving}>Save synchronization settings</button>
        <button type="button" className="secondary" aria-expanded={cleanup} onClick={() => setCleanup(!cleanup)}>Review earlier imports</button></div>
    </form>}
    {cleanup && <Cleanup />}
  </>
}
