import * as openai from './openai.js'
import { geminiChoice, geminiSuggestion } from './gemini.js'

export const liveAiProvider = provider => provider === 'openai' || provider === 'gemini'

export function aiEnabled(env, org) {
  const slug = env.AI_PROVIDER === 'gemini' ? env.GEMINI_ORG_SLUG || env.INTEGRATION_ORG_SLUG : env.INTEGRATION_ORG_SLUG
  return Boolean(org && liveAiProvider(env.AI_PROVIDER) && env.DEMO_MODE !== 'true' && slug && slug === org.slug)
}

export async function pickListing(env, options, fetcher) {
  if (env.AI_PROVIDER !== 'gemini') return openai.pickListing(env, options, fetcher)
  const candidates = options.map(({ reference, score, price }, index) => ({
    id: String(index), score, price, reference
  }))
  const choice = await geminiChoice(env, candidates, 'Choose the best available listing by relevance score and price using its supplied id.', candidates.map(item => item.id), fetcher)
  return options[Number(choice)]
}

export function suggestAppointmentText(env, facts, instructions, fetcher) {
  return env.AI_PROVIDER === 'gemini' ? geminiSuggestion(env, facts, instructions, fetcher)
    : openai.suggestAppointmentText(env, facts, instructions, fetcher)
}

export function chooseAiText(env, facts, instructions, options, fetcher) {
  return env.AI_PROVIDER === 'gemini' ? geminiChoice(env, facts, instructions, options, fetcher)
    : openai.suggestAppointmentText(env, facts, instructions, fetcher)
}
