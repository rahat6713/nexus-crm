import React from 'react'

export function Avatar({ name }) {
  const words = (name || '').trim().split(/\s+/).filter(Boolean)
  const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase()
  return <span className="customer-avatar" aria-hidden="true" data-tone={(initials.codePointAt(0) || 0) % 4}>{initials}</span>
}

export function Status({ children }) {
  return <span className="pill status-pill" data-status={children}>{children}</span>
}
