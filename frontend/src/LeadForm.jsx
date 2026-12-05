import React, { useState } from 'react'
import { useForm } from 'react-hook-form'
import { api, errorMessage } from './api'

export default function LeadForm({ onDone }) {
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
