import { Bell, BellRing } from 'lucide-react'
import { EmptyPanel, MetricStrip } from './WorkspaceVisuals.jsx'
import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, errorMessage } from './api'
import { useRecords } from './pages'

function supportDeadline(entry) {
  const milestone = entry.supportKey?.split(':').at(-1)
  const subject = milestone === 'response' ? 'First response' : milestone === 'resolution' ? 'Resolution' : ''
  if (entry.kind === 'Support escalation') return subject ? subject + ' SLA deadline missed' : 'Support SLA deadline missed'
  if (entry.kind === 'Support SLA reminder') return subject ? subject + ' due' : 'SLA deadline'
  if (entry.kind === 'Support assignment') return 'Resolution deadline'
  return ''
}

export default function Notifications({ timezone }) {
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
    {response && <MetricStrip label="Notification overview" items={[
      ['Notifications', response.total, Bell],
      ['Unread on this page', response.data.filter(entry => !entry.readAt).length, BellRing]
    ]} />}
    {response && <section className="card module-panel notification-feed">
      {!response.data.length && <EmptyPanel icon={Bell}>No notifications yet.</EmptyPanel>}
      {response.data.map(entry => <article className="inbox-message" key={entry._id} data-unread={!entry.readAt}>
        <strong><Bell size={15} aria-hidden="true" />{entry.kind}</strong>
        {entry.appointmentId && <p>{entry.appointmentId.customerName} · {entry.appointmentId.productTitle}</p>}
        {entry.supportContext && <p>{[entry.supportContext.customerName, entry.supportContext.subject].filter(Boolean).join(' · ')}</p>}
        <small>{supportDeadline(entry) && supportDeadline(entry) + ' · '}{new Date(entry.startsAt).toLocaleString(undefined, { timeZone: timezone })}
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
