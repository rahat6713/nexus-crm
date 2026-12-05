import React, { useCallback, useEffect, useState } from 'react'
import { api, errorMessage } from './api'
import { useGmailUpdates } from './useGmailUpdates'
import { useRecords } from './pages'

function CloseSale({ deal, finish }) {
  const { response, loading, error } = useRecords('/quotations?leadId=' + (deal.leadId || deal._id) + (deal.leadId && deal.leadId !== deal._id ? '&enquiryId=' + deal._id : '&legacy=true'))
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const quotes = response?.data.filter(quote => quote.status === 'Approved' && (quote.acceptance?.messageId || Date.parse(quote.validUntil) > Date.now())) || []
  async function submit(event) {
    event.preventDefault()
    const values = Object.fromEntries(new FormData(event.currentTarget))
    setSaving(true)
    setFailure('')
    try {
      await api.post(`/sales/${deal.leadId || deal._id}/complete`, { ...values, ...(deal.leadId && deal.leadId !== deal._id ? { enquiryId: deal._id } : {}) })
      finish(true)
    } catch (error) { setFailure(errorMessage(error)) }
    finally { setSaving(false) }
  }
  return <form className="card" onSubmit={submit}>
    <h2>Complete sale for {deal.name}</h2>
    <label>Approved quotation<select aria-label="Approved quotation" required name="quotationId" disabled={loading}>
      <option value="">{loading ? 'Loading…' : 'Select quotation'}</option>
      {quotes.map(quote => <option key={quote._id} value={quote._id}>{quote.productTitle} · {quote._id.slice(-8)}</option>)}
    </select></label>
    <label>Confirmed payment reference<input name="paymentReference" maxLength={100} required /></label>
    <label>Completed documentation reference<input name="documentationReference" maxLength={100} required /></label>
    {(error || failure) && <p role="alert" className="error">{error || failure}</p>}
    {!loading && !error && !quotes.length && <p className="muted">Approve a quotation for this opportunity before closing.</p>}
    <button className="primary" disabled={saving || !quotes.length}>Confirm sale</button>{' '}
    <button className="secondary" type="button" disabled={saving} onClick={() => finish(false)}>Cancel</button>
  </form>
}

const displayStage = stage => stage === 'Open' ? 'Qualified' : stage

export default function Pipeline({ currency, canClose }) {
  const [closing, setClosing] = useState(null)
  const [board, setBoard] = useState()
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const invalidate = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(invalidate)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [moving, setMoving] = useState(false)
  const [draggedId, setDraggedId] = useState(null)
  const money = new Intl.NumberFormat('en-AE', { currency, style: 'currency', maximumFractionDigits: 0 })

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    api.get('/pipeline', { params: { page }, signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setBoard(data)
    }).catch(failure => {
      if (!controller.signal.aborted) setError(errorMessage(failure))
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [page, revision])

  async function move(deal, to) {
    const from = displayStage(deal.opportunity.stage)
    if (from === to || moving || loading) return
    setMoving(true)
    setError('')
    try {
      await api.patch('/pipeline/' + (deal.leadId || deal._id), { from, to, ...(deal.leadId && deal.leadId !== deal._id ? { enquiryId: deal._id } : {}) })
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setRevision(previous => previous + 1)
      setMoving(false)
    }
  }

  return <>
    <div className="heading"><div><h1>Sales pipeline</h1><p>Move converted leads through your sales stages.</p></div></div>
    {closing && <CloseSale key={closing._id} deal={closing} finish={reload => {
      setClosing(null)
      if (reload) setRevision(value => value + 1)
    }} />}
    {error && <p role="alert" className="error">{error}</p>}
    {loading && <p role="status">Loading opportunities…</p>}
    {board && <>
      <div className="kanban" aria-label="Opportunity stages">
        {board.stages.map(stage => {
          const deals = board.data.filter(deal => displayStage(deal.opportunity.stage) === stage)
          const canDrop = stage !== 'Closed Won' && !moving && !loading
          return <section className="kanban-column" key={stage}
            onDragOver={event => { if (canDrop && draggedId) event.preventDefault() }}
            onDrop={event => {
              event.preventDefault()
              const deal = board.data.find(item => item._id === draggedId)
              if (deal && canDrop) move(deal, stage)
              setDraggedId(null)
            }}>
            <h2>{stage} <span className="pill">{deals.length}</span></h2>
            {deals.map(deal => {
              const editable = !stage.startsWith('Closed')
              return <article key={deal._id} className="card deal-card" draggable={editable && !moving && !loading}
                onDragStart={event => { event.dataTransfer.setData('text/plain', deal._id); setDraggedId(deal._id) }}
                onDragEnd={() => setDraggedId(null)}>
                <strong>{deal.opportunity.title}</strong>
                <p>{deal.name}</p>
                <p>{deal.opportunity.value == null ? 'Budget unspecified' : money.format(deal.opportunity.value)}</p>
                {editable && <select value={stage} disabled={moving || loading} aria-label={`Move ${deal.opportunity.title} to stage`}
                  onChange={event => move(deal, event.target.value)}>
                  {board.stages.filter(option => option !== 'Closed Won').map(option => <option key={option}>{option}</option>)}
                </select>}
                {editable && canClose && <button className="secondary" onClick={() => setClosing(deal)}>Complete sale</button>}
              </article>
            })}
          </section>
        })}
      </div>
      <div className="pagination">
        <span>{board.total} opportunities · Page {board.page}</span>
        <button className="secondary" disabled={loading || moving || page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="secondary" disabled={loading || moving || page * board.pageSize >= board.total} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </>}
  </>
}
