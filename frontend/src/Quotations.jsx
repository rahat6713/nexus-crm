import { FileCheck2, Files, Hourglass } from 'lucide-react'
import { Avatar, Status } from './Presentation.jsx'
import { EmptyPanel, MetricStrip } from './WorkspaceVisuals.jsx'
import { useSearchParams } from 'react-router-dom'
import React, { useCallback, useRef, useState } from 'react'
import { api, errorMessage } from './api'
import { RecordPicker } from './Appointments'
import { useRecords } from './pages'
import { ReservationPanel, ReservationSettings } from './Reservations.jsx'
import { GmailDeliveryActions } from './GmailDeliveryActions.jsx'
import { useGmailUpdates } from './useGmailUpdates'
import { calculateQuote } from '../../backend/src/services/quotations.js'

const blankLine = { description: '', price: '', quantity: '1' }
const minor = value => Math.round(Number(value) * 100)
const quoteTime = (value, timezone) => new Intl.DateTimeFormat('en-AE', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: timezone
}).format(new Date(value))

function pricingInput(mode, value) {
  return mode === 'fixed' ? { discountMode: mode, discountMinor: minor(value) }
    : mode === 'target' ? { discountMode: mode, targetTotalMinor: minor(value) }
      : { discountMode: mode, discountBps: minor(value) }
}

function previewQuote(lines, mode, value, taxBps) {
  if (!lines.length || !lines.every(line => Number.isSafeInteger(line.unitPriceMinor) &&
    line.unitPriceMinor >= 0 && line.unitPriceMinor <= 100_000_000_000 && Number.isInteger(line.quantity) &&
    line.quantity >= 1 && line.quantity <= 100) || value === '' || !Number.isFinite(Number(value)) ||
    Number(value) < 0 || (mode === 'percentage' && Number(value) > 100)) return {}
  try { return { amounts: calculateQuote({ lines, ...pricingInput(mode, value), taxBps }) } }
  catch (error) { return { error: error.message } }
}

function DiscountInput({ mode, value, setMode, setValue }) {
  return <div className="form-grid">
    <label>Discount method<select value={mode} onChange={event => {
      setMode(event.target.value)
      setValue(event.target.value === 'target' ? '' : '0')
    }}><option value="percentage">Percentage</option><option value="fixed">Fixed amount</option>
      <option value="target">Exact final price</option></select></label>
    <label>{mode === 'percentage' ? 'Discount (%)' : mode === 'fixed' ? 'Fixed discount' : 'Target final total including tax'}
      <input type="number" required min="0" max={mode === 'percentage' ? '100' : undefined}
        step="0.01" value={value} onChange={event => setValue(event.target.value)} />
    </label>
  </div>
}

function QuoteSettings({ settings, save }) {
  const { defaults } = settings
  return <form className="card" onSubmit={event => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const tax = fields.get('tax')
    save('patch', '/quotations/settings', {
      validityDays: Number(fields.get('days')), ...(tax !== '' ? { taxBps: minor(tax) } : {}),
      paymentTerms: fields.get('paymentTerms'), terms: fields.get('terms')
    })
  }}>
    <h2>Quotation defaults</h2>
    <div className="form-grid">
      <label>Default validity in days<input name="days" type="number" min="1" max="365" required defaultValue={defaults.validityDays} /></label>
      <label>Quotation tax rate (%)<input name="tax" type="number" min="0" max="100" step="0.01"
        defaultValue={defaults.taxBps == null ? '' : defaults.taxBps / 100} placeholder="No tax configured" /></label>
    </div>
    <label>Default payment terms<textarea name="paymentTerms" maxLength={1000} defaultValue={defaults.paymentTerms} /></label>
    <label>Default terms and conditions<textarea name="terms" maxLength={2000} defaultValue={defaults.terms} /></label>
    <button className="primary">Save quotation defaults</button>
  </form>
}

function Draft({ submit, settings }) {
  const [parameters] = useSearchParams()
  const linked = parameters.get('leadId') && parameters.get('enquiryId')
  const [leadId, setLeadId] = useState(parameters.get('leadId') || '')
  const [product, setProduct] = useState(null)
  const [items, setItems] = useState([{ ...blankLine, key: 1 }])
  const [next, setNext] = useState(2)
  const [discount, setDiscount] = useState('0')
  const [discountMode, setDiscountMode] = useState('percentage')
  const [introduction, setIntroduction] = useState('')
  const [assisting, setAssisting] = useState(false)
  const [settingShortlist, setSettingShortlist] = useState(false)
  const [actionError, setActionError] = useState('')
  const [saving, setSaving] = useState(false)
  const [revision, setRevision] = useState(0)
  const association = { leadId, ...(linked ? { enquiryId: linked } : {}) }
  const contextQuery = leadId ? '/quotations/context?' + new URLSearchParams(association) : '/quotations/context'
  const { response, error } = useRecords(contextQuery, revision)
  const context = response?.data
  const { timezone, defaults } = settings
  const validUntil = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(Date.now() + defaults.validityDays * 86400000)).replace(' ', 'T')
  const lines = items.map(item => ({
    description: item.description, unitPriceMinor: minor(item.price), quantity: Number(item.quantity)
  }))
  const { amounts, error: pricingError } = previewQuote(lines, discountMode, discount, defaults.taxBps ?? 0)
  const validAmounts = Boolean(amounts)
  const shortlisted = product && context?.shortlist.includes(product._id)
  function pickListing(listing) {
    setProduct(listing || null)
    setItems(current => current.map((item, index) => index || !listing ? item : {
      ...item, description: (listing.description?.trim() || listing.title).slice(0, 150), price: listing.price ?? ''
    }))
  }
  function editLine(key, field, value) {
    setItems(current => current.map(item => item.key === key ? { ...item, [field]: value } : item))
  }
  async function toggleShortlist() {
    setActionError('')
    setSettingShortlist(true)
    try {
      await api.patch('/quotations/shortlist', { ...association, productId: product._id, shortlisted: !shortlisted })
      setRevision(current => current + 1)
    } catch (failure) { setActionError(errorMessage(failure)) }
    finally { setSettingShortlist(false) }
  }
  async function suggestIntroduction() {
    setActionError('')
    setAssisting(true)
    try {
      const { data } = await api.post('/quotations/introduction', { ...association, productId: product._id })
      setIntroduction(data.data.introduction)
    } catch (failure) { setActionError(errorMessage(failure)) }
    finally { setAssisting(false) }
  }
  async function save(event) {
    event.preventDefault()
    if (!validAmounts) return
    const form = new FormData(event.currentTarget)
    setSaving(true)
    try {
      await submit('post', '/quotations', {
        ...association, opportunityId: context?.opportunityId, productId: product._id, lines,
        validUntilLocal: form.get('validUntil'), ...pricingInput(discountMode, discount), taxBps: defaults.taxBps ?? 0, introduction,
        paymentTerms: form.get('paymentTerms'), terms: form.get('terms')
      })
    } finally { setSaving(false) }
  }
  return <form className="card" onSubmit={save}>
    <h2>Draft quotation</h2>
    <div className="form-grid">
      {linked ? <p>{context?.customer || parameters.get('customer')} · {context?.enquiry || parameters.get('enquiry')}</p>
        : <RecordPicker kind="leads" label="Customer lead" id={leadId} onChange={id => { setLeadId(id); setIntroduction('') }} />}
      <RecordPicker kind="products" label="Listing" id={product?._id || ''} selectedRecord={product} onChange={(_id, listing) => pickListing(listing)} />
    </div>
    {!!context?.products.length && <fieldset className="quote-line">
      <legend>Recommended listings</legend>
      {context.products.map(listing => <div className="record-actions" key={listing._id}>
        <button type="button" className="secondary" aria-pressed={listing._id === product?._id} onClick={() => pickListing(listing)}>{listing.title}</button>
        <small>{[listing.location, listing.price != null && amount(settings, minor(listing.price)), listing.status,
          listing.shortlisted && 'Shortlisted', listing.viewing].filter(Boolean).join(' · ')}</small>
      </div>)}
    </fieldset>}
    {product && <div>
      <p><strong>{product.title}</strong> · {product.reference} · {product.status}{product.location && ' · ' + product.location}</p>
      {product.description && <p>{product.description}</p>}
      {product.price != null && <p>Listing price · {amount(settings, minor(product.price))}</p>}
      {context?.budget != null && <p>Customer budget · {amount(settings, minor(context.budget))}</p>}
      {context?.budget != null && amounts && amounts.total > minor(context.budget) &&
        <p role="status" className="error">The quotation total exceeds the customer’s budget.</p>}
      {context?.budget != null && product.price > context.budget &&
        <p role="status" className="error">The listing price exceeds the customer’s budget.</p>}
      {leadId && context && <button type="button" className="secondary" disabled={settingShortlist} onClick={toggleShortlist}>
        {shortlisted ? 'Remove from shortlist' : 'Shortlist listing'}
      </button>}
    </div>}
    {items.map((item, index) => <fieldset className="quote-line" key={item.key}>
      <legend>Line item {index + 1}</legend>
      <label>Description<input required maxLength={150} value={item.description} onChange={event => editLine(item.key, 'description', event.target.value)} /></label>
      <label>Unit price<input required type="number" min="0" max="1000000000" step="0.01" value={item.price}
        onChange={event => editLine(item.key, 'price', event.target.value)} /></label>
      <label>Quantity<input required type="number" min="1" max="100" value={item.quantity} onChange={event => editLine(item.key, 'quantity', event.target.value)} /></label>
      {items.length > 1 && index > 0 && <button type="button" className="secondary" onClick={() => setItems(items.filter(value => value.key !== item.key))}>Remove line {index + 1}</button>}
    </fieldset>)}
    <button type="button" className="secondary" disabled={items.length === 10} onClick={() => {
      setItems([...items, { ...blankLine, key: next }])
      setNext(next + 1)
    }}>Add line item</button>
    <div className="form-grid quote-fields">
      <DiscountInput mode={discountMode} value={discount} setMode={setDiscountMode} setValue={setDiscount} />
      <label>Valid until ({timezone})<input type="datetime-local" name="validUntil" defaultValue={validUntil} required /></label>
    </div>
    <section aria-label="Quotation totals" aria-live="polite">
      {pricingError && <p className="error" role="alert">{pricingError}</p>}
      <p>{defaults.taxBps == null ? 'No quotation tax configured' : 'Configured tax rate · ' + defaults.taxBps / 100 + '%'}</p>
      {amounts && Object.entries({ Subtotal: amounts.subtotal, Discount: amounts.discount, Tax: amounts.tax, 'Final total': amounts.total })
        .map(([label, value]) => <div className="summary-row" key={label}><span>{label}</span><strong>{amount(settings, value)}</strong></div>)}
    </section>
    <label>Introduction<textarea maxLength={500} value={introduction} onChange={event => setIntroduction(event.target.value)} /></label>
    {context?.aiEnabled && <button type="button" className="secondary generate-action" aria-busy={assisting} disabled={assisting || !product} onClick={suggestIntroduction}>Suggest introduction with AI</button>}
    <label>Payment terms<textarea name="paymentTerms" maxLength={1000} defaultValue={defaults.paymentTerms} /></label>
    <label>Terms and conditions<textarea name="terms" maxLength={2000} defaultValue={defaults.terms} /></label>
    {(actionError || error) && <p className="error" role="alert">{actionError || error}</p>}
    <button className="primary" disabled={saving || !leadId || !product || !validAmounts}>Save draft</button>
  </form>
}

const amount = (quote, minor) => new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency: quote.currency }).format(minor / 100)

function RevisionEditor({ quote, timezone, configuredTax, submit }) {
  const [lines, setLines] = useState(() => quote.lines.map(line => ({
    description: line.description, price: line.unitPriceMinor / 100, quantity: line.quantity
  })))
  const [discountMode, setDiscountMode] = useState(quote.discountMode || 'percentage')
  const [discount, setDiscount] = useState(quote.discountMode === 'fixed' ? quote.discountMinor / 100
    : quote.discountMode === 'target' ? quote.targetTotalMinor / 100 : quote.discountBps / 100)
  const [tax, setTax] = useState(quote.taxBps ?? 0)
  const [busy, setBusy] = useState(false)
  const validity = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(quote.validUntil)).replace(' ', 'T')
  const translated = lines.map(line => ({ description: line.description, unitPriceMinor: minor(line.price), quantity: Number(line.quantity) }))
  const { amounts: totals, error: pricingError } = previewQuote(translated, discountMode, discount, Number(tax))
  const valid = Boolean(totals)
  const previous = quote.versions.find(row => row._id === quote.revisesId)
  const original = quote.versions.find(row => row._id === quote.originalQuotationId)
  const taxes = [...new Set([previous?.taxBps ?? quote.taxBps ?? 0, configuredTax ?? 0, Number(tax)])]
  const edit = (index, property, value) => setLines(current => current.map((line, at) =>
    at === index ? { ...line, [property]: value } : line))
  async function save(event) {
    event.preventDefault()
    if (!valid) return
    const fields = new FormData(event.currentTarget)
    setBusy(true)
    try {
      await submit('patch', '/quotations/' + quote._id + '/revision', {
        lines: translated, ...pricingInput(discountMode, discount), taxBps: Number(tax), validUntilLocal: fields.get('validity'),
        paymentTerms: fields.get('payment'), terms: fields.get('terms'), introduction: fields.get('introduction'),
        updatedAt: quote.updatedAt
      })
    } finally { setBusy(false) }
  }
  return <form className="card" onSubmit={save}>
    <h3>Revise commercial terms</h3>
    <p>{quote.customerName} · {quote.productTitle}{quote.productReference && ' · ' + quote.productReference}</p>
    {original && <p>Original price · {amount(quote, original.amounts.subtotal)}</p>}
    {previous && <p>Previous approved total · {amount(quote, previous.amounts.total)}</p>}
    {quote.counterofferMinor != null && <p>Customer counteroffer · {amount(quote, quote.counterofferMinor)}</p>}
    {lines.map((line, index) => <fieldset key={index} className="quote-line">
      <legend>Line item {index + 1}</legend>
      <label>Description<input required maxLength={150} value={line.description} onChange={event => edit(index, 'description', event.target.value)} /></label>
      <label>Unit price<input required type="number" min="0" max="1000000000" step="0.01" value={line.price} onChange={event => edit(index, 'price', event.target.value)} /></label>
      <label>Quantity<input required type="number" min="1" max="100" value={line.quantity} onChange={event => edit(index, 'quantity', event.target.value)} /></label>
      {lines.length > 1 && <button type="button" className="secondary" onClick={() => setLines(lines.filter((_line, at) => at !== index))}>Remove line</button>}
    </fieldset>)}
    <button type="button" className="secondary" disabled={lines.length >= 10} onClick={() => setLines([...lines, { ...blankLine }])}>Add line item</button>
    <DiscountInput mode={discountMode} value={discount} setMode={setDiscountMode} setValue={setDiscount} />
    {pricingError && <p className="error" role="alert">{pricingError}</p>}
    <label>Tax rate<select value={tax} onChange={event => setTax(event.target.value)}>{taxes.map(value => <option key={value} value={value}>{value / 100}%</option>)}</select></label>
    {totals && <section aria-label="Revision totals" aria-live="polite">
      <p>Revised subtotal · {amount(quote, totals.subtotal)}</p>
      <p>Discount · {amount(quote, totals.discount)}</p>
      {previous && <>
        <p>Additional discount vs. previous version · {amount(quote, totals.discount - previous.amounts.discount)}</p>
        <p>Change from previous approved total · {amount(quote, totals.total - previous.amounts.total)}</p>
      </>}
      <p>Tax · {amount(quote, totals.tax)}</p>
      <p><strong>Revised total · {amount(quote, totals.total)}</strong></p>
    </section>}
    <label>Valid until ({timezone})<input name="validity" type="datetime-local" required defaultValue={validity} /></label>
    <label>Introduction<textarea name="introduction" maxLength={500} defaultValue={quote.introduction} /></label>
    <label>Payment terms<textarea name="payment" maxLength={1000} defaultValue={quote.paymentTerms} /></label>
    <label>Terms and conditions<textarea name="terms" maxLength={2000} defaultValue={quote.terms} /></label>
    <button className="primary" disabled={busy || !valid}>Save revision draft</button>
  </form>
}

function QuoteDetail({ quote, close, gmailLive, timezone, openQuote, submit, canApprove, configuredTax }) {
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  const endpoint = '/quotations/' + quote._id
  const { response, error } = useRecords(endpoint + '/email', revision)
  const details = response?.data
  const [compose, setCompose] = useState(false)
  const [saleDraft, setSaleDraft] = useState(null)
  const [saleIntroduction, setSaleIntroduction] = useState('')
  const [introduction, setIntroduction] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  async function action(method, path, values) {
    setBusy(true)
    setNotice('')
    try {
      const { data } = await api[method](endpoint + path, values, { timeout: 240000 })
      if (values.assist) setIntroduction(data.data.introduction)
      else {
        setCompose(false)
        refresh()
      }
    } catch (failure) { setNotice(errorMessage(failure)) }
    finally { setBusy(false) }
  }
  async function prepareSale() {
    setBusy(true)
    setNotice('')
    try {
      const { data } = await api.get(endpoint + '/sale-confirmation')
      setSaleIntroduction('')
      setSaleDraft(data.data.body)
    } catch (failure) { setNotice(errorMessage(failure)) }
    finally { setBusy(false) }
  }
  async function sendSale(event) {
    event.preventDefault()
    if (!window.confirm('Approve and send this sale confirmation in the existing Gmail conversation?')) return
    setBusy(true)
    setNotice('')
    try {
      await api.post(endpoint + '/sale-confirmation', { approved: true, introduction: saleIntroduction }, { timeout: 240000 })
      setSaleDraft(null)
      refresh()
    } catch (failure) { setNotice(errorMessage(failure)) }
    finally { setBusy(false) }
  }
  async function revise() {
    if (!window.confirm('Create a new draft revision and keep this approved quotation unchanged?')) return
    setBusy(true)
    setNotice('')
    try {
      const { data } = await api.post(endpoint + '/revisions', { approved: true })
      openQuote(data.data._id)
    } catch (failure) { setNotice(errorMessage(failure)) }
    finally { setBusy(false) }
  }
  async function downloadPdf() {
    try {
      const { data } = await api.get(endpoint + '/pdf', { responseType: 'blob' })
      const url = URL.createObjectURL(data)
      const link = document.createElement('a')
      link.href = url
      link.download = quote.reference + '.pdf'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (failure) { setNotice(errorMessage(failure)) }
  }
  return <section className="card print-quote module-panel quotation-detail">
    <div className="heading"><h2>Quotation</h2><div className="record-actions no-print">
      <button className="secondary" onClick={close}>Close details</button>
      <button className="primary" onClick={downloadPdf}>Download quotation PDF</button>
    </div></div>
    <div className="workspace-detail-head"><Avatar name={quote.customerName} /><div>
      <p><strong>{quote.customerName}</strong> · {quote.productTitle}</p>
      <p>Valid until {quoteTime(quote.validUntil, timezone)} ({timezone})</p>
    </div><Status>{quote.displayStatus || quote.status}</Status></div>
    {quote.introduction && <p>{quote.introduction}</p>}
    {details && <p className="muted">{details.filename.replace(/\.pdf$/, '')}</p>}
    <div className="record-actions">
      {quote.canRevise && <button className="secondary" disabled={busy} onClick={revise}>Revise quotation</button>}
      {!quote.opportunityClosedWon && quote.status === 'Draft' && <button className="secondary" onClick={() => submit('patch', endpoint + '/status', { action: 'submit' })}>Submit for approval</button>}
      {!quote.opportunityClosedWon && canApprove && quote.status === 'Pending approval' && <>
        <button className="secondary" onClick={() => submit('patch', endpoint + '/status', { action: 'approve' })}>Approve quotation</button>
        <button className="secondary" onClick={() => submit('patch', endpoint + '/status', { action: 'reject' })}>Reject quotation</button>
      </>}
    </div>
    {quote.acceptance?.messageId && <ReservationPanel quote={quote} key={quote._id} canApprove={canApprove} gmailLive={gmailLive} />}
    {!quote.opportunityClosedWon && quote.revisesId && quote.status === 'Draft' && <RevisionEditor key={quote._id} quote={quote}
      timezone={timezone} configuredTax={configuredTax} submit={submit} />}
    {quote.versions?.length > 1 && <section>
      <h3>Quotation versions</h3>
      {quote.versions.map(row => <p key={row._id}><button className="secondary" disabled={row._id === quote._id} onClick={() => openQuote(row._id)}>
        {row.reference}</button> · {row.displayStatus || row.status} · {amount(quote, row.amounts.total)}
        {row.approvedAt && ' · Approved ' + quoteTime(row.approvedAt, timezone)}</p>)}
    </section>}
    {quote.productReference && <p>{quote.productReference}{quote.productLocation && ' · ' + quote.productLocation}</p>}
    {gmailLive && details && quote.status === 'Approved' && Date.parse(quote.validUntil) > Date.now() &&
      !details.history.length && !details.candidates.length && !details.conflict &&
      <button className="secondary" onClick={() => setCompose(!compose)}>Compose quotation email</button>}
    {compose && details && <form className="card compose-card" onSubmit={event => {
      event.preventDefault()
      if (window.confirm('Send the approved quotation and its PDF to this customer?')) action('post', '/email', { introduction })
    }}>
      <h3>{details.draft.subject}</h3>
      <label>Introductory wording<textarea value={introduction} onChange={event => setIntroduction(event.target.value)} maxLength={500} /></label>
      {details.aiEnabled && <button type="button" className="secondary" disabled={busy} onClick={() =>
        action('post', '/email', { assist: true })}>Suggest wording with AI</button>}
      <p>Attachment · {details.filename}</p>
      <pre className="quotation-email-preview">{details.draft.body.replace('Please review the attached approved quotation.', () => introduction || 'Please review the attached approved quotation.')}</pre>
      <button className="primary" disabled={busy}>Send approved quotation</button>
    </form>}
    {quote.saleCompleted && details && !details.history.some(row => row.eventId?.startsWith('sale-confirmation:')) && !saleDraft &&
      <button className="secondary" disabled={busy} onClick={prepareSale}>Prepare sale confirmation email</button>}
    {saleDraft && <form className="card compose-card" onSubmit={sendSale}>
      <h3>Sale confirmation email</h3>
      <label>Introductory wording<textarea value={saleIntroduction} onChange={event => setSaleIntroduction(event.target.value)} maxLength={500} /></label>
      <pre className="quotation-email-preview">{saleDraft.replace('We are writing to confirm that your sale is complete.', text => saleIntroduction.trim() || text)}</pre>
      <button type="button" className="secondary" disabled={busy} onClick={() => setSaleDraft(null)}>Close draft</button>
      {gmailLive ? <button className="primary" disabled={busy}>Approve and send sale confirmation</button>
        : <p>Gmail sending is unavailable.</p>}
    </form>}
    {details?.conflict && <p role="status">An existing email matches more than one quotation. Review it in Unified Inbox before attempting another send.</p>}
    {!!details?.candidates.length && <div>
      <h3>Existing quotation email</h3>
      {details.candidates.map(row => <p key={row._id}>{row.subject} · {quoteTime(row.createdAt, timezone)}{' '}
        <button className="secondary" disabled={busy} onClick={() => {
          if (window.confirm('Associate this existing email and check its delivery without sending a new email?')) {
            action('patch', '/email-link', { messageId: row._id })
          }
        }}>Associate and verify</button></p>)}
    </div>}
    {!!details?.history.length && <div>
      <h3>Quotation email history</h3>
      {details.history.map(row => <article key={row._id}><p>{row.eventId?.startsWith('sale-confirmation:') && 'Sale confirmation · '}{row.subject} · {quoteTime(row.occurredAt || row.createdAt, timezone)}</p>
        <GmailDeliveryActions message={row} refresh={refresh} /></article>)}
    </div>}
    {(notice || error) && <p role="alert" className="error">{notice || error}</p>}
    <div className="table-wrap"><table><thead><tr><th>Item</th><th>Quantity</th><th>Unit price</th></tr></thead>
      <tbody>{quote.lines.map((item, index) => <tr key={index}><td>{item.description}</td><td>{item.quantity}</td><td>{amount(quote, item.unitPriceMinor)}</td></tr>)}</tbody>
    </table></div>
    {Object.entries(quote.amounts).map(([label, value]) => <div className="summary-row" key={label}><span className="capitalize">{label}</span><strong>{amount(quote, value)}</strong></div>)}
    {quote.paymentTerms && <p>Payment terms — {quote.paymentTerms}</p>}
    {quote.terms && <p>Terms and conditions — {quote.terms}</p>}
  </section>
}

export default function Quotations({ canApprove, canConfigure, timezone }) {
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [parameters, setParameters] = useSearchParams()
  const [creating, setCreating] = useState(() => parameters.has('enquiryId'))
  const refresh = useCallback(() => setRevision(value => value + 1), [])
  useGmailUpdates(refresh)
  const [configuringReservation, setConfiguringReservation] = useState(false)
  const [configuring, setConfiguring] = useState(false)
  const selectedId = parameters.get('quotationId')
  function openQuote(id) { setParameters(current => {
    const next = new URLSearchParams(current)
    if (id) next.set('quotationId', id)
    else next.delete('quotationId')
    next.delete('action')
    return next
  }) }
  const [writeError, setWriteError] = useState('')
  const [working, setWorking] = useState(false)
  const { response, loading, error } = useRecords(`/quotations?page=${page}`, revision)
  const gmailLive = useRecords('/inbox/providers').response?.data.channels.some(channel => channel.channel === 'Email' && channel.live)
  const { response: settingsResponse, error: settingsError } = useRecords('/quotations/settings', revision)
  const retainedSettings = useRef(null)
  if (settingsResponse?.data) retainedSettings.current = settingsResponse.data
  const settings = retainedSettings.current
  const { response: detailResponse, error: detailError } = useRecords(selectedId ? '/quotations/' + selectedId : '/quotations?page=1', revision)
  const retainedDetail = useRef(null)
  if (detailResponse?.data?._id === selectedId && selectedId) retainedDetail.current = detailResponse.data
  const selected = selectedId && retainedDetail.current?._id === selectedId ? retainedDetail.current : null
  async function submit(method, path, values) {
    setWorking(true)
    setWriteError('')
    try {
      await api[method](path, values)
      if (path === '/quotations/settings') setConfiguring(false)
      if (method === 'post') {
        setPage(1)
        setCreating(false)
      }
      setRevision(value => value + 1)
    } catch (failure) { setWriteError(errorMessage(failure)) }
    finally { setWorking(false) }
  }
  return <>
    <div className="heading"><div><h1>Quotations</h1><p>Draft, review and print customer quotations.</p></div>
      <div className="record-actions">
        {canConfigure && <button className="secondary" onClick={() => setConfiguringReservation(!configuringReservation)}>Reservation settings</button>}
        {canConfigure && <button className="secondary" onClick={() => setConfiguring(!configuring)}>{configuring ? 'Close defaults' : 'Quotation defaults'}</button>}
        <button className="primary" onClick={() => setCreating(!creating)}>{creating ? 'Close form' : 'New quotation'}</button>
      </div>
    </div>
    {configuringReservation && <ReservationSettings close={() => setConfiguringReservation(false)} />}
    {configuring && settings && <QuoteSettings settings={settings} save={submit} />}
    {creating && settings && <Draft submit={submit} settings={settings} />}
    {selected && <QuoteDetail key={selected._id} quote={selected} timezone={settings?.timezone || timezone} gmailLive={gmailLive}
      configuredTax={settings?.defaults.taxBps} canApprove={canApprove} submit={submit}
      openQuote={openQuote} close={() => openQuote(null)} />}
    {(error || settingsError || detailError || writeError) && <p role="alert" className="error">{error || settingsError || detailError || writeError}</p>}
    {loading && <p role="status">Loading quotations…</p>}
    {response && <MetricStrip label="Quotation overview" items={[
      ['Quotations', response.total, Files],
      ['Pending approval on this page', response.data.filter(quote => quote.status === 'Pending approval').length, Hourglass],
      ['Accepted on this page', response.data.filter(quote => quote.acceptance?.messageId).length, FileCheck2]
    ]} />}
    {response && <section className="card workspace-register quotation-register">
      {response.data.length ? <div className="table-wrap"><table>
        <thead><tr><th>Customer</th><th>Listing</th><th>Total</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>{response.data.map(quote => {
          const active = Date.parse(quote.validUntil) > Date.now()
          const path = `/quotations/${quote._id}/status`
          return <tr key={quote._id}>
            <td><div className="customer-cell"><Avatar name={quote.customerName} /><strong>{quote.customerName}</strong></div></td><td>{quote.productTitle}</td><td className="workspace-money">{amount(quote, quote.amounts.total)}</td>
            <td><Status>{quote.acceptance?.messageId ? 'Accepted' : active ? quote.status : 'Expired'}</Status></td>
            <td><div className="record-actions">
              <button className="secondary" onClick={() => openQuote(quote._id)}>View details</button>
              {active && quote.status === 'Draft' && <button className="secondary" disabled={working} onClick={() => submit('patch', path, { action: 'submit' })}>Submit</button>}
              {active && canApprove && quote.status === 'Pending approval' && <>
                <button className="secondary" disabled={working} onClick={() => submit('patch', path, { action: 'approve' })}>Approve</button>
                <button className="secondary" disabled={working} onClick={() => submit('patch', path, { action: 'reject' })}>Reject</button>
              </>}
            </div></td>
          </tr>
        })}</tbody>
      </table></div> : <EmptyPanel icon={Files}>No quotations yet.</EmptyPanel>}
      <div className="pagination"><span>{response.total} quotations · Page {response.page}</span>
        <button className="secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</button>
        <button className="secondary" disabled={page * response.pageSize >= response.total} onClick={() => setPage(page + 1)}>Next</button>
      </div>
    </section>}
  </>
}
