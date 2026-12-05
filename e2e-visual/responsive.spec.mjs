import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { expect, test } from '@playwright/test'
import bcrypt from 'bcryptjs'
import mongoose from 'mongoose'
import { Lead, Message, Organization, Product, Session, SupportTicket, User } from '../backend/src/models/index.js'

const widths = [320, 375, 430, 768, 1024, 1280, 1440, 1920]

test('all CRM routes stay within the viewport and key workflows retain visible controls', async ({ page }, testInfo) => {
  test.setTimeout(150000)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await mongoose.connect(process.env.NEXUS_E2E_URI)
  const slug = randomBytes(8).toString('hex')
  const password = randomBytes(16).toString('hex')
  const organization = await Organization.create({ slug, name: 'Marina Property Group', industry: 'real-estate' })
  const tenant = { organizationId: organization._id }
  try {
    const user = await User.create({ ...tenant, email: slug + '@example.test', name: 'Amira Hassan', role: 'organization-admin',
      passwordHash: await bcrypt.hash(password, 4) })
    const lead = await Lead.create({ ...tenant, name: 'Samira Rahman', email: 'samira@example.test', source: 'Email', status: 'Converted', budget: 1800000,
      enquiries: [{ title: 'Dubai Marina apartment enquiry', status: 'Converted', location: 'Dubai Marina',
        budget: 1800000, bedrooms: 2, opportunity: { stage: 'Qualified', title: 'Dubai Marina apartment enquiry', value: 1800000 } }] })
    await Product.create({ ...tenant, title: 'Marina Heights', price: 1750000, reference: 'MAR-002', location: 'Dubai Marina', published: true })
    await Message.create({ ...tenant, leadId: lead._id, direction: 'Inbound', channel: 'Email', eventId: 'test-message',
      subject: 'Dubai Marina enquiry', body: 'I’m looking for a two-bedroom apartment near the marina.', simulated: true })
    const ticket = await SupportTicket.create({ ...tenant, reference: 'SUP-TEST', leadId: lead._id, customerName: lead.name,
      subject: 'Handover scheduling question', description: 'Customer requested an update.', status: 'Open' })

    const assertViewport = async (width, screen) => {
      await page.setViewportSize({ width, height: 980 })
      const size = await page.evaluate(() => {
        const available = document.documentElement.clientWidth
        const used = document.documentElement.scrollWidth
        const overflowing = used <= available + 1 ? [] : [...document.querySelectorAll('body *')]
          .filter(element => !element.closest('[aria-hidden=true]') && element.getBoundingClientRect().right > available + 1).slice(0, 10)
          .map(element => element.tagName + '.' + (element.getAttribute('class') || ''))
        return { available, used, overflowing }
      })
      expect(size.used, `${screen} at ${width}px ${size.overflowing.join(", ")}`).toBeLessThanOrEqual(size.available + 1)
    }
    const capture = async (screen, screenWidths = widths) => {
      for (const width of screenWidths) {
        await assertViewport(width, screen)
        if ([375, 1440].includes(width)) {
          await page.mouse.move(width - 20, 10)
          if (width === 1440 && screen !== 'login') {
            const sidebar = page.locator('.rail')
            await expect(sidebar).toHaveCSS('width', '70px')
            const sidebarBounds = await sidebar.boundingBox()
            const iconBounds = await sidebar.locator('nav a svg').first().boundingBox()
            expect(iconBounds.x).toBeGreaterThan(sidebarBounds.x)
            expect(iconBounds.x + iconBounds.width).toBeLessThan(sidebarBounds.x + sidebarBounds.width)
          }
          await page.screenshot({ path: testInfo.outputPath(`${screen}-${width}.png`), fullPage: true, animations: 'disabled' })
        }
      }
    }
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
    await capture('login')
    await page.getByLabel('Email').fill(user.email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('heading', { name: 'Sales overview' })).toBeVisible()

    await expect(page.getByText('Total leads', { exact: true })).toBeVisible()
    await expect(page.getByText('Total listings')).toBeVisible()
    await expect(page.getByText('Booked revenue', { exact: true })).not.toHaveCSS('color', 'rgb(255, 255, 255)')
    await capture('dashboard')
    const rail = page.locator('.rail')
    const main = page.locator('.workspace')
    const position = await main.boundingBox()
    await expect(rail).toHaveCSS('width', '70px')
    await rail.getByRole('link', { name: 'Appointments' }).hover()
    await expect(rail).toHaveCSS('width', '207px')
    expect((await main.boundingBox()).x).toBe(position.x)
    await page.setViewportSize({ width: 1440, height: 980 })
    await page.screenshot({ path: testInfo.outputPath('rail-expanded-1440.png'), fullPage: true })
    await page.getByRole('heading', { name: 'Sales overview' }).hover()
    await expect(rail).toHaveCSS('width', '70px')
    const screens = [
      ['Leads', 'Leads', 'leads'], [lead.name, lead.name, 'lead-detail'], ['Leads', 'Leads', 'leads'],
      ['Review irrelevant leads', 'Review irrelevant leads', 'lead-cleanup'], ['Sales pipeline', 'Sales pipeline', 'pipeline'],
      ['Appointments', 'Appointments', 'appointments'], ['Quotations', 'Quotations', 'quotations'],
      ['Unified inbox', 'Unified inbox', 'inbox'], ['Sales assistant', 'Sales assistant', 'assistant'],
      ['Reports', 'Activity report', 'reports'], ['Integrations', 'Integrations', 'integrations'],
      ['Automation', 'Automation', 'automation'], ['Customer support', 'Customer support', 'support'],
      [ticket.subject, ticket.reference + ' · ' + ticket.subject, 'support-detail'],
      ['Properties', 'Properties', 'properties'], ['Notifications', 'Notifications', 'notifications'],
      ['Global search', 'Global search', 'search']
    ]
    const visit = async name => {
      const sidebarLink = page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name, exact: true })
      if (await sidebarLink.count()) await sidebarLink.click()
      else await page.getByRole('main').getByRole('link', { name, exact: true }).click()
    }
    for (const [link, title, screen] of screens) {
      await visit(link)
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible()
      await capture(screen)
    }

    await visit('Unified inbox')
    await page.getByRole('button', { name: /Dubai Marina enquiry/ }).click()
    await expect(page.getByText('I’m looking for a two-bedroom apartment near the marina.').last()).toBeVisible()
    await capture('conversation', [375, 1440])
    await page.getByRole('button', { name: 'Log mock reply' }).click()
    await expect(page.getByRole('button', { name: 'Save mock reply' })).toBeVisible()
    await capture('reply-composer', [375, 1440])
    await visit('Sales assistant')
    await page.getByLabel('Customer lead', { exact: true }).selectOption({ label: lead.name + ' · ' + lead.email })
    await page.getByRole('button', { name: 'Suggest listings' }).click()
    await expect(page.getByRole('heading', { name: 'Reply draft' })).toBeVisible()
    await capture('assistant-draft', [375, 1440])
    await visit('Appointments')
    await page.getByRole('button', { name: 'New appointment' }).click()
    await expect(page.getByRole('button', { name: 'Save appointment' })).toBeVisible()
    await capture('appointment-form', [375, 1440])
    await visit('Quotations')
    await page.getByRole('button', { name: 'New quotation' }).click()
    await expect(page.getByLabel('Unit price').first()).toBeVisible()
    await capture('quotation-form', [375, 1440])

    await page.setViewportSize({ width: 1920, height: 980 })
    const top = page.getByRole('navigation', { name: 'Top navigation' })
    const sidebar = page.getByRole('navigation', { name: 'Main navigation' })
    const navLink = (area, name) => area.getByRole('link', { name, exact: true })
    const expectSelected = async name => {
      await expect(navLink(sidebar, name)).toHaveAttribute('aria-current', 'page')
      await expect(navLink(top, name)).toHaveAttribute('aria-current', 'page')
    }
    for (const label of ['Dashboard', 'Leads', 'Sales pipeline', 'Appointments', 'Quotations', 'Unified inbox', 'Properties']) {
      await expect(navLink(top, label)).toBeVisible()
      await expect(navLink(sidebar, label)).toBeVisible()
    }
    await navLink(top, 'Leads').click()
    await expectSelected('Leads')
    await page.getByRole('main').getByRole('link', { name: lead.name, exact: true }).click()
    await expectSelected('Leads')
    await navLink(sidebar, 'Properties').click()
    await expectSelected('Properties')
    await page.goBack()
    await expectSelected('Leads')
    await page.goForward()
    await expectSelected('Properties')
    await page.goto('/leads/' + lead.id)
    await expectSelected('Leads')
    await page.reload()
    await expectSelected('Leads')
    await navLink(sidebar, 'Reports').click()
    const more = top.getByRole('button', { name: /^More/ })
    await expect(more).toHaveClass(/active/)
    await expect(more).toHaveAccessibleName('More, current module: Reports')
    await more.click()
    await expectSelected('Reports')
    await navLink(top, 'Customer support').click()
    await expect(navLink(sidebar, 'Customer support')).toHaveAttribute('aria-current', 'page')
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    await page.setViewportSize({ width: 320, height: 980 })
    await more.click()
    await navLink(top, 'Properties').click()
    await expect(more).toHaveAccessibleName('More, current module: Properties')
    await more.click()
    await expect(navLink(top, 'Properties')).toHaveAttribute('aria-current', 'page')
    await page.keyboard.press('Escape')
    await expect(more).toBeFocused()
    await expect(more).toHaveAttribute('aria-expanded', 'false')

    await page.setViewportSize({ width: 1440, height: 980 })
    await navLink(sidebar, 'Leads').click()
    await expect(page.getByRole('row').filter({ hasText: lead.name })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Lead filters' }).getByRole('button', { name: 'Converted 1', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Budget' }).click()
    await expect(page.getByRole('columnheader', { name: 'Budget' })).toHaveAttribute('aria-sort', 'ascending')
    await page.getByRole('columnheader', { name: 'Budget' }).getByRole('button').click()
    await expect(page.getByRole('columnheader', { name: 'Budget' })).toHaveAttribute('aria-sort', 'descending')
    await page.getByRole('checkbox', { name: 'Select all leads on this page' }).check()
    await expect(page.getByText('1 selected')).toBeVisible()
    const downloaded = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export selected' }).click()
    const download = await downloaded
    expect(await readFile(await download.path(), 'utf8')).toContain(lead.email)
    await page.getByRole('button', { name: 'Clear selection' }).click()
    await expect(page.getByText('1 selected')).toBeHidden()
    await page.getByRole('row').filter({ hasText: lead.name }).getByRole('cell', { name: 'Converted', exact: true }).click()
    const drawer = page.getByRole('dialog', { name: 'Lead quick view' })
    await expect(drawer.getByText('Dubai Marina apartment enquiry')).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('lead-quick-view-1440.png'), fullPage: true })
    await page.keyboard.press('Escape')
    await expect(drawer).toBeHidden()
    await page.getByRole('textbox', { name: 'Search leads' }).fill('unmatched lead')
    await expect(page.getByRole('heading', { name: 'No matching leads' })).toBeVisible()
    await page.getByRole('region', { name: 'Lead filters' }).getByRole('button', { name: 'Clear filters' }).click()
    await page.getByRole('button', { name: 'Grid view' }).click()
    await expect(page.locator('.lead-tile').filter({ hasText: lead.name })).toBeVisible()
    await capture('lead-grid', [375, 1440])
    await page.reload()
    await expect(page.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Table view' }).click()

    await Lead.insertMany(Array.from({ length: 21 }, (_, index) => ({
      ...tenant, name: 'Website lead ' + (index + 1), source: 'Website', status: 'New'
    })))
    await page.reload()
    await expect(page.getByText('22 of 22 leads', { exact: true })).toBeVisible()
    await page.getByLabel('Source', { exact: true }).selectOption('Website')
    await expect(page.getByText('21 of 22 leads', { exact: true })).toBeVisible()
    await page.getByRole('checkbox', { name: 'Select all leads on this page' }).check()
    await expect(page.getByText('20 selected', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Select all 21 matching' }).click()
    await expect(page.getByText('21 selected', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(page.getByText('Page 2 of 2', { exact: false })).toBeVisible()
    const filteredDownload = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    const filteredCsv = await readFile(await (await filteredDownload).path(), 'utf8')
    expect(filteredCsv).toContain('Website lead 21')
    expect(filteredCsv).not.toContain(lead.email)

    await page.setViewportSize({ width: 375, height: 980 })
    const toggle = page.getByRole('button', { name: 'Toggle sidebar' })
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
    await toggle.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveCSS('outline-style', 'solid')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeHidden()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible()
  } finally {
    const users = await User.distinct('_id', tenant)
    await Promise.all([Session.deleteMany({ userId: { $in: users } }), Lead.deleteMany(tenant), Product.deleteMany(tenant),
      Message.deleteMany(tenant), SupportTicket.deleteMany(tenant), User.deleteMany(tenant), Organization.deleteOne({ _id: organization._id })])
    await mongoose.disconnect()
  }
})

test('navigation visibility follows the signed-in role', async ({ browser, baseURL }) => {
  await mongoose.connect(process.env.NEXUS_E2E_URI)
  const slug = randomBytes(8).toString('hex')
  const password = randomBytes(16).toString('hex')
  const passwordHash = await bcrypt.hash(password, 4)
  const organization = await Organization.create({ slug, name: 'Navigation permissions', industry: 'real-estate' })
  const tenant = { organizationId: organization._id }
  try {
    for (const [role, visible, hidden] of [
      ['customer', ['Properties', 'Global search'], ['Dashboard', 'Leads', 'Notifications', 'Customer support', 'Reports', 'Integrations']],
      ['support-agent', ['Properties', 'Global search', 'Notifications', 'Customer support'], ['Dashboard', 'Leads', 'Reports', 'Integrations']],
      ['salesperson', ['Dashboard', 'Leads', 'Unified inbox', 'Properties', 'Customer support'], ['Reports', 'Automation', 'Integrations']],
      ['sales-manager', ['Dashboard', 'Leads', 'Properties', 'Reports', 'Automation'], ['Integrations']]
    ]) {
      const context = await browser.newContext({ baseURL, viewport: { width: 1920, height: 980 } })
      try {
        const email = slug + '-' + role + '@example.test'
        await User.create({ ...tenant, name: role, email, role, passwordHash })
        const page = await context.newPage()
        await page.goto('/')
        await page.getByLabel('Email').fill(email)
        await page.getByLabel('Password').fill(password)
        await page.getByRole('button', { name: 'Sign in' }).click()
        const sidebar = page.getByRole('navigation', { name: 'Main navigation' })
        const top = page.getByRole('navigation', { name: 'Top navigation' })
        await top.getByRole('button', { name: /^More/ }).click()
        for (const nav of [sidebar, top]) {
          for (const name of visible) await expect(nav.getByRole('link', { name, exact: true })).toBeVisible()
          for (const name of hidden) await expect(nav.getByRole('link', { name, exact: true })).toHaveCount(0)
        }
      } finally {
        await context.close()
      }
    }
  } finally {
    const users = await User.distinct('_id', tenant)
    await Session.deleteMany({ userId: { $in: users } })
    await User.deleteMany(tenant)
    await Organization.deleteOne({ _id: organization._id })
    await mongoose.disconnect()
  }
})
