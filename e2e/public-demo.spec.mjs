import { test, expect } from '@playwright/test'

test('isolates anonymous demo workspaces and preserves the session on direct refresh', async ({ browser }) => {
  const desktop = await browser.newContext({ viewport: { width: 1360, height: 820 } })
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 } })
  try {
    const first = await desktop.newPage()
    const second = await mobile.newPage()
    const startupRequests = []
    first.on('request', request => {
      if (request.url().endsWith('/auth/refresh')) startupRequests.push('refresh')
    })
    await first.route('**/api/v1/health/ready', async route => {
      startupRequests.push('unavailable')
      await route.fulfill({ status: 503, json: { status: 'unavailable' },
        headers: { 'Access-Control-Allow-Origin': 'http://localhost:5180', 'Access-Control-Allow-Credentials': 'true' } })
    }, { times: 1 })
    await Promise.all([first.goto('/'), second.goto('/pipeline')])
    await expect(first.getByRole('button', { name: 'Explore Live Demo' })).toBeVisible()
    expect(startupRequests).toEqual(['unavailable', 'refresh'])
    const enter = page => page.getByRole('button', { name: 'Explore Live Demo' }).click()
    await enter(first)
    await expect(first.getByRole('heading', { name: 'Sales overview' })).toBeVisible()
    await expect(first.getByText('Demonstration booked revenue')).toBeVisible()
    await enter(second)
    await expect(second.getByRole('heading', { name: 'Sales pipeline', exact: true })).toBeVisible()
    expect((await desktop.cookies()).find(c => c.name === 'nexus-refresh')?.value)
      .not.toBe((await mobile.cookies()).find(c => c.name === 'nexus-refresh')?.value)
    await second.reload()
    await expect(second.getByRole('heading', { name: 'Sales pipeline', exact: true })).toBeVisible()
    await expect(second.getByText('Public demo · Fictional records', { exact: false })).toBeVisible()
  } finally {
    await desktop.close()
    await mobile.close()
  }
})
