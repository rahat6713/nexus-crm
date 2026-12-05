import React from 'react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

export default function LeadSourceChart({ sources }) {
  const data = Object.entries(sources).map(([source, count]) => ({ source, count }))
  return <ResponsiveContainer width="100%" height={230}>
    <BarChart data={data}>
      <CartesianGrid vertical={false} stroke="var(--line)" />
      <XAxis dataKey="source" />
      <YAxis allowDecimals={false} />
      <Tooltip />
      <Bar dataKey="count" fill="#7364ed" radius={[5, 5, 0, 0]} />
    </BarChart>
  </ResponsiveContainer>
}
