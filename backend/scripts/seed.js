import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { env, validateEnv } from '../src/config/env.js'
import { Organization, User, Product, Lead, Quotation } from '../src/models/index.js'
import { pipelines } from '../src/services/pipeline.js'
import { calculateQuote } from '../src/services/quotations.js'

const organizations = [
  ['abc-properties', 'ABC Properties', 'real-estate', [
    ['Marina View 1 BHK', 'Dubai Marina', 950000], ['Downtown 2 BHK', 'Downtown Dubai', 1850000],
    ['JVC 2 BHK', 'JVC', 850000], ['Family Villa', 'Dubai Hills', 3500000],
    ['Studio Apartment', 'Business Bay', 650000], ['Luxury Villa', 'Palm Jumeirah', 8500000],
    ['Rental Apartment', 'Al Barsha', 85000], ['Commercial Office', 'Business Bay', 1500000]
  ]],
  ['xyz-motors', 'XYZ Motors', 'automotive', [
    ['Toyota Camry', 'New', 95000], ['Nissan Patrol', 'New', 240000], ['Hyundai Tucson', 'New', 110000],
    ['Toyota Corolla', 'New', 75000], ['Kia Sportage', 'New', 105000], ['Toyota Land Cruiser', 'New', 290000],
    ['BMW 5 Series', 'New', 260000], ['Mercedes-Benz C-Class', 'Used', 145000],
    ['Nissan Sunny', 'Used', 38000], ['Tesla Model 3', 'New', 170000]
  ]]
]

try {
  validateEnv()
  if (env.DEMO_MODE !== 'true' || env.NODE_ENV === 'production' || (env.DEMO_PASSWORD || '').length < 16) {
    throw new Error('Demo seeding requires development demo mode and a generated password')
  }
  const target = new URL(env.MONGODB_URI)
  if (target.pathname !== '/nexus_crm') throw new Error('Seed requires the dedicated nexus_crm database')
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)
  if (!local && !process.argv.includes('--allow-remote')) {
    throw new Error('Pass --allow-remote to seed the configured remote nexus_crm database')
  }
  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 })
  await Promise.all([Organization, User, Product, Lead, Quotation].map(model => model.init()))
  const passwordHash = await bcrypt.hash(env.DEMO_PASSWORD, 12)
  for (const [slug, name, industry, inventory] of organizations) {
    const org = await Organization.findOneAndUpdate({ slug }, { $setOnInsert: { slug, name, industry } }, { upsert: true, new: true })
    const employees = [['admin','organization-admin'], ['manager','sales-manager'], ['sales1','salesperson'], ['sales2','salesperson'], ['sales3','salesperson'], ['support','support-agent']]
    const staff = []
    for (const [alias, role] of employees) {
      const email = `${alias}@${slug}.example`
      staff.push(await User.findOneAndUpdate({ organizationId: org.id, email }, {
        $setOnInsert: { name: `${name} ${alias}`, role, passwordHash }
      }, { upsert: true, new: true }))
    }
    for (const [index, [title, detail, price]] of inventory.entries()) {
      const reference = `${industry === 'real-estate' ? 'PROP' : 'AUTO'}-${1001 + index}`
      await Product.updateOne({ organizationId: org.id, reference }, { $setOnInsert: {
        title, price, location: industry === 'real-estate' ? detail : 'Dubai Showroom',
        attributes: industry === 'real-estate' ? { purpose: index === 6 ? 'Rent' : 'Sale' } : { condition: detail },
        description: 'Fictional demonstration listing', published: true, fictional: true
      } }, { upsert: true })
    }
    for (let index = 0; index < 30; index++) {
      const email = `lead-${index + 1}@${slug}.example`
      await Lead.updateOne({ organizationId: org.id, email }, { $setOnInsert: {
        name: `Demo Customer ${index + 1}`, source: ['Website', 'WhatsApp', 'Call', 'Referral'][index % 4],
        status: ['New', 'Assigned', 'Contacted', 'Qualified', 'Lost'][index % 5],
        budget: inventory[index % inventory.length][2], assigneeId: staff[2 + index % 3].id
      } }, { upsert: true })
    }
    const pipeline = pipelines[industry].slice(0, -2)
    for (let index = 0; index < 15; index++) {
      const email = `opportunity-${index + 1}@${slug}.example`
      const listingIndex = index % inventory.length
      const [title, , price] = inventory[listingIndex]
      const lead = await Lead.findOneAndUpdate({ organizationId: org.id, email }, { $setOnInsert: {
        name: `Demo Opportunity Customer ${index + 1}`, source: 'Website', status: 'Converted',
        budget: price, assigneeId: staff[2 + index % 3].id,
        opportunity: { title: `${title} enquiry`, value: price, stage: pipeline[index % pipeline.length], convertedAt: new Date() }
      } }, { upsert: true, new: true })
      if (index >= 8) continue
      const reference = `${industry === 'real-estate' ? 'PROP' : 'AUTO'}-${1001 + listingIndex}`
      const listing = await Product.findOne({ organizationId: org.id, reference })
      const lines = [{ description: listing.title, unitPriceMinor: Math.round(listing.price * 100), quantity: 1 }]
      const discountBps = index % 2 ? 1500 : 500
      const taxBps = 0
      const seedKey = createHash('sha256').update(`nexus-demo:${slug}:quotation:${index}`).digest('hex').slice(0, 24)
      await Quotation.updateOne({ _id: seedKey, organizationId: org.id }, { $setOnInsert: {
        leadId: lead.id, productId: listing.id, customerName: lead.name, productTitle: listing.title,
        currency: org.currency, lines, discountBps, taxBps, amounts: calculateQuote({ lines, discountBps, taxBps }),
        status: ['Draft', 'Pending approval', 'Approved'][index % 3],
        validUntil: new Date(Date.now() + 30 * 86400000), paymentTerms: 'Fictional demo terms'
      } }, { upsert: true })
    }
    console.log(`Seeded ${name}. Sign in as admin@${slug}.example with the DEMO_PASSWORD in backend/.env.`)
  }
} catch (error) {
  console.error(['MongooseServerSelectionError', 'MongoServerError', 'MongoNetworkError'].includes(error.name) ? `MongoDB seed failed (${error.codeName || error.code || error.name}). Check connectivity and database permissions.` : error.message)
  process.exitCode = 1
} finally {
  await mongoose.disconnect()
}
