import React, { useCallback, useEffect, useState } from 'react'
import { ArrowUpRight, BadgeCheck, CircleDollarSign, GripVertical, Layers, Target } from 'lucide-react'
import { Avatar } from './Presentation.jsx'
import { api, errorMessage } from './api'
import { useGmailUpdates } from './useGmailUpdates'
import { useRecords } from './pages'
import './pipeline.css'

function CloseSale({ deal, finish }) {
  const leadId = deal.leadId || deal._id
  const enquiryId = leadId !== deal._id ? deal._id : undefined
  const endpoint = `/sales/${leadId}/complete`
  const [revision, setRevision] = useState(0)
  useGmailUpdates(useCallback(() => setRevision(value => value + 1), []))
  const { response, loading, error } = useRecords(endpoint + (enquiryId ? '?enquiryId=' + enquiryId : ''), revision)
  const details = response?.data
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  async function submit(event) {
    event.preventDefault()
    if (!details?.ready || saving) return
    setSaving(true)
    setFailure('')
    try {
      await api.post(endpoint, { quotationId: details.quotation.id, enquiryId,
        paymentReference: details.paymentReference, documentationReference: details.documentationReference })
      finish(true)
    } catch (error) {
      setFailure(errorMessage(error))
      setRevision(value => value + 1)
    } finally { setSaving(false) }
  }
  return <form className="card pipeline-close-form" onSubmit={submit} aria-busy={loading || saving}>
    <h2>Complete sale for {deal.name}</h2>
    <label>Accepted quotation<input readOnly value={details?.quotation
      ? [details.quotation.property, details.quotation.reference].filter(Boolean).join(' · ') : ''}
      placeholder={loading ? 'Checking…' : 'No eligible quotation'} /></label>
    <label>Confirmed payment reference<input readOnly value={details?.paymentReference || ''} placeholder="Awaiting verification" /></label>
    <label>Completed documentation reference<input readOnly value={details?.documentationReference || ''} placeholder="Awaiting final approval" /></label>
    {details?.remainingMinor > 0 && <p>Outstanding balance · {new Intl.NumberFormat('en-AE', {
      style: 'currency', currencyDisplay: 'code', currency: details.currency || 'AED'
    }).format(details.remainingMinor / 100)}</p>}
    {(error || failure) && <p role="alert" className="error">{error || failure}</p>}
    {!!details?.reasons.length && <ul className="muted" aria-label="Sale prerequisites">
      {details.reasons.map(reason => <li key={reason}>{reason}</li>)}
    </ul>}
    <button className="primary" disabled={saving || !details?.ready}>Confirm sale</button>{' '}
    <button className="secondary" type="button" disabled={saving} onClick={() => finish(false)}>Cancel</button>
  </form>
}

const displayStage = stage => stage === 'Open' ? 'Qualified' : stage

const isOpen = stage => stage !== 'Closed Won' && stage !== 'Closed Lost'
const isAmount = value => Number.isFinite(value) && value >= 0
const opportunityValue = deals => {
  const values = deals.map(deal => deal.opportunity.value).filter(isAmount)
  return { total: values.reduce((sum, value) => sum + value, 0), known: values.length, complete: values.length === deals.length }
}
const stageColors = ['blue', 'violet', 'cyan', 'mint', 'amber', 'purple', 'teal', 'indigo', 'ochre']

function PipelineSummary({ board, money, currency }) {
  const open = board.data.filter(deal => isOpen(displayStage(deal.opportunity.stage)))
  const won = board.data.filter(deal => deal.opportunity.stage === 'Closed Won')
  const closed = board.data.length - open.length
  const value = opportunityValue(open)
  const booked = new Map()
  let verifiedSales = 0
  for (const deal of won) {
    const sale = deal.opportunity.sale
    if (!Number.isSafeInteger(sale?.bookedTotalMinor) || sale.bookedTotalMinor < 0) continue
    const code = sale.currency || currency
    booked.set(code, (booked.get(code) || 0) + sale.bookedTotalMinor)
    verifiedSales++
  }
  const revenue = [...booked].map(([code, minor]) =>
    new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: code }).format(minor / 100)).join(' · ')
  const stats = [
    ['Open pipeline value', value.complete || value.known ? money.format(value.total) : '—',
      value.complete ? 'Open opportunities' : value.known ? 'Known budgets only' : 'Budgets unspecified', CircleDollarSign, 'blue'],
    ['Open opportunities', open.length, 'Across active stages', Layers, 'violet'],
    ['Recorded sale value', revenue || (won.length ? '—' : money.format(0)), verifiedSales < won.length ? 'Some bookings lack recorded amounts' : 'Includes demonstration sales', BadgeCheck, 'mint'],
    ['Win rate', closed ? new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 }).format(won.length / closed) : '—',
      closed ? `${won.length} won of ${closed} closed` : 'Based on closed opportunities', Target, 'amber']
  ]
  return <div className="pipeline-kpis" aria-label={board.total > board.pageSize ? 'Pipeline summary for this page' : 'Pipeline summary'}>
    {stats.map(([label, amount, detail, Icon, tone]) => <section className="card pipeline-kpi" key={label} data-tone={tone}>
      <span className="pipeline-kpi-icon"><Icon size={20} aria-hidden="true" /></span>
      <div><p>{label}</p><strong>{amount}</strong><small>{detail}</small></div>
    </section>)}
  </div>
}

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
  const [overStage, setOverStage] = useState(null)
  const money = new Intl.NumberFormat('en-AE', { currency, style: 'currency', currencyDisplay: 'code', maximumFractionDigits: 0 })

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

  return <div className="pipeline-page">
    <div className="heading pipeline-heading"><div><h1>Sales pipeline</h1>
      <p>{board ? <>{board.total} {board.total === 1 ? 'opportunity' : 'opportunities'}{board.total > board.pageSize && ' · Totals and stage counts for this page'}</> : 'Manage opportunities across your sales stages.'}</p>
    </div></div>
    {closing && <CloseSale key={closing._id} deal={closing} finish={reload => {
      setClosing(null)
      if (reload) setRevision(value => value + 1)
    }} />}
    {error && <p role="alert" className="error">{error}</p>}
    {loading && <p role="status" className="pipeline-loading">Loading opportunities…</p>}
    {board && <>
      <PipelineSummary board={board} money={money} currency={currency} />
      <div className="kanban pipeline-board" role="region" aria-label="Opportunity stages" tabIndex={0} aria-busy={loading || moving}>
        {board.stages.map((stage, index) => {
          const deals = board.data.filter(deal => displayStage(deal.opportunity.stage) === stage)
          const canDrop = stage !== 'Closed Won' && !moving && !loading
          const value = opportunityValue(deals)
          const tone = stage === 'Closed Won' ? 'mint' : stage === 'Closed Lost' ? 'rose' : stageColors[index % stageColors.length]
          return <section className="kanban-column pipeline-column" data-stage={stage} data-tone={tone} key={stage}
            data-drop-ready={canDrop && Boolean(draggedId)} data-drop-over={Boolean(draggedId) && overStage === stage}
            onDragOver={event => {
              if (canDrop && draggedId) { event.preventDefault(); setOverStage(stage) }
            }}
            onDragLeave={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) setOverStage(current => current === stage ? null : current)
            }}
            onDrop={event => {
              event.preventDefault()
              const deal = board.data.find(item => item._id === draggedId)
              if (deal && canDrop) move(deal, stage)
              setDraggedId(null)
              setOverStage(null)
            }}>
            <div className="pipeline-stage-heading">
              <h2>{stage} <span className="pill">{deals.length}</span></h2>
              {deals.length > 0 && <p className="pipeline-stage-value">{value.complete ? money.format(value.total)
                : value.known ? money.format(value.total) + ' known' : 'Budget unspecified'}</p>}
            </div>
            <div className="pipeline-stage-cards">
              {!deals.length && <p className="pipeline-empty-stage">No opportunities in this stage.</p>}
              {deals.map(deal => {
                const editable = !stage.startsWith('Closed')
                return <article key={deal._id} className="card deal-card pipeline-deal" data-dragging={draggedId === deal._id} draggable={editable && !moving && !loading}
                  onDragStart={event => { event.dataTransfer.setData('text/plain', deal._id); setDraggedId(deal._id) }}
                  onDragEnd={() => { setDraggedId(null); setOverStage(null) }}>
                  <div className="pipeline-deal-heading">
                    <Avatar name={deal.name} />
                    <div><strong>{deal.name}</strong><p>{deal.opportunity.title}</p></div>
                    {editable && <GripVertical className="pipeline-grip" aria-hidden="true" size={17} />}
                  </div>
                  <p className="deal-value">{deal.opportunity.value == null ? 'Budget unspecified' : money.format(deal.opportunity.value)}</p>
                  {editable && <div className="pipeline-deal-actions"><select value={stage} disabled={moving || loading} aria-label={`Move ${deal.opportunity.title} to stage`}
                    onChange={event => move(deal, event.target.value)}>
                    {board.stages.filter(option => option !== 'Closed Won').map(option => <option key={option}>{option}</option>)}
                  </select>
                  {canClose && <button className="secondary" onClick={() => setClosing(deal)}>Complete sale <ArrowUpRight size={13} aria-hidden="true" /></button>}
                  </div>}
                </article>
              })}
            </div>
          </section>
        })}
      </div>
      <div className="pagination">
        <span>{board.total} opportunities · Page {board.page}</span>
        <button className="secondary" disabled={loading || moving || page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="secondary" disabled={loading || moving || page * board.pageSize >= board.total} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </>}
  </div>
}
