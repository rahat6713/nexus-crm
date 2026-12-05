import React, { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { api, errorMessage } from './api'
import { useGmailUpdates } from './useGmailUpdates'

const LeadSourceChart = lazy(() => import('./LeadSourceChart.jsx'))

const money = (value, currency) => value == null ? '—' : new Intl.NumberFormat('en-AE', { style: 'currency', currency, maximumFractionDigits: 0 }).format(value)
const statuses = ['New', 'Assigned', 'Contacted', 'In Progress', 'Qualified', 'Unqualified', 'Follow-up Required', 'Lost']

export function useRecords(url, revision = 0) {
  const [state, setState] = useState({})
  useEffect(() => {
    if (!url) { setState({}); return }
    const controller = new AbortController()
    setState(previous => ({ url, loading: true, response: previous.url === url ? previous.response : undefined }))
    api.get(url, { signal: controller.signal }).then(response => {
      if (!controller.signal.aborted) setState({ url, response: response.data })
    }).catch(error => {
      if (!controller.signal.aborted) setState({ url, error: errorMessage(error) })
    })
    return () => controller.abort()
  }, [url, revision])
  return state.url === url ? state : { loading: Boolean(url) }
}

export function Dashboard({ user, icon: Icon }) {
  const [revision, setRevision] = useState(0)
  const invalidate = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(invalidate)
  const { response, loading, error } = useRecords('/dashboard', revision)
  const data = response?.data
  const count = status => data.leads.filter(row => !status || row._id.status === status).reduce((sum, row) => sum + row.count, 0)
  const sources = data?.leads.reduce((groups, row) => {
    const source = row._id.source || 'Unknown'
    groups[source] = (groups[source] || 0) + row.count
    return groups
  }, {})
  return <>
    <div className="heading"><div><h1>Sales overview</h1><p>{user.organization.name} workspace</p></div><Link className="primary" to="/leads">View leads</Link></div>
    {loading && <p role="status">Loading dashboard…</p>}{error && <p role="alert" className="error">{error}</p>}
    {data && <>
      <div className="metrics">{[
        ['Total leads', count()], ['Qualified leads', count('Qualified')], ['Converted leads', count('Converted')],
        ['Open pipeline', money(data.leads.reduce((sum, row) => sum + row.pipeline, 0), user.organization.currency)],
        ['Closed sales', data.bookedSales.reduce((sum, row) => sum + row.count, 0)],
        ['Booked revenue', data.bookedSales.length
          ? data.bookedSales.map(row => money(row.bookedTotalMinor / 100, row._id)).join(' · ')
          : money(0, user.organization.currency)],
        ['Upcoming appointments', data.upcomingAppointments], ['Opportunities in reservation', data.inReservation]
      ].map(([label, value]) => <section className="card metric" key={label}><Icon size={19} /><p>{label}</p><strong>{value}</strong></section>)}</div>
      <div className="panels"><section className="card"><h2>Lead sources</h2>
        {Object.keys(sources).length ? <Suspense fallback={<p role="status">Loading chart…</p>}>
          <LeadSourceChart sources={sources} />
        </Suspense> : <p className="muted">Lead sources appear after a lead is created.</p>}
      </section><section className="card"><h2>Inventory</h2>{data.inventory.length ? data.inventory.map(row => <div className="summary-row" key={row._id}><span>{row._id}</span><strong>{row.count}</strong></div>) : <p className="muted">No inventory records.</p>}</section></div>
      <section className="card"><h2>Recent leads</h2>{data.recent.length ? data.recent.map(lead => <div className="summary-row" key={lead._id}><span>{lead.name}</span><span className="pill">{lead.status}</span></div>) : <p className="muted">No leads to display.</p>}</section>
    </>}
  </>
}

function LeadForm({ onDone }) {
  const { register, handleSubmit, formState } = useForm()
  const [error, setError] = useState('')
  async function submit(values) {
    setError('')
    try {
      await api.post('/leads', {
        name: values.name, email: values.email || undefined, phone: values.phone || undefined,
        budget: values.budget ? Number(values.budget) : undefined, requirements: values.requirements
      })
      onDone()
    } catch (failure) { setError(errorMessage(failure)) }
  }
  return <form className="card lead-form" onSubmit={handleSubmit(submit)}>
    <h2>New lead</h2><div className="form-grid">
      <label>Name<input maxLength={120} required {...register('name')} /></label>
      <label>Email<input type="email" {...register('email')} /></label>
      <label>International phone<input type="tel" placeholder="+971…" {...register('phone')} /></label>
      <label>Budget<input type="number" min="0" {...register('budget')} /></label>
    </div><label>Requirements<textarea maxLength={2000} {...register('requirements')} /></label>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary" disabled={formState.isSubmitting}>Save lead</button>
  </form>
}

function ProductForm({ product, industry, onDone }) {
  const property = industry === 'real-estate'
  const details = property ? ['Sale', 'Rent', 'Investment'] : ['New', 'Used']
  const { register, handleSubmit, formState } = useForm({ defaultValues: {
    reference: product.reference, title: product.title, location: product.location,
    price: product.price, description: product.description || '', published: product.published || false,
    detail: product.attributes?.purpose || product.attributes?.condition || details[0]
  } })
  const [error, setError] = useState('')
  async function submit(values) {
    setError('')
    try {
      if (product._id) await api.put('/products/' + product._id, values)
      else await api.post('/products', values)
      onDone()
    } catch (failure) { setError(errorMessage(failure)) }
  }
  return <form className="card" onSubmit={handleSubmit(submit)}>
    <h2>{product._id ? 'Edit listing' : 'New listing'}</h2>
    <div className="form-grid">
      <label>Reference<input required maxLength={40} {...register('reference')} /></label>
      <label>Title<input required maxLength={120} {...register('title')} /></label>
      <label>Location<input required maxLength={120} {...register('location')} /></label>
      <label>Price<input required type="number" min="0" max="1000000000" step="0.01" {...register('price', { valueAsNumber: true })} /></label>
      <label>{property ? 'Purpose' : 'Condition'}<select {...register('detail')}>{details.map(detail => <option key={detail}>{detail}</option>)}</select></label>
      <label>Published<input type="checkbox" {...register('published')} /></label>
    </div>
    <label>Description<textarea maxLength={2000} {...register('description')} /></label>
    {error && <p role="alert" className="error">{error}</p>}
    <button className="primary" disabled={formState.isSubmitting}>Save listing</button>
  </form>
}

function ReservationForm({ product, onDone }) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [leadId, setLeadId] = useState('')
  const [hours, setHours] = useState(24)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const leads = useRecords('/leads?search=' + encodeURIComponent(search))
  const options = leads.response?.data.filter(lead => (lead.opportunity?.stage && !lead.opportunity.stage.startsWith('Closed')) || lead.enquiries?.some(item => item.opportunity?.stage && !item.opportunity.stage.startsWith('Closed'))) || []
  async function submit(event) {
    event.preventDefault()
    setSaving(true)
    setError('')
    try {
      await api.post(`/products/${product._id}/reservation`, { leadId, hours })
      onDone()
    } catch (failure) {
      setError(errorMessage(failure))
    } finally { setSaving(false) }
  }
  return <section className="card">
    <h2>Reserve {product.title}</h2>
    <form className="search" onSubmit={event => {
      event.preventDefault()
      if (search !== query.trim()) setLeadId('')
      setSearch(query.trim())
    }}>
      <input aria-label="Find converted lead" value={query} maxLength={100} onChange={event => setQuery(event.target.value)} placeholder="Find converted lead" />
      <button className="secondary">Find lead</button>
    </form>
    <form onSubmit={submit}>
      <div className="form-grid">
        <label>Lead<select aria-label="Lead" required disabled={leads.loading || saving} value={leadId} onChange={event => setLeadId(event.target.value)}>
          <option value="">{leads.loading ? 'Loading…' : 'Select lead'}</option>
          {options.map(lead => <option key={lead._id} value={lead._id}>{lead.name} · {lead.email || lead.phone}</option>)}
        </select></label>
        <label>Hold duration (hours)<input type="number" required min="1" max="168" value={hours} onChange={event => setHours(event.target.value === '' ? '' : Number(event.target.value))} /></label>
      </div>
      {(error || leads.error) && <p role="alert" className="error">{error || leads.error}</p>}
      <button className="primary" disabled={saving || !leadId || leads.loading}>Confirm reservation</button>{' '}
      <button className="secondary" type="button" disabled={saving} onClick={() => onDone(false)}>Cancel</button>
    </form>
  </section>
}

export function Records({ kind, title, currency, inventoryAdmin, industry, canReserve, canReviewLeads }) {
  const [parameters] = useSearchParams()
  const initialSearch = parameters.get('search') || ''
  const [query, setQuery] = useState(initialSearch)
  const [search, setSearch] = useState(initialSearch)
  const [page, setPage] = useState(1)
  useEffect(() => {
    setQuery(initialSearch)
    setSearch(initialSearch)
    setPage(1)
  }, [initialSearch])
  const [revision, setRevision] = useState(0)
  const [creating, setCreating] = useState(false)
  const [product, setProduct] = useState(null)
  const [reservation, setReservation] = useState(null)
  const [working, setWorking] = useState(false)
  const [writeError, setWriteError] = useState('')
  const isLead = kind === 'leads'
  const { response, loading, error } = useRecords(`/${kind}?page=${page}&search=${encodeURIComponent(search)}`, revision)
  async function change(path, method, values) {
    setWorking(true)
    setWriteError('')
    try {
      if (method === 'delete') await api.delete(path, { data: values })
      else await api[method](path, values)
      setRevision(previous => previous + 1)
    } catch (failure) { setWriteError(errorMessage(failure)) }
    finally { setWorking(false) }
  }
  return <>
    <div className="heading"><div><h1>{title}</h1><p>{isLead ? 'Review and qualify customer enquiries.' : 'Browse your organization’s inventory.'}</p></div>
      {isLead && <button className="primary" onClick={() => setCreating(!creating)}>{creating ? 'Close form' : 'New lead'}</button>}
      {inventoryAdmin && <button className="primary" onClick={() => setProduct(product ? null : {})}>{product ? 'Close form' : 'New listing'}</button>}
    </div>
    {product && <ProductForm key={product._id || 'new'} product={product} industry={industry} onDone={() => {
      setProduct(null)
      setPage(1)
      setRevision(previous => previous + 1)
    }} />}
    {reservation && <ReservationForm key={reservation._id} product={reservation} onDone={(reload = true) => {
      setReservation(null)
      if (reload) setRevision(previous => previous + 1)
    }} />}
    {canReviewLeads && <div><Link className="secondary" to="/leads/cleanup">Review irrelevant leads</Link></div>}
    {creating && <LeadForm onDone={() => { setCreating(false); setPage(1); setSearch(''); setQuery(''); setRevision(previous => previous + 1) }} />}
    <section className="card">
      <form className="search" onSubmit={event => { event.preventDefault(); setPage(1); setSearch(query.trim()) }}>
        <input aria-label={`Search ${title}`} value={query} onChange={event => setQuery(event.target.value)} maxLength={100} placeholder={`Search ${title.toLowerCase()}`} />
        <button className="secondary">Search</button>
      </form>
      {(error || writeError) && <p role="alert" className="error">{error || writeError}</p>}
      {loading && <p role="status">Loading records…</p>}
      {response && (response.data.length ? <>
        <div className="table-wrap"><table><thead><tr><th>Name</th><th>{isLead ? 'Source' : 'Location'}</th><th>{isLead ? 'Budget' : 'Price'}</th><th>Status</th>{isLead && <th>Opportunities</th>}{(inventoryAdmin || canReserve) && <th>Actions</th>}</tr></thead>
          <tbody>{response.data.map(row => <tr key={row._id}>
            <td><strong>{isLead ? <Link to={'/leads/' + row._id}>{row.name}</Link> : row.title}</strong><small>{row.email ?? row.phone ?? row.reference}{row.fictional ? ' · Fictional listing' : ''}</small></td>
            <td>{row.source ?? row.location}</td><td>{money(row.budget ?? row.price, currency)}{row.attributes?.purpose === 'Rent' && ' / year'}</td>
            <td>{isLead && row.status !== 'Converted' ? <select aria-label={`Status for ${row.name}`} disabled={working} value={row.status} onChange={event => change(`/leads/${row._id}/status`, 'patch', { status: event.target.value })}>{statuses.map(status => <option key={status}>{status}</option>)}</select> : <span className="pill">{row.status}</span>}</td>
            {isLead && <td>{((row.opportunity?.stage ? 1 : 0) + (row.enquiries || []).filter(item => item.opportunity?.stage).length) || (row.status === 'Qualified' ? <button className="secondary" disabled={working} onClick={() => change(`/leads/${row._id}/convert`, 'post', { title: row.name, value: row.budget || 0 })}>Convert</button> : '—')}</td>}
            {(inventoryAdmin || canReserve) && <td><div className="record-actions">
              {inventoryAdmin && <><button className="secondary" onClick={() => setProduct(row)}>Edit</button>
              <button className="secondary" disabled={working || row.status === 'Reserved'} onClick={() => {
                if (window.confirm(`Archive ${row.title}?`)) change(`/products/${row._id}`, 'delete')
              }}>Archive</button></>}
              {canReserve && row.status === 'Available' && <button className="secondary" onClick={() => setReservation(row)}>Reserve</button>}
              {canReserve && row.reservation?.leadId && row.reservation?.expiresAt && <>
                <button className="secondary" disabled={working} onClick={() => {
                  if (window.confirm(`Release the reservation for ${row.title}?`)) change(`/products/${row._id}/reservation`, 'delete', {
                    leadId: row.reservation.leadId, expiresAt: row.reservation.expiresAt
                  })
                }}>Release</button>
                <small>Expires {new Intl.DateTimeFormat('en-AE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Dubai' }).format(new Date(row.reservation.expiresAt))} Dubai time</small>
              </>}
            </div></td>}
          </tr>)}</tbody></table></div>
        <div className="pagination"><span>{response.total} records · Page {page}</span><button className="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button><button className="secondary" disabled={page * response.pageSize >= response.total} onClick={() => setPage(page + 1)}>Next</button></div>
      </> : <><p className="muted">No matching records.</p>{page > 1 && <button className="secondary" onClick={() => setPage(page - 1)}>Previous</button>}</>)}
    </section>
  </>
}
