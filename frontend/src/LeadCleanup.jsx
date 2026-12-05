import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, errorMessage } from './api'
import { useRecords } from './pages'

export default function LeadCleanup() {
  const [archived, setArchived] = useState(false)
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [selected, setSelected] = useState([])
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const { response, loading, error: loadError } = useRecords('/leads/cleanup?' + new URLSearchParams({ page, archived }), revision)
  const rows = response?.data || []
  async function change(id) {
    if (!id && !window.confirm(`Archive ${selected.length} selected leads? Gmail messages are unaffected.`)) return
    setBusy(true); setError(''); setNote('')
    try {
      if (id) {
        await api.post('/leads/' + id + '/restore')
        setNote('Lead restored.')
      } else {
        const { data } = await api.post('/leads/cleanup', { ids: selected, confirmed: true })
        setNote(`Archived ${data.data.archived} of ${selected.length} selected leads.`)
      }
      setSelected([]); setRevision(value => value + 1)
    } catch (error) { setError(errorMessage(error)) }
    finally { setBusy(false) }
  }
  return <>
    <Link to="/leads" className="secondary">Back to leads</Link>
    <section className="card"><h1>Review irrelevant leads</h1>
      <div className="record-actions">
        <button className="secondary" aria-pressed={!archived} disabled={busy} onClick={() => { setArchived(false); setSelected([]); setPage(1) }}>Cleanup candidates</button>
        <button className="secondary" aria-pressed={archived} disabled={busy} onClick={() => { setArchived(true); setSelected([]); setPage(1) }}>Archived leads</button>
      </div>
      {(error || loadError) && <p role="alert" className="error">{error || loadError}</p>}
      {note && <p role="status">{note}</p>}{loading && <p role="status">Reviewing leads…</p>}
      {response && <>
        {!rows.length && <p className="muted">No matching leads on this page.</p>}
        {!archived && rows.length > 0 && <button className="secondary" onClick={() => setSelected(selected.length === rows.length ? [] : rows.map(row => row._id))}>{selected.length === rows.length ? 'Clear selection' : 'Select All'}</button>}
        {rows.map(row => <article key={row._id} className="inbox-message">
          {archived ? <strong>{row.name}</strong> : <label><input type="checkbox" checked={selected.includes(row._id)} onChange={event => setSelected(list => event.target.checked ? [...list, row._id] : list.filter(id => id !== row._id))} />{row.name}</label>}
          <p>{row.email} · {row.source} · {new Date(row.createdAt).toLocaleDateString()}</p>
          <small>{row.activity} {row.reason}</small>
          {archived && <button className="secondary" disabled={busy} onClick={() => change(row._id)}>Restore lead</button>}
        </article>)}
        <div className="pagination">
          <button className="secondary" disabled={page === 1 || busy} onClick={() => { setSelected([]); setPage(page - 1) }}>Previous</button>
          <button className="secondary" disabled={page * response.pageSize >= response.total || busy} onClick={() => { setSelected([]); setPage(page + 1) }}>Next</button>
          {!archived && <button className="secondary danger-action" disabled={!selected.length || busy} onClick={() => change()}>Archive selected leads</button>}
        </div>
      </>}
    </section>
  </>
}
