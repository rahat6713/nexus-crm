import React, { useState } from 'react'
import { Sparkles } from 'lucide-react'
import { api, errorMessage } from './api'
import { RecordPicker } from './Appointments'

export default function Assistant({ currency }) {
  const [leadId, setLeadId] = useState('')
  const [enquiries, setEnquiries] = useState([])
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const amount = new Intl.NumberFormat('en-AE', { style: 'currency', currencyDisplay: 'code', currency })
  async function submit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setWorking(true)
    setError('')
    setResult(null)
    try {
      const { data } = await api.post('/assistant/recommendations', {
        leadId, requirements: form.get('requirements'), ...(form.get('enquiryId') ? { enquiryId: form.get('enquiryId') } : {})
      }, { timeout: 30000 })
      setResult(data.data)
    } catch (failure) { setError(errorMessage(failure)) }
    finally { setWorking(false) }
  }
  return <>
    <div className="heading"><div><h1>Sales assistant</h1><p>Match available listings and draft a customer reply using your configured provider.</p></div></div>
    <div className="assistant-workbench"><form className="card workspace-form assistant-preferences" onSubmit={submit}>
      <h2 className="dashboard-panel-title"><span className="assistant-icon"><Sparkles size={17} aria-hidden="true" /></span> Listing preferences</h2>
      <RecordPicker kind="leads" label="Customer lead" id={leadId} onChange={(id, record) => { setLeadId(id); setEnquiries(record?.enquiries || []); setResult(null) }} />
      {enquiries.length > 1 && <label>Enquiry<select name="enquiryId" key={leadId} onChange={() => setResult(null)}>
        <option value="">Use the preferences below</option>
        {enquiries.map(enquiry => <option key={enquiry._id} value={enquiry._id}>{enquiry.title}</option>)}
      </select></label>}
      <label>Additional preferences<textarea name="requirements" maxLength={500} /></label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary generate-action" aria-busy={working} disabled={!leadId || working}><Sparkles aria-hidden="true" size={16} />{working ? 'Looking up inventory…' : 'Suggest listings'}</button>
    </form>
    {result && <div className="assistant-results"><section className="card insight-card assistant-options">
      <h2>Suggested listings</h2><p className="muted">{result.provider === 'gemini' ? 'Gemini ranking' : result.provider === 'openai' ? 'OpenAI ranking' : 'Mock ranking'}</p>
      {!result.options.length && <p className="muted">No available listings match the supplied requirements.</p>}
      {result.options.map(option => <div className="summary-row assistant-listing" key={option._id}>
        <span>{option.title} · {option.reference} · {option.location}
          {!!option.matchNotes?.length && <small className="muted"> · {option.matchNotes.join(' · ')}</small>}</span>
        <strong>{amount.format(option.price)}{option.attributes?.purpose === 'Rent' && ' / year'}</strong>
      </div>)}
      </section><section className="card compose-card assistant-draft"><h2 className="quote-fields">Reply draft</h2>
      <label>Review or copy the reply<textarea key={result.reply} defaultValue={result.reply} /></label>
    </section></div>}</div>
  </>
}
