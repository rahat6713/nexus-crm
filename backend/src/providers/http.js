export class ProviderError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

export const requestTimeout = (value, fallback) => /^\d+$/.test(value || '')
  ? Math.min(60_000, Math.max(1000, Number(value))) : fallback

export async function providerJson(url, options = {}, fetcher = fetch, timeoutMs = 8000) {
  try {
    const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) {
      const error = new ProviderError('The provider rejected the request')
      error.providerStatus = response.status
      const seconds = Number(response.headers.get('Retry-After'))
      if (seconds > 0) error.retryAfterMs = Math.min(seconds * 1000, 30000)
      throw error
    }
    return await response.json()
  } catch (error) {
    if (error instanceof ProviderError) throw error
    throw providerNetworkError(error)
  }
}

export function requireConfig(env, keys) {
  if (keys.some(key => !env[key]?.trim())) throw new ProviderError('Provider configuration is incomplete', 503)
}

export function providerNetworkError(error) {
  const failure = new ProviderError('The provider response could not be confirmed')
  const code = error.cause?.code || error.code
  failure.providerFailure = error.name === 'TimeoutError' || error.name === 'AbortError' ? 'timeout'
    : typeof code === 'string' && /^(?:E[A-Z0-9_]+|UND_ERR_[A-Z0-9_]+)$/.test(code) ? code
    : error instanceof SyntaxError ? 'invalid JSON' : 'network error'
  return failure
}
