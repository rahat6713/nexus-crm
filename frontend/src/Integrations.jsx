import { Mail } from 'lucide-react'
import { Status } from './Presentation.jsx'
import React, { useCallback, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, errorMessage } from './api'
import { useGmailUpdates } from './useGmailUpdates'
import GmailSyncStatus from './GmailSyncStatus.jsx'
import GmailSettings from './GmailSettings.jsx'
import { useRecords } from './pages'

const outcomes = {
  connected: 'Gmail is connected.',
  invalid_state: 'The connection request expired or did not match this browser. Start again.',
  denied: 'Google authorization was declined.',
  missing_scopes: 'Grant Gmail read and send permissions, then try again.',
  missing_refresh: 'Google did not grant offline access. Reconnect and approve access.',
  failed: 'Google could not complete the connection. Check the configuration and try again.'
}
const states = {
  connected: 'Connected', environment: 'Connected through server configuration',
  disconnected: 'Disconnected', reconnect_required: 'Reconnect required', inactive: 'Live Gmail disabled'
}

export default function Integrations() {
  const [parameters, setParameters] = useSearchParams()
  const [revision, setRevision] = useState(0)
  const invalidate = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(invalidate)
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useState('')
  const { response, loading, error } = useRecords('/integrations/gmail/status', revision)
  const gmail = response?.data
  const result = parameters.get('gmail')

  async function change(action) {
    setWorking(true)
    setFailure('')
    if (result) setParameters({}, { replace: true })
    try {
      if (action === 'connect') {
        const { data } = await api.post('/integrations/gmail/connect')
        window.location.assign(data.data.authorizationUrl)
      } else {
        await api.delete('/integrations/gmail/connection')
        setRevision(count => count + 1)
      }
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setWorking(false) }
  }

  return <>
    <div className="heading"><div><h1>Integrations</h1><p>Manage connections for this organization.</p></div></div>
    <section className="card module-panel integration-panel integration-overview">
      <div className="workspace-detail-head"><span className="workspace-symbol"><Mail size={21} aria-hidden="true" /></span><h2>Gmail</h2></div>
      {loading && <p role="status">Checking connection…</p>}
      {(error || failure) && <p className="error" role="alert">{failure || error}</p>}
      {outcomes[result] && <p role={result === 'connected' ? 'status' : 'alert'}>{outcomes[result]}</p>}
      {gmail && <>
        <div className="integration-account"><Status>{states[gmail.status]}</Status>{gmail.email && <strong>{gmail.email}</strong>}</div>
        <GmailSyncStatus automatic={gmail.automatic} />
        {!gmail.canConnect && <p className="muted">Enable live Gmail and configure Google OAuth on the backend to connect a mailbox.</p>}
        <div className="record-actions quote-fields">
          <button className="primary" disabled={!gmail.canConnect || working} onClick={() => change('connect')}>
            {['disconnected', 'environment'].includes(gmail.status) ? 'Connect Gmail' : 'Reconnect Gmail'}
          </button>
          {gmail.status !== 'disconnected' && <button className="secondary danger-action" disabled={working} onClick={() => {
            if (window.confirm('Disconnect Gmail for this organization?')) change('disconnect')
          }}>Disconnect Gmail</button>}
        </div>
      </>}
    </section>
    <GmailSettings />
  </>
}
