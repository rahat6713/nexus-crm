import { Search } from 'lucide-react'
import React, { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useRecords } from './pages'

function SearchResults({ query }) {
  const { response, error, loading } = useRecords('/search?q=' + encodeURIComponent(query))
  if (error) return <p role="alert" className="error">{error}</p>
  if (loading) return <p role="status">Searching…</p>
  return <section className="card search-results-panel">
    <h2>Results for {query}</h2>
    {!response?.data.length && <p className="muted">No matching records.</p>}
    {response?.data.map(result => <Link key={result.id} className="summary-row" to={result.link}>
      <span>{result.label}{result.detail && <small className="muted"> · {result.detail}</small>}</span>
      <span className="pill">{result.type}</span>
    </Link>)}
  </section>
}

export default function GlobalSearch() {
  const [parameters, setParameters] = useSearchParams()
  const query = parameters.get('q') || ''
  const [input, setInput] = useState(query)
  return <>
    <div className="heading"><div><h1>Global search</h1><p>Find records you can access across the workspace.</p></div></div>
    <form className="card search records-toolbar global-search-panel" onSubmit={event => { event.preventDefault(); setParameters({ q: input.trim() }) }}>
      <Search size={21} className="global-search-icon" aria-hidden="true" /><input aria-label="Search CRM records" value={input} onChange={event => setInput(event.target.value)} minLength={2} maxLength={80} required />
      <button className="primary" disabled={input.trim().length < 2}>Search</button>
    </form>
    {query.length >= 2 && <SearchResults query={query} />}
  </>
}
