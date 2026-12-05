import React, { useId, useSyncExternalStore } from 'react'
import { Bar, BarChart, CartesianGrid, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

const motion = typeof window === 'undefined' ? null : window.matchMedia('(prefers-reduced-motion: reduce)')
const subscribe = listener => {
  motion?.addEventListener('change', listener)
  return () => motion?.removeEventListener('change', listener)
}
const reduceMotion = () => motion?.matches ?? true

export default function LeadSourceChart({ sources }) {
  const gradient = useId()
  const activeGradient = useId()
  const reduced = useSyncExternalStore(subscribe, reduceMotion, () => true)
  const data = Object.entries(sources).map(([source, count]) => ({ source, count }))
  return <div className="source-chart">
    <ResponsiveContainer width="100%" height="100%" minWidth={0}>
      <BarChart data={data} margin={{ top: 10, right: 10, bottom: 16 }}>
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#52c2e9" /><stop offset="100%" stopColor="#217dc7" />
          </linearGradient>
          <linearGradient id={activeGradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#169cbf" /><stop offset="100%" stopColor="#174fa6" />
          </linearGradient>
        </defs>
        <CartesianGrid vertical={false} stroke="var(--line)" strokeDasharray="3 5" />
        <XAxis dataKey="source" axisLine={false} tickLine={false} tickMargin={10} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
        <YAxis allowDecimals={false} axisLine={false} tickLine={false} width={33} tick={{ fill: 'var(--muted)', fontSize: 12 }} />
        <Tooltip cursor={{ fill: 'var(--soft)', radius: 10 }} contentStyle={{ background: 'var(--surface)', borderColor: 'var(--line)', borderRadius: 12 }} itemStyle={{ color: 'var(--ink)' }} />
        <Bar dataKey="count" name="Leads" fill={`url(#${gradient})`} activeBar={{ fill: `url(#${activeGradient})` }}
          radius={[11, 11, 3, 3]} maxBarSize={48} isAnimationActive={!reduced} animationDuration={500} />
      </BarChart>
    </ResponsiveContainer>
  </div>
}

const inventoryColors = ['#1488c5', '#8e6cd2', '#229482', '#bc7217', '#af4870']

export function InventoryRing({ rows }) {
  const total = rows.reduce((sum, row) => sum + row.count, 0)
  return <div className="inventory-chart-layout">
    <div className="inventory-ring">
      <div aria-hidden="true">
        <ResponsiveContainer width="100%" height={126}>
          <PieChart>
            <Pie data={rows} dataKey="count" nameKey="_id" innerRadius={43} outerRadius={57}
              stroke="var(--surface)" strokeWidth={2} isAnimationActive={false}>
              {rows.map((row, index) => <Cell key={row._id} fill={inventoryColors[index % inventoryColors.length]} />)}
            </Pie>
          </PieChart>
        </ResponsiveContainer>
      </div>
      <div className="inventory-total"><strong>{total}</strong><small>Total listings</small></div>
    </div>
    <ul className="inventory-legend">
      {rows.map((row, index) => <li key={row._id}>
        <span className="inventory-key" aria-hidden="true" style={{ backgroundColor: inventoryColors[index % inventoryColors.length] }} />
        <span>{row._id}</span><strong>{row.count}</strong>
      </li>)}
    </ul>
  </div>
}
