import React from 'react'

export default function GmailSyncStatus({ automatic }) {
  if (!automatic || automatic.status === 'Inactive') return null
  return <div aria-label="Automatic Gmail sync">
    <p className="muted">Automatic Gmail sync · {automatic.status}{automatic.mode && ' · ' + automatic.mode}</p>
    <p className="muted">Last successful automatic sync · {automatic.lastSuccess ? new Date(automatic.lastSuccess).toLocaleString() : 'Pending'}</p>
    {automatic.nextAttemptAt && ['Retrying', 'Failed'].includes(automatic.status) &&
      <p className="muted">Next automatic attempt · {new Date(automatic.nextAttemptAt).toLocaleTimeString()}</p>}
    {automatic.recentScanAt && <p className="muted">Last recent-mail reconciliation · {new Date(automatic.recentScanAt).toLocaleString()}</p>}
    {automatic.recentScanError && <p className="error" role="status">Recent-mail reconciliation · {automatic.recentScanError}</p>}
    {automatic.error && <p className="error" role="status">{automatic.error}</p>}
  </div>
}
