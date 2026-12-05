import { ChartNoAxesCombined, CalendarRange } from 'lucide-react'
import { EmptyPanel, MetricStrip } from './WorkspaceVisuals.jsx'
import React, { useState } from 'react'
import { api, errorMessage } from './api'
import { useRecords } from './pages'

const today = () => new Date().toISOString().slice(0, 10)
const monthStart = () => today().slice(0, 8) + '01'

export default function Reports() {
  const [range, setRange] = useState({ from: monthStart(), through: today() })
  const [exportError, setExportError] = useState('')
  const [exporting, setExporting] = useState(false)
  const url = '/reports/activity?' + new URLSearchParams(range)
  const { response, loading, error } = useRecords(url)
  const ready = response?.from === range.from && response?.through === range.through
  async function download() {
    setExporting(true)
    setExportError('')
    try {
      const { data } = await api.get(url + '&format=csv', { responseType: 'blob' })
      const blobUrl = URL.createObjectURL(data)
      const anchor = document.createElement('a')
      anchor.href = blobUrl
      anchor.download = `crm-activity-${range.from}-${range.through}.csv`
      anchor.click()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
    } catch (error) { setExportError(errorMessage(error)) }
    finally { setExporting(false) }
  }
  return <>
    <div className="heading"><div><h1>Activity report</h1><p>Review sales and historical activity by UTC date. Current support counts cover all dates.</p></div>
      <button className="primary" disabled={loading || !ready || exporting} onClick={download}>Download CSV</button>
    </div>
    <form className="card search report-filters" onSubmit={event => {
      event.preventDefault()
      setRange(Object.fromEntries(new FormData(event.currentTarget)))
    }}>
      <label>From<input name="from" type="date" required defaultValue={range.from} /></label>
      <label>Through<input name="through" type="date" required defaultValue={range.through} /></label>
      <button className="secondary">Apply dates</button>
    </form>
    {(error || exportError) && <p role="alert" className="error">{error || exportError}</p>}
    {loading && <p role="status">Loading activity report…</p>}
    {response && <MetricStrip label="Report summary" items={[
      ['Report rows', response.data.length, ChartNoAxesCombined],
      ['Reporting period', response.from && response.through ? `${response.from} – ${response.through}` : `${range.from} – ${range.through}`, CalendarRange]
    ]} />}
    {response && <section className="card module-panel report-results">
      <p>Historical support activity counts ticket creation and recorded transitions. Each ticket appears once in the current snapshot.</p>
      <p>Demonstration and unclassified revenue are listed separately from actual booked revenue.</p>
      {!response.data.length ? <EmptyPanel icon={ChartNoAxesCombined}>No activity in this date range.</EmptyPanel> : <div className="table-wrap"><table>
        <thead><tr><th>Category</th><th>Group</th><th>Count</th><th>Scope</th><th>Revenue type</th><th>Booked revenue</th></tr></thead>
        <tbody>{response.data.map(row => <tr key={[row.category, row.group, row.revenueType].join(':')}>
          <td>{row.category}</td><td>{row.group}</td><td>{row.count}</td>
          <td>{row.scope}</td><td>{row.revenueType || '—'}</td>
          <td>{row.revenueMajor == null ? '—' : [row.currency, row.revenueMajor].filter(Boolean).join(' ')}</td>
        </tr>)}</tbody>
      </table></div>}
    </section>}
  </>
}
