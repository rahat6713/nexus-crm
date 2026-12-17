import axios from 'axios'

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || 'http://localhost:5000/api/v1',
  withCredentials: true,
  timeout: 10000
})
export function setToken(token) {
  if (token) api.defaults.headers.common.Authorization = `Bearer ${token}`
  else delete api.defaults.headers.common.Authorization
}
export async function waitForApi(signal) {
  const publicDemo = import.meta.env.VITE_PUBLIC_DEMO === 'true'
  const deadline = Date.now() + (publicDemo ? 90000 : 15000)
  let timeout = publicDemo ? 40000 : 3000
  for (let delay = 500; ; delay = Math.min(delay * 2, 4000)) {
    try {
      await api.get('/health/ready', { signal, timeout: Math.min(timeout, Math.max(1, deadline - Date.now())) })
      return
    } catch (error) {
      if (signal.aborted || (error.response && ![502, 503, 504].includes(error.response.status)) ||
          Date.now() + delay >= deadline) throw error
    }
    timeout = 5000
    await new Promise(resolve => setTimeout(resolve, delay))
  }
}

let pendingRefresh
export function refreshSession() {
  pendingRefresh ??= api.post('/auth/refresh', undefined, { timeout: import.meta.env.VITE_PUBLIC_DEMO === 'true' ? 100000 : 10000 }).then(({ data }) => {
    setToken(data.data.accessToken)
    return data.data.user
  }).finally(() => { pendingRefresh = undefined })
  return pendingRefresh
}
api.interceptors.response.use(undefined, async error => {
  const request = error.config
  if (!request || error.response?.status !== 401 || ['/health/ready', '/auth/login', '/auth/refresh', '/auth/demo'].includes(request.url) || request.retried) throw error
  request.retried = true
  try {
    await refreshSession()
  } catch (refreshError) {
    if (refreshError.response?.status === 401) window.dispatchEvent(new Event('nexus-session-expired'))
    throw refreshError
  }
  request.headers.Authorization = api.defaults.headers.common.Authorization
  return api(request)
})
export function errorMessage(error) {
  if (error.response?.data?.error) return error.response.data.error
  if (error.code === 'ECONNABORTED') return 'The CRM API did not respond in time. Check before submitting again.'
  if ([502, 503, 504].includes(error.response?.status)) return 'The CRM API is temporarily unavailable. Try again shortly.'
  return 'Unable to reach the CRM API. Try again shortly.'
}
