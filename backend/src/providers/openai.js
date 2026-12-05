import { ProviderError, providerJson, requireConfig } from './http.js'

export async function pickListing(env, options, fetcher) {
  requireConfig(env, ['OPENAI_API_KEY', 'OPENAI_MODEL'])
  const candidates = options.map(({ reference, score, price }) => ({ reference, score, price }))
  const response = await providerJson('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: env.OPENAI_MODEL,
      store: false,
      instructions: 'Choose one supplied listing. Prefer the highest relevance score and use price to break ties. Return only a supplied reference.',
      input: JSON.stringify(candidates),
      max_output_tokens: 300,
      text: { format: {
        type: 'json_schema', name: 'listing_choice', strict: true,
        schema: {
          type: 'object', properties: { reference: { type: 'string', enum: candidates.map(item => item.reference) } },
          required: ['reference'], additionalProperties: false
        }
      } }
    })
  }, fetcher)
  const output = response.output?.flatMap(item => item.content || []).find(item => item.type === 'output_text')?.text
  let result
  try { result = JSON.parse(output) } catch { throw new ProviderError('The AI provider returned an invalid recommendation') }
  const selected = options.find(option => option.reference === result?.reference)
  if (!selected) throw new ProviderError('The AI provider returned an unknown listing')
  return selected
}

export async function suggestAppointmentText(env, facts, instructions, fetcher) {
  requireConfig(env, ['OPENAI_API_KEY', 'OPENAI_MODEL'])
  const response = await providerJson('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: env.OPENAI_MODEL, store: false, instructions,
      input: JSON.stringify(facts), max_output_tokens: 350 })
  }, fetcher)
  const text = response.output?.flatMap(item => item.content || []).find(item => item.type === 'output_text')?.text?.trim()
  if (!text || text.length > 4000) throw new ProviderError('The AI provider returned an invalid suggestion')
  return text
}
