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
  if (!request || error.response?.status !== 401 || ['/auth/login', '/auth/refresh', '/auth/demo'].includes(request.url) || request.retried) throw error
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
export const errorMessage = error => error.response?.data?.error || 'Unable to reach the CRM API. Try again shortly.'
