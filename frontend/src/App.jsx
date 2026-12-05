import React, { useEffect, useState } from 'react'
import { Navigate, NavLink, Route, Routes } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { Activity, Bell, Boxes, CalendarDays, FileText, Inbox as InboxIcon, Sparkles, LifeBuoy, Settings2, Plug, Search, ChartNoAxesCombined, LayoutDashboard, LogOut, Menu, Moon, Sun, Users } from 'lucide-react'
import { api, errorMessage, refreshSession, setToken } from './api'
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

const sales = ['organization-admin', 'sales-manager', 'salesperson']

function Login({ onLogin }) {
  const { register, handleSubmit, formState } = useForm()
  const [error, setError] = useState('')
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
      <button className="primary" disabled={formState.isSubmitting}>{formState.isSubmitting ? 'Signing in…' : 'Sign in'}</button>
    </form></section>
  </main>
}

const Brand = () => <div className="brand"><span><Boxes size={22} /></span>Nexus CRM</div>

export default function App() {
  const [user, setUser] = useState()
  const [collapsed, setCollapsed] = useState(false)
  const [dark, setDark] = useState(() => localStorage.getItem('nexus-theme') === 'dark')
  const [logoutError, setLogoutError] = useState('')
  useEffect(() => {
    refreshSession().then(setUser, () => setUser(null))
    const expired = () => { setToken(); setUser(null) }
    window.addEventListener('nexus-session-expired', expired)
    return () => window.removeEventListener('nexus-session-expired', expired)
  }, [])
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
  if (user === undefined) return <main className="center">Loading Nexus CRM…</main>
  if (!user) return <Login onLogin={setUser} />
  const canSell = sales.includes(user.role)
  const canConfigure = ['organization-admin', 'sales-manager'].includes(user.role)
  const canSupport = canSell || user.role === 'support-agent'
  const inventory = user.organization.industry === 'real-estate' ? 'Properties' : 'Vehicles'
  return <div className={collapsed ? 'shell collapsed' : 'shell'}>
    <aside><Brand /><p className="organization">{user.organization.name}</p>
      <nav>
        {canSell && <><NavLink end to="/"><LayoutDashboard size={19} /><span>Dashboard</span></NavLink><NavLink to="/leads"><Users size={19} /><span>Leads</span></NavLink><NavLink to="/pipeline"><ChartNoAxesCombined size={19} /><span>Sales pipeline</span></NavLink><NavLink to="/appointments"><CalendarDays size={19} /><span>Appointments</span></NavLink><NavLink to="/quotations"><FileText size={19} /><span>Quotations</span></NavLink><NavLink to="/inbox"><InboxIcon size={19} /><span>Unified inbox</span></NavLink><NavLink to="/assistant"><Sparkles size={19} /><span>Sales assistant</span></NavLink></>}
        {canConfigure && <NavLink to="/reports"><ChartNoAxesCombined size={19} /><span>Reports</span></NavLink>}
        {user.role === 'organization-admin' && <NavLink to="/integrations"><Plug size={19} /><span>Integrations</span></NavLink>}
        {canConfigure && <NavLink to="/automation"><Settings2 size={19} /><span>Automation</span></NavLink>}
        {canSupport && <NavLink to="/support"><LifeBuoy size={19} /><span>Customer support</span></NavLink>}
        <NavLink to="/catalog"><Boxes size={19} /><span>{inventory}</span></NavLink>
      </nav>
    </aside>
    <div className="workspace">
      <header>
        <button className="icon" aria-label="Toggle sidebar" onClick={() => setCollapsed(!collapsed)}><Menu size={21} /></button>
        <span className="workspace-label">{user.organization.name}</span>
        <div className="profile"><span>{user.name}</span>{(canSupport || user.role === 'customer') && <NavLink className="icon" aria-label="Global search" to="/search"><Search size={19} /></NavLink>}{canSupport && <NavLink className="icon" aria-label="Notifications" to="/notifications"><Bell size={19} /></NavLink>}<button className="icon" aria-label="Toggle theme" onClick={() => setDark(!dark)}>{dark ? <Sun size={19} /> : <Moon size={19} />}</button><button className="icon" aria-label="Sign out" onClick={logout}><LogOut size={19} /></button></div>
      </header>
      <main className="content">
        {logoutError && <p role="alert" className="error">{logoutError}</p>}
        <Routes>
          <Route path="/" element={canSell ? <Dashboard user={user} icon={ChartNoAxesCombined} /> : <Navigate to="/catalog" replace />} />
          {user.role === 'organization-admin' && <Route path="/leads/cleanup" element={<LeadCleanup />} />}
          {canSell && <Route path="/leads/:id" element={<LeadDetails currency={user.organization.currency} timezone={user.organization.timezone} />} />}
          {canSell && <Route path="/leads" element={<Records key="leads" kind="leads" title="Leads" canReviewLeads={user.role === 'organization-admin'} currency={user.organization.currency} />} />}
          {canSell && <Route path="/pipeline" element={<Pipeline currency={user.organization.currency} canClose={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {canSell && <Route path="/appointments" element={<Appointments industry={user.organization.industry} timezone={user.organization.timezone} />} />}
          {canSell && <Route path="/quotations" element={<Quotations timezone={user.organization.timezone} canConfigure={user.role === 'organization-admin'} canApprove={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {canSell && <Route path="/inbox" element={<Inbox canSimulate={['organization-admin', 'sales-manager'].includes(user.role)} />} />}
          {canSell && <Route path="/assistant" element={<Assistant currency={user.organization.currency} />} />}
          {canSupport && <Route path="/notifications" element={<Notifications />} />}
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
