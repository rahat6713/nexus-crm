import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, errorMessage } from './api'
import { useRecords } from './pages'

export default function Notifications() {
  const [page, setPage] = useState(1)
  const [version, setVersion] = useState(0)
  const [failure, setFailure] = useState('')
  const { loading, error, response } = useRecords('/notifications?page=' + page, version)
  async function read(id) {
    setFailure('')
    try {
      await api.patch('/notifications/' + id + '/read')
      setVersion(previous => previous + 1)
    } catch (failure) { setFailure(errorMessage(failure)) }
  }
  return <>
    <div className="heading"><div><h1>Notifications</h1><p>Appointment reminders and support updates.</p></div></div>
    {(error || failure) && <p className="error" role="alert">{error || failure}</p>}
    {loading && <p role="status">Loading notifications…</p>}
    {response && <section className="card">
      {!response.data.length && <p className="muted">No notifications yet.</p>}
      {response.data.map(entry => <article className="inbox-message" key={entry._id}>
        <strong>{entry.kind}</strong>
        {entry.appointmentId && <p>{entry.appointmentId.customerName} · {entry.appointmentId.productTitle}</p>}
        <small>{new Date(entry.startsAt).toLocaleString()}
          {entry.appointmentId && (entry.appointmentId.startsAt !== entry.startsAt || ['Cancelled', 'No-show'].includes(entry.appointmentId.status)) ? ' · Appointment changed' : ''}
        </small>
        <div className="record-actions">
          {entry.supportTicketId && <Link to={'/support?highlight=' + entry.supportTicketId} className="secondary">View ticket</Link>}
          {entry.appointmentId && <Link to="/appointments" className="secondary">View appointments</Link>}
          {!entry.readAt && <button className="secondary" onClick={() => read(entry._id)}>Mark as read</button>}
        </div>
      </article>)}
      <div className="pagination"><span>{response.total} notifications · Page {response.page}</span>
        <button className="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="secondary" disabled={page * response.pageSize >= response.total} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </section>}
  </>
}
