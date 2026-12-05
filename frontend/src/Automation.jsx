import { BellRing, CalendarCheck, Timer } from 'lucide-react'
import React, { useState } from 'react'
import { api, errorMessage } from './api'
import { useRecords } from './pages'

function SettingsForm({ settings }) {
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  async function submit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setSaving(true)
    setError('')
    setMessage('')
    try {
      await api.put('/automation', {
        reminderEnabled: form.has('reminderEnabled'), reminderHours: Number(form.get('reminderHours')),
        followUpEnabled: form.has('followUpEnabled')
      })
      setMessage('Automation settings saved.')
    } catch (error) { setError(errorMessage(error)) }
    finally { setSaving(false) }
  }
  return <form className="card workspace-form automation-editor" onSubmit={submit}>
    <h2>Appointment notifications</h2>
    <div className="automation-rule">
      <span className="workspace-symbol"><BellRing size={19} aria-hidden="true" /></span>
      <label><input type="checkbox" name="reminderEnabled" defaultChecked={settings.reminderEnabled} /> Create upcoming appointment reminders</label>
    </div>
    <div className="automation-rule automation-timing">
      <span className="workspace-symbol"><Timer size={19} aria-hidden="true" /></span>
      <label>Hours before the appointment<input type="number" name="reminderHours" defaultValue={settings.reminderHours} step="1" min="1" max="168" required /></label>
    </div>
    <div className="automation-rule">
      <span className="workspace-symbol"><CalendarCheck size={19} aria-hidden="true" /></span>
      <label><input type="checkbox" name="followUpEnabled" defaultChecked={settings.followUpEnabled} /> Create follow-up notifications for completed appointments</label>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    <button className="primary" disabled={saving}>Save automation settings</button>
  </form>
}

export default function Automation() {
  const { response, error, loading } = useRecords('/automation')
  return <>
    <div className="heading"><div><h1>Automation</h1><p>Configure in-app reminders for this organization.</p></div></div>
    {error && <p className="error" role="alert">{error}</p>}
    {loading && <p role="status">Loading automation settings…</p>}
    {response && <SettingsForm settings={response.data} />}
  </>
}
