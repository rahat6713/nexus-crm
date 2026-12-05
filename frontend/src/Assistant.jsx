import React, { useState } from 'react'
import { api, errorMessage } from './api'
import { RecordPicker } from './Appointments'

export default function Assistant({ currency }) {
  const [leadId, setLeadId] = useState('')
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const amount = new Intl.NumberFormat('en-AE', { style: 'currency', currency })
  async function submit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setWorking(true)
    setError('')
    setResult(null)
    try {
      const { data } = await api.post('/assistant/recommendations', { leadId, requirements: form.get('requirements') })
      setResult(data.data)
    } catch (failure) { setError(errorMessage(failure)) }
    finally { setWorking(false) }
  }
  return <>
    <div className="heading"><div><h1>Sales assistant</h1><p>Match available listings and draft a customer reply using your configured provider.</p></div></div>
    <form className="card" onSubmit={submit}>
      <RecordPicker kind="leads" label="Customer lead" id={leadId} onChange={id => { setLeadId(id); setResult(null) }} />
      <label>Additional preferences<textarea name="requirements" maxLength={500} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={!leadId || working}>{working ? 'Looking up inventory…' : 'Suggest listings'}</button>
    </form>
    {result && <section className="card">
      <h2>Suggested listings</h2><p className="muted">{result.provider === 'openai' ? 'OpenAI ranking' : 'Mock ranking'}</p>
      {!result.options.length && <p className="muted">No available listings match the budget.</p>}
      {result.options.map(option => <div className="summary-row" key={option._id}>
        <span>{option.title} · {option.reference} · {option.location}</span>
        <strong>{amount.format(option.price)}{option.attributes?.purpose === 'Rent' && ' / year'}</strong>
      </div>)}
      <h2 className="quote-fields">Reply draft</h2>
      <label>Review or copy the reply<textarea key={result.reply} defaultValue={result.reply} /></label>
    </section>}
  </>
}
