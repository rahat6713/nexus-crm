import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowDown, ArrowDownUp, ArrowUp, ArrowUpRight, Download, Ellipsis, LayoutGrid, List, Plus, Search, Target, UserCheck, UserPlus, Users, X } from 'lucide-react'
import { api, errorMessage } from './api'
import { Avatar, Status } from './Presentation.jsx'
import LeadForm from './LeadForm.jsx'
import { useRecords } from './pages'
import { useGmailUpdates } from './useGmailUpdates'
import './leads.css'

const statuses = ['New', 'Assigned', 'Contacted', 'In Progress', 'Qualified', 'Unqualified', 'Follow-up Required', 'Converted', 'Lost']
const pageSize = 20
const emptySelection = new Set()
const timestamp = new Intl.DateTimeFormat('en-AE', { dateStyle: 'medium', timeStyle: 'short' })
const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true })

async function accessibleLeads(signal) {
  const load = page => api.get('/leads', { params: { page }, signal }).then(result => result.data)
  const first = await load(1)
  const rows = new Map(first.data.map(lead => [lead._id, lead]))
  const pages = Math.ceil(first.total / first.pageSize)
  for (let page = 2; page <= pages; page += 4) {
    const batch = await Promise.all(Array.from({ length: Math.min(4, pages - page + 1) }, (_, offset) => load(page + offset)))
    for (const result of batch) for (const lead of result.data) rows.set(lead._id, lead)
  }
  if (rows.size !== first.total) throw new Error('The lead list changed while loading. Refresh to try again.')
  return [...rows.values()]
}

function useLeadList() {
  const [state, setState] = useState({ rows: [], loading: true })
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  useEffect(() => {
    const controller = new AbortController()
    setState(previous => ({ ...previous, loading: true, error: null }))
    accessibleLeads(controller.signal).then(rows => {
      if (!controller.signal.aborted) setState({ rows, loading: false })
    }).catch(error => {
      if (!controller.signal.aborted) setState(previous => ({ ...previous, loading: false,
        error: error.response ? errorMessage(error) : error.message || errorMessage(error) }))
    })
    return () => controller.abort()
  }, [revision])
  return { ...state, refresh }
}

function csvCell(value) {
  const text = String(value ?? '')
  const safe = /^[\u0000-\u0020]*[=+\-@]|^[\t\r\n]/.test(text) && typeof value !== 'number' ? "'" + text : text
  return '"' + safe.replaceAll('"', '""') + '"'
}

function exportLeads(rows, currency) {
  const headings = ['Name', 'Email', 'Phone', 'Status', 'Source', 'Budget', 'Currency', 'Updated', 'Requirements']
  const lines = rows.map(row => [row.name, row.email, row.phone, row.status, row.source, row.budget,
    currency, row.updatedAt, row.requirements])
  const csv = [headings, ...lines].map(values => values.map(csvCell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'nexus-leads.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function UpdatedAt({ value }) {
  if (!value || !Number.isFinite(Date.parse(value))) return <span>—</span>
  const seconds = (Date.parse(value) - Date.now()) / 1000
  const [unit, divisor] = [[ 'year', 31536000 ], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]]
    .find(([, scale]) => Math.abs(seconds) >= scale) || ['second', 1]
  return <time dateTime={value} title={timestamp.format(new Date(value))}>{relative.format(Math.round(seconds / divisor), unit)}</time>
}

function SelectAll({ checked, mixed, disabled, onChange }) {
  const ref = useRef(null)
  useEffect(() => { if (ref.current) ref.current.indeterminate = mixed }, [mixed])
  return <input ref={ref} type="checkbox" aria-label="Select all leads on this page" checked={checked} disabled={disabled} onChange={onChange} />
}

function LeadActions({ row, canConvert, busy, open, convert }) {
  return <details className="lead-actions" onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      if (event.key === 'Escape') {
        event.currentTarget.open = false
        event.currentTarget.querySelector('summary')?.focus()
      }
    }}>
    <summary aria-label={'Actions for ' + row.name} title={'Actions for ' + row.name}><Ellipsis size={19} aria-hidden="true" /></summary>
    <div className="lead-action-list" onClick={event => { event.currentTarget.parentElement.open = false }}>
      <button type="button" className="secondary" onClick={open}>Quick view</button>
      <Link to={'/leads/' + row._id}>Open full details</Link>
      {canConvert && <button type="button" className="secondary" onClick={convert} disabled={busy}>Convert</button>}
    </div>
  </details>
}

function LeadDrawer({ row, amount, assignee, close }) {
  const ref = useRef(null)
  const { response, loading, error } = useRecords('/leads/' + row._id)
  const lead = response?.data
  useEffect(() => { ref.current.showModal() }, [])
  return <dialog className="lead-drawer" ref={ref} aria-labelledby="lead-drawer-title" onClose={close}
    onClick={event => { if (event.target === event.currentTarget) ref.current.close() }}>
    <div className="lead-drawer-inner">
      <header><h2 id="lead-drawer-title">Lead quick view</h2><button type="button" className="icon" aria-label="Close quick view" title="Close quick view" onClick={() => ref.current.close()}><X size={18} /></button></header>
      <div className="lead-drawer-identity"><Avatar name={row.name} /><div><h3>{row.name}</h3><Status>{row.status}</Status></div></div>
      <dl className="lead-drawer-facts">
        <div><dt>Budget</dt><dd>{amount(row.budget)}</dd></div>
        <div><dt>Salesperson</dt><dd>{lead?.assignee?.name || assignee(row)}</dd></div>
        <div><dt>Email</dt><dd>{row.email || '—'}</dd></div>
        <div><dt>Phone</dt><dd>{row.phone || '—'}</dd></div>
        <div><dt>Source</dt><dd>{row.source || '—'}</dd></div>
      </dl>
      {row.requirements && <section><h3>Requirements</h3><p>{row.requirements}</p></section>}
      <section><h3>Enquiries</h3>
        {loading && <p role="status">Loading enquiries…</p>}
        {error && <p className="error" role="alert">{error}</p>}
        {lead && !(lead.enquiries || []).length && <p className="muted">No separate enquiries recorded.</p>}
        {(lead?.enquiries || []).map(enquiry => {
          const query = new URLSearchParams({ leadId: row._id, enquiryId: enquiry._id, enquiry: enquiry.title, customer: row.name })
          return <div className="lead-drawer-enquiry" key={enquiry._id}>
            <strong>{enquiry.title}</strong><Status>{enquiry.opportunity?.stage || enquiry.status}</Status>
            {enquiry.budget != null && <p>{amount(enquiry.budget)}</p>}
            <div className="record-actions">
              <Link to={'/appointments?' + query}>Schedule appointment</Link>
              <Link to={'/quotations?' + query}>Draft quotation</Link>
            </div>
          </div>
        })}
      </section>
      <footer><Link className="primary" to={'/leads/' + row._id}>Open Full Details <ArrowUpRight size={16} aria-hidden="true" /></Link></footer>
    </div>
  </dialog>
}

export default function Leads({ user, canReviewLeads }) {
  const [params] = useSearchParams()
  const initial = params.get('search') || ''
  const { rows, loading, error, refresh } = useLeadList()
  const [query, setQuery] = useState(initial)
  const [search, setSearch] = useState(initial)
  const [status, setStatus] = useState('')
  const [source, setSource] = useState('')
  const [assignment, setAssignment] = useState('')
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState(null)
  const [selected, setSelected] = useState(emptySelection)
  const [view, setView] = useState(() => localStorage.getItem('nexus-leads-view') === 'grid' ? 'grid' : 'table')
  const [creating, setCreating] = useState(false)
  const [quickView, setQuickView] = useState(null)
  const [working, setWorking] = useState(false)
  const [writeError, setWriteError] = useState('')
  const currency = user.organization.currency
  const formatter = new Intl.NumberFormat('en-AE', { style: 'currency', currency })
  const amount = value => value == null ? '—' : formatter.format(value)
  const assignee = row => !row.assigneeId ? 'Unassigned' : row.assigneeId === user.id ? user.name : 'Assigned'

  useEffect(() => { setQuery(initial); setSearch(initial); setPage(1) }, [initial])
  useEffect(() => {
    const timer = setTimeout(() => { setSearch(query.trim()); setPage(1) }, 260)
    return () => clearTimeout(timer)
  }, [query])

  const counts = useMemo(() => {
    const result = new Map()
    for (const row of rows) result.set(row.status, (result.get(row.status) || 0) + 1)
    return result
  }, [rows])
  const sources = useMemo(() => [...new Set(rows.map(row => row.source).filter(Boolean))].sort(collator.compare), [rows])
  const matches = useMemo(() => rows.filter(row =>
    (!source || row.source === source) &&
    (!assignment || (assignment === 'mine' ? row.assigneeId === user.id : assignment === 'assigned' ? Boolean(row.assigneeId) : !row.assigneeId)) &&
    (!search || [row.name, row.email, row.phone].some(value => value?.toLowerCase().includes(search.toLowerCase())))), [rows, source, assignment, search, user.id])
  const filterCounts = useMemo(() => {
    const result = new Map()
    for (const row of matches) result.set(row.status, (result.get(row.status) || 0) + 1)
    return result
  }, [matches])
  const filtered = useMemo(() => {
    const results = status ? matches.filter(row => row.status === status) : [...matches]
    if (sort) results.sort((a, b) => {
      const left = a[sort.field]
      const right = b[sort.field]
      if (left == null) return right == null ? 0 : 1
      if (right == null) return -1
      const difference = sort.field === 'budget' ? left - right : collator.compare(left, right)
      return difference * sort.direction
    })
    return results
  }, [matches, status, sort])
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const currentPage = Math.min(page, pages)
  const visible = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  const selectedRows = rows.filter(row => selected.has(row._id))
  const isAllSelected = visible.length > 0 && visible.every(row => selected.has(row._id))
  const canSelectAllMatches = isAllSelected && filtered.some(row => !selected.has(row._id))
  const isFiltered = query || status || source || assignment
  const activeLead = rows.find(row => row._id === quickView)

  function chooseStatus(value) { setStatus(value); setPage(1) }
  function chooseView(value) { setView(value); localStorage.setItem('nexus-leads-view', value) }
  function clearFilters() { setQuery(''); setSearch(''); setSource(''); setAssignment(''); chooseStatus('') }
  function changeSort(field) {
    setSort(previous => ({ field, direction: previous?.field === field ? -previous.direction : 1 }))
    setPage(1)
  }
  function toggleRows(items, checked) {
    setSelected(previous => {
      const next = new Set(previous)
      for (const row of items) checked ? next.add(row._id) : next.delete(row._id)
      return next
    })
  }
  async function change(row, convert, value) {
    setWorking(true)
    setWriteError('')
    try {
      if (convert) await api.post('/leads/' + row._id + '/convert', { title: row.name, value: row.budget || 0 })
      else await api.patch('/leads/' + row._id + '/status', { status: value })
      refresh()
    } catch (failure) { setWriteError(errorMessage(failure)) }
    finally { setWorking(false) }
  }
  const stats = [
    ['Total leads', '', rows.length, Users],
    ['New leads', 'New', counts.get('New') || 0, UserPlus],
    ['Qualified', 'Qualified', counts.get('Qualified') || 0, Target],
    ['Converted', 'Converted', counts.get('Converted') || 0, UserCheck]
  ]
  const columns = [['name', 'Lead'], ['status', 'Status'], ['source', 'Source'], ['budget', 'Budget'], ['updatedAt', 'Updated']]
  const openLead = row => setQuickView(row._id)
  const checkbox = row => <input type="checkbox" aria-label={'Select ' + row.name} checked={selected.has(row._id)}
    onChange={event => toggleRows([row], event.target.checked)} />
  const name = row => <div className="lead-name"><Avatar name={row.name} /><div><Link to={'/leads/' + row._id}>{row.name}</Link>
    {(row.email || row.phone) && <small>{row.email || row.phone}</small>}</div></div>
  const stage = row => row.status === 'Converted' ? <Status>{row.status}</Status> :
    <select className="lead-status-select" data-status={row.status} aria-label={'Status for ' + row.name} disabled={working}
      value={row.status} onChange={event => change(row, false, event.target.value)}>
      {statuses.filter(value => value !== 'Converted').map(value => <option key={value}>{value}</option>)}
    </select>
  const actions = row => <LeadActions row={row} busy={working} open={() => openLead(row)} convert={() => change(row, true)}
    canConvert={row.status === 'Qualified' && !row.opportunity?.stage && !(row.enquiries || []).some(item => item.opportunity?.stage)} />

  return <div className="leads-page">
    <div className="heading leads-heading"><div><h1>Leads</h1><p>Track customer enquiries and qualify your next opportunity.</p></div>
      <div className="record-actions">
        <button className="secondary" disabled={!filtered.length || loading || Boolean(error)} onClick={() => exportLeads(filtered, currency)}>
          <Download size={16} aria-hidden="true" /> Export
        </button>
        <button className="primary" onClick={() => setCreating(!creating)}>{creating ? <X size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}
          {creating ? 'Close form' : 'Add Lead'}
        </button>
      </div>
    </div>
    <div className="leads-kpis">
      {stats.map(([label, filter, value, Icon], index) => <button type="button" className="leads-kpi" key={label}
        data-tone={index} aria-pressed={status === filter} onClick={() => chooseStatus(filter)}>
        <span className="leads-kpi-icon"><Icon size={21} aria-hidden="true" /></span>
        <span><span className="muted">{label}</span><strong key={value}>{(loading || error) && !rows.length ? '—' : value}</strong></span>
      </button>)}
    </div>
    {creating && <LeadForm onDone={() => { setCreating(false); clearFilters(); refresh() }} />}
    <section className="card leads-filters" aria-label="Lead filters">
      <div className="leads-filter-row">
        <label className="leads-search"><Search size={18} aria-hidden="true" />
          <input aria-label="Search leads" placeholder="Search by name, email or phone" maxLength={100} value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        <select aria-label="Source" value={source} onChange={event => { setSource(event.target.value); setPage(1) }}>
          <option value="">All sources</option>{sources.map(value => <option key={value}>{value}</option>)}
        </select>
        <select aria-label="Salesperson assignment" value={assignment} onChange={event => { setAssignment(event.target.value); setPage(1) }}>
          <option value="">All assignments</option><option value="mine">Assigned to me</option><option value="assigned">Assigned</option><option value="unassigned">Unassigned</option>
        </select>
        {isFiltered && <button className="secondary" onClick={clearFilters}>Clear filters</button>}
      </div>
      <div className="leads-filter-bottom">
        <div className="leads-status-filters" aria-label="Lead status filters">
          {[['', 'All'], ...statuses.map(value => [value, value])].map(([value, label]) =>
            <button type="button" key={label} aria-pressed={status === value} onClick={() => chooseStatus(value)}>
              {label} <span>{loading && !rows.length ? '—' : value ? filterCounts.get(value) || 0 : matches.length}</span>
            </button>)}
        </div>
        <div className="leads-view-controls">
          <span className="muted" aria-live="polite">{loading && !rows.length ? 'Loading leads…' : <><strong>{filtered.length}</strong> of {rows.length} leads</>}</span>
          <div className="leads-view-toggle" aria-label="Lead view">
            <button type="button" aria-label="Table view" title="Table view" aria-pressed={view === 'table'} onClick={() => chooseView('table')}><List size={17} /></button>
            <button type="button" aria-label="Grid view" title="Grid view" aria-pressed={view === 'grid'} onClick={() => chooseView('grid')}><LayoutGrid size={17} /></button>
          </div>
        </div>
      </div>
    </section>
    {canReviewLeads && <div className="lead-cleanup-link"><Link to="/leads/cleanup">Review irrelevant leads</Link></div>}
    {(error || writeError) && <p className="error" role="alert">{error || writeError} {error && <button className="secondary" onClick={refresh}>Retry</button>}</p>}
    {loading && !rows.length ? <div className="card leads-skeleton" aria-label="Loading lead records" role="status"><span /><span /><span /><span /></div>
      : error && !rows.length ? null : !visible.length ? <section className="card leads-empty"><Users size={27} aria-hidden="true" />
        <h2>{isFiltered ? 'No matching leads' : 'No leads yet'}</h2>
        <p className="muted">{isFiltered ? 'Try a different search or clear the filters.' : 'Add a lead to start tracking an enquiry.'}</p>
        {isFiltered && <button className="secondary" onClick={clearFilters}>Clear filters</button>}
      </section> : <>
        {view === 'table' ? <div className="leads-table-wrap"><table className="leads-table">
          <thead><tr><th scope="col"><SelectAll checked={isAllSelected} mixed={!isAllSelected && visible.some(row => selected.has(row._id))}
            onChange={event => toggleRows(visible, event.target.checked)} /></th>
            {columns.map(([field, label]) => {
              const direction = sort?.field === field ? sort.direction : 0
              const Icon = direction === 1 ? ArrowUp : direction === -1 ? ArrowDown : ArrowDownUp
              return <th key={field} scope="col" aria-sort={direction === 1 ? 'ascending' : direction === -1 ? 'descending' : 'none'}>
                <button type="button" onClick={() => changeSort(field)}>{label}<Icon size={13} aria-hidden="true" /></button>
              </th>
            })}
            <th scope="col">Opportunities</th><th scope="col"><span className="sr-only">Actions</span></th>
          </tr></thead>
          <tbody>{visible.map(row => <tr key={row._id} data-selected={selected.has(row._id)} onClick={event => {
            if (!event.target.closest('a,button,input,select,summary,details')) openLead(row)
          }}>
            <td>{checkbox(row)}</td><td>{name(row)}</td><td>{stage(row)}</td>
            <td><span className="lead-source">{row.source || '—'}</span></td><td className="lead-budget">{amount(row.budget)}</td>
            <td className="muted"><UpdatedAt value={row.updatedAt} /></td>
            <td>{((row.opportunity?.stage ? 1 : 0) + (row.enquiries || []).filter(item => item.opportunity?.stage).length) || '—'}</td><td>{actions(row)}</td>
          </tr>)}</tbody>
        </table></div> : <>
          <label className="lead-select-page"><SelectAll checked={isAllSelected} mixed={!isAllSelected && visible.some(row => selected.has(row._id))}
            onChange={event => toggleRows(visible, event.target.checked)} /> Select this page</label>
          <div className="leads-grid">{visible.map(row => <article className="card lead-tile" key={row._id} data-selected={selected.has(row._id)}>
            <div className="lead-tile-top">{name(row)}{checkbox(row)}{actions(row)}</div>
            <div className="record-actions">{stage(row)}<span className="lead-source">{row.source || '—'}</span></div>
            <dl><div><dt>Budget</dt><dd>{amount(row.budget)}</dd></div><div><dt>Salesperson</dt><dd>{assignee(row)}</dd></div></dl>
            <small className="muted"><UpdatedAt value={row.updatedAt} /></small>
          </article>)}</div>
        </>}
        <div className="pagination"><span>{filtered.length} records · Page {currentPage} of {pages}</span>
          <button className="secondary" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)}>Previous</button>
          <button className="secondary" disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)}>Next</button>
        </div>
      </>}
    {selectedRows.length > 0 && <div className="lead-selection-bar" aria-label="Selected lead actions">
      <strong>{selectedRows.length} selected</strong>
      {canSelectAllMatches && <button className="secondary" onClick={() => toggleRows(filtered, true)}>Select all {filtered.length} matching</button>}
      <button className="secondary" onClick={() => setSelected(emptySelection)}>Clear selection</button>
      <button className="primary" disabled={loading || Boolean(error)} onClick={() => exportLeads(selectedRows, currency)}><Download size={16} aria-hidden="true" /> Export selected</button>
    </div>}
    {activeLead && <LeadDrawer row={activeLead} amount={amount} assignee={assignee} close={() => setQuickView(null)} />}
  </div>
}
