import React, { lazy, Suspense, useEffect, useState } from 'react'
import { Navigate, NavLink, Route, Routes } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { Activity, Bell, Boxes, Search, ChartNoAxesCombined, LogOut, Menu, Moon, Sun } from 'lucide-react'
import { api, errorMessage, refreshSession, waitForApi, setToken } from './api'
import { Dashboard, Records } from './pages'
import Pipeline from './Pipeline.jsx'
import Appointments from './Appointments.jsx'
import Quotations from './Quotations.jsx'
import Inbox from './Inbox.jsx'
import Assistant from './Assistant.jsx'
import Notifications from './Notifications.jsx'
import Support from './Support.jsx'
import Automation from './Automation.jsx'
import GlobalSearch from './GlobalSearch.jsx'
import Reports from './Reports.jsx'
import LeadDetails from './LeadDetails.jsx'
import LeadCleanup from './LeadCleanup.jsx'
import Integrations from './Integrations.jsx'
import { navigationItems, SidebarNavigation, TopNavigation } from './Navigation.jsx'

const Leads = lazy(() => import('./Leads.jsx'))
const sales = ['organization-admin', 'sales-manager', 'salesperson']

function Login({ onLogin }) {
  const { register, handleSubmit, formState } = useForm()
  const [error, setError] = useState('')
  const [demoPending, setDemoPending] = useState(false)
  const publicDemo = import.meta.env.VITE_PUBLIC_DEMO === 'true'
  async function startDemo() {
    setError('')
    setDemoPending(true)
    try {
      const { data } = await api.post('/auth/demo', {}, { timeout: 100000 })
      setToken(data.data.accessToken)
      onLogin(data.data.user)
    } catch (failure) { setError(errorMessage(failure)) }
    finally { setDemoPending(false) }
  }
  async function submit({ identifier, password }) {
    setError('')
    try {
      const { data } = await api.post('/auth/login', { identifier, password })
      setToken(data.data.accessToken)
      onLogin(data.data.user)
    } catch (failure) { setError(errorMessage(failure)) }
  }
  return <main className="login">
    <section className="login-info"><Brand /><div><Activity size={44} /><h1>Every customer relationship in one place.</h1><p>Sales workspace for real estate and automotive teams.</p></div></section>
    <section className="login-form"><form className="card" onSubmit={handleSubmit(submit)}>
      <h2>Sign in</h2><p className="muted">Enter your organization account details.</p>
      <label>Email or username<input type="text" required autoComplete="username" {...register('identifier')} /></label>
      <label>Password<input type="password" required autoComplete="current-password" {...register('password')} /></label>
      {error && <p role="alert" className="error">{error}</p>}
      <button className="primary" disabled={formState.isSubmitting || demoPending}>{formState.isSubmitting ? 'Signing in…' : 'Sign in'}</button>
      {publicDemo && <>
        <button type="button" className="secondary" disabled={demoPending || formState.isSubmitting} onClick={startDemo}>
          {demoPending ? 'Preparing demo workspace…' : 'Explore Live Demo'}
        </button>
        <small className="muted">Fictional records and simulated communications. The first visit may take a moment.</small>
      </>}
    </form></section>
  </main>
}

const Brand = () => <div className="brand"><span><Boxes size={22} /></span>Nexus CRM</div>

export default function App() {
  const [user, setUser] = useState()
  const [collapsed, setCollapsed] = useState(() => window.matchMedia('(min-width: 761px)').matches)
  const [dark, setDark] = useState(() => localStorage.getItem('nexus-theme') === 'dark')
  const [startupError, setStartupError] = useState(false)
  const [startupAttempt, setStartupAttempt] = useState(0)
  const [logoutError, setLogoutError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    async function restore() {
      try {
        await waitForApi(controller.signal)
        if (controller.signal.aborted) return
        const restored = await refreshSession()
        if (!controller.signal.aborted) setUser(restored)
      } catch (error) {
        if (controller.signal.aborted) return
        if (error.response?.status === 401) setUser(null)
        else setStartupError(true)
      }
    }
    void restore()
    const expired = () => { setToken(); setUser(null) }
    window.addEventListener('nexus-session-expired', expired)
    return () => {
      controller.abort()
      window.removeEventListener('nexus-session-expired', expired)
    }
  }, [startupAttempt])
  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    localStorage.setItem('nexus-theme', dark ? 'dark' : 'light')
  }, [dark])
  async function logout() {
    setLogoutError('')
    try { await api.post('/auth/logout') }
    catch (failure) {
      if (failure.response?.status !== 401) { setLogoutError(errorMessage(failure)); return }
    }
    setToken()
    setUser(null)
  }
  if (user === undefined) return <main className="center">
    {startupError ? <div>
      <p role="alert">The CRM API is unavailable. Try connecting again.</p>
      <button onClick={() => { setStartupError(false); setStartupAttempt(value => value + 1) }}>Retry connection</button>
    </div> : <p role="status">Connecting to Nexus CRM…</p>}
  </main>
  if (!user) return <Login onLogin={setUser} />
  const canSell = sales.includes(user.role)
  const canConfigure = ['organization-admin', 'sales-manager'].includes(user.role)
  const canSupport = canSell || user.role === 'support-agent'
  const inventory = user.organization.industry === 'real-estate' ? 'Properties' : 'Vehicles'
  const navigation = navigationItems({ canSell, canConfigure, canSupport, role: user.role, inventory })
  return <div className={collapsed ? 'shell collapsed' : 'shell'}>
    <header className="masthead">
      <div className="masthead-leading"><button className="icon" aria-label="Toggle sidebar" title="Toggle sidebar" aria-controls="workspace-navigation" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}><Menu size={21} /></button>
        <div className="masthead-identity"><Brand /><span className="masthead-organization" title={user.organization.name}>{user.organization.name}</span></div>
      </div>
      <TopNavigation {...navigation} />
      <div className="profile"><span><i aria-hidden="true" className="profile-avatar">{user.name?.trim().slice(0, 1).toUpperCase()}</i>{user.name}</span>{(canSupport || user.role === 'customer') && <NavLink className="icon" aria-label="Global search" title="Global search" to="/search"><Search size={19} /></NavLink>}{canSupport && <NavLink className="icon" aria-label="Notifications" title="Notifications" to="/notifications"><Bell size={19} /></NavLink>}<button className="icon" aria-label="Toggle theme" title="Toggle theme" onClick={() => setDark(!dark)}>{dark ? <Sun size={19} /> : <Moon size={19} />}</button><button className="icon" aria-label="Sign out" title="Sign out" onClick={logout}><LogOut size={19} /></button></div>
    </header>
    <SidebarNavigation items={[...navigation.primary, ...navigation.secondary]} organization={user.organization.name} />
    <div className="workspace">
      <main className="content">
        {user.demo && <p className="muted" role="status">Public demo · Fictional records, simulated payments, communications and AI</p>}
        {logoutError && <p role="alert" className="error">{logoutError}</p>}
        <Routes>
          <Route path="/" element={canSell ? <Dashboard user={user} icon={ChartNoAxesCombined} /> : <Navigate to="/catalog" replace />} />
          {user.role === 'organization-admin' && <Route path="/leads/cleanup" element={<LeadCleanup />} />}
          {canSell && <Route path="/leads/:id" element={<LeadDetails currency={user.organization.currency} timezone={user.organization.timezone} />} />}
          {canSell && <Route path="/leads" element={<Suspense fallback={<p role="status">Loading leads…</p>}><Leads user={user} canReviewLeads={user.role === 'organization-admin'} /></Suspense>} />}
          {canSell && <Route path="/pipeline" element={<Pipeline currency={user.organization.currency} canClose={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {canSell && <Route path="/appointments" element={<Appointments industry={user.organization.industry} timezone={user.organization.timezone} />} />}
          {canSell && <Route path="/quotations" element={<Quotations timezone={user.organization.timezone} canConfigure={user.role === 'organization-admin'} canApprove={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {canSell && <Route path="/inbox" element={<Inbox canSimulate={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {canSell && <Route path="/assistant" element={<Assistant currency={user.organization.currency} />} />}
          {canSupport && <Route path="/notifications" element={<Notifications timezone={user.organization.timezone} />} />}
          {canConfigure && <Route path="/reports" element={<Reports />} />}
          {user.role === 'organization-admin' && <Route path="/integrations" element={<Integrations />} />}
          {canConfigure && <Route path="/automation" element={<Automation />} />}
          {canSupport && <Route path="/support" element={<Support canManage={user.role !== 'salesperson'} canConfigure={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {(canSupport || user.role === 'customer') && <Route path="/search" element={<GlobalSearch />} />}
          <Route path="/catalog" element={<Records key="products" kind="products" title={inventory} currency={user.organization.currency} inventoryAdmin={user.role === 'organization-admin'} industry={user.organization.industry} canReserve={canSell} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  </div>
}
