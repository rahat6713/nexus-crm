import React from 'react'
import './workspace-visuals.css'

export function MetricStrip({ label, items }) {
  return <div className="workspace-metrics" role="group" aria-label={label}>
    {items.map(([name, value, Icon, tone], index) => <div className="card workspace-metric"
      data-tone={tone || ['blue', 'violet', 'mint'][index % 3]} key={name}>
      <span className="workspace-symbol"><Icon size={18} aria-hidden="true" /></span>
      <div><p>{name}</p><strong>{value}</strong></div>
    </div>)}
  </div>
}

export function EmptyPanel({ icon: Icon, children }) {
  return <div className="workspace-empty">
    <span className="workspace-symbol"><Icon size={20} aria-hidden="true" /></span>
    <p className="muted">{children}</p>
  </div>
}
