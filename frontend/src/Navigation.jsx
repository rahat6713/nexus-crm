import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { matchPath, NavLink, useLocation } from 'react-router-dom'
import { Bell, Boxes, CalendarDays, ChartNoAxesCombined, ChevronDown, FileText, Inbox, LayoutDashboard, LifeBuoy, Plug, Search, Settings2, Sparkles, Users } from 'lucide-react'

export function navigationItems({ canSell, canConfigure, canSupport, role, inventory }) {
  const primary = [
    ...(canSell ? [
      { to: '/', label: 'Dashboard', icon: LayoutDashboard },
      { to: '/leads', label: 'Leads', icon: Users },
      { to: '/pipeline', label: 'Sales pipeline', icon: ChartNoAxesCombined },
      { to: '/appointments', label: 'Appointments', icon: CalendarDays },
      { to: '/quotations', label: 'Quotations', icon: FileText },
      { to: '/inbox', label: 'Unified inbox', icon: Inbox }
    ] : []),
    { to: '/catalog', label: inventory, icon: Boxes }
  ]
  const secondary = [
    canSell && { to: '/assistant', label: 'Sales assistant', icon: Sparkles },
    canConfigure && { to: '/reports', label: 'Reports', icon: ChartNoAxesCombined },
    role === 'organization-admin' && { to: '/integrations', label: 'Integrations', icon: Plug },
    canConfigure && { to: '/automation', label: 'Automation', icon: Settings2 },
    canSupport && { to: '/support', label: 'Customer support', icon: LifeBuoy },
    canSupport && { to: '/notifications', label: 'Notifications', icon: Bell },
    (canSupport || role === 'customer') && { to: '/search', label: 'Global search', icon: Search }
  ].filter(Boolean)
  return { primary, secondary }
}

function NavLabel({ item }) {
  const Icon = item.icon
  return <><Icon size={17} aria-hidden="true" /><span>{item.label}</span></>
}

function ModuleLink({ item, className, onClick }) {
  return <NavLink to={item.to} end={item.to === '/'} title={item.label} className={className} onClick={onClick}>
    <NavLabel item={item} />
  </NavLink>
}

export function SidebarNavigation({ items, organization }) {
  const [pointerDismissed, setPointerDismissed] = useState(false)

  return <aside className="rail" id="workspace-navigation" data-pointer-dismissed={pointerDismissed}
    onPointerLeave={() => setPointerDismissed(false)}>
    <p className="organization">{organization}</p>
    <nav aria-label="Main navigation">
      {items.map(item => <ModuleLink item={item} key={item.to} onClick={event => {
        if (event.detail > 0) setPointerDismissed(true)
      }} />)}
    </nav>
  </aside>
}

function MoreLabel() {
  return <>More <ChevronDown size={14} aria-hidden="true" /></>
}

export function TopNavigation({ primary, secondary }) {
  const location = useLocation()
  const nav = useRef(null)
  const measure = useRef(null)
  const trigger = useRef(null)
  const menuId = useId()
  const [visibleCount, setVisibleCount] = useState(0)
  const [open, setOpen] = useState(false)

  useLayoutEffect(() => {
    const container = nav.current
    const ruler = measure.current
    const update = () => {
      const style = getComputedStyle(container)
      const available = container.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
      const gap = parseFloat(style.columnGap) || 0
      const widths = Array.from(ruler.children, node => node.getBoundingClientRect().width)
      const moreWidth = widths.pop()
      if (!secondary.length && widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1) <= available) {
        setVisibleCount(widths.length)
        return
      }
      let used = moreWidth
      let count = 0
      for (const width of widths) {
        if (used + width + gap > available) break
        used += width + gap
        count++
      }
      setVisibleCount(count)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(container)
    observer.observe(ruler)
    return () => observer.disconnect()
  }, [primary, secondary])

  useEffect(() => { setOpen(false) }, [location.key])
  useEffect(() => {
    if (!open) return
    const dismissOutside = event => {
      if (!nav.current?.contains(event.target)) setOpen(false)
    }
    const dismissOnEscape = event => {
      if (event.key !== 'Escape') return
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('focusin', dismissOutside)
    document.addEventListener('keydown', dismissOnEscape)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('focusin', dismissOutside)
      document.removeEventListener('keydown', dismissOnEscape)
    }
  }, [open])

  const overflow = [...primary.slice(visibleCount), ...secondary]
  const active = overflow.find(item => matchPath({ path: item.to, end: item.to === '/' }, location.pathname))

  return <nav className="top-nav" aria-label="Top navigation" ref={nav}>
    <div className="nav-measure" aria-hidden="true"><div className="nav-ruler" ref={measure}>
      {primary.map(item => <span className="nav-pill" key={item.to}><NavLabel item={item} /></span>)}
      <span className="nav-pill"><MoreLabel /></span>
    </div></div>
    <div className="nav-strip">
      {visibleCount > 0 && <div className="nav-primary">
        {primary.slice(0, visibleCount).map(item => <ModuleLink key={item.to} item={item} className="nav-pill" />)}
      </div>}
      {overflow.length > 0 && <>
        <button type="button" ref={trigger} className={active ? 'nav-pill more-trigger active' : 'nav-pill more-trigger'}
          aria-expanded={open} aria-controls={menuId} title={active ? 'More · ' + active.label : 'More modules'}
          aria-label={active ? 'More, current module: ' + active.label : 'More'} onClick={() => setOpen(!open)}>
          <MoreLabel />
        </button>
        <div id={menuId} hidden={!open} className="nav-overflow">
          {overflow.map(item => <ModuleLink key={item.to} item={item} onClick={() => setOpen(false)} />)}
        </div>
      </>}
    </div>
  </nav>
}
