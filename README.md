# Nexus CRM

Nexus CRM is a multi-tenant sales and post-sales workspace for UAE real-estate teams, with an automotive pipeline for dealerships. It brings customer enquiries, inventory, viewings, quotations, reservations and support into one record so staff can see the current stage, next action and approval history.

Built with React, Vite, Express, Node.js, MongoDB Atlas, Mongoose, Socket.IO, Zod, Jest and Playwright.

## Portfolio demo

Open the [live Nexus CRM demo](https://nexus-crm-three-delta.vercel.app/) and select **Explore Live Demo** on the sign-in screen. No account or credentials are required. The demo creates a short-lived fictional workspace for your browser. Explore the pipeline, property records and support queue, or simulate an enquiry in Unified Inbox. Demo payments, communications and AI recommendations are simulated. Use example data only. Workspaces expire after 45 minutes.

[Source repository](https://github.com/rahat6713/nexus-crm) · [API readiness](https://nexus-crm-api-eack.onrender.com/health/ready)

![Nexus CRM demo dashboard with fictional leads and demonstration revenue](docs/demo-dashboard.jpg)

## What you can explore

| Area | Capabilities |
| --- | --- |
| Sales | Dashboard, customer and lead records, multiple enquiries per customer, qualification, pipeline and activity history |
| Property and viewing | Catalog, search, recommendations, appointment scheduling, conflict checks, completion feedback and follow-ups |
| Commercial workflow | Quotation calculations, PDF export, revisions, approvals, negotiation, reservation, payment verification, documentation and sale closure |
| Service and communication | Unified Inbox, delivery recovery, support tickets, SLA reminders, escalation and notifications |
| Reporting and settings | Booked and demonstration revenue, CSV export, global search, automation and integration settings |

Gmail OAuth, automatic polling, optional Pub/Sub, threaded replies and attachment handling are implemented for private use. The portfolio demo uses mock communications. Meta WhatsApp and Twilio adapters are implemented for private configuration, with live WhatsApp and calling outside demo verification. Gemini and OpenAI are optional private AI providers. Staff retain control of commitments, approvals and communications.

## Run locally

Use Node.js 20 or later and MongoDB. Transactional workflows require a replica set.

```sh
npm ci
npm run setup:env
npm run seed
npm run dev
```

Open `http://localhost:5173`. Local seed accounts use example domains and the generated `DEMO_PASSWORD` stored locally in the ignored backend environment file. Public demo access uses separate short-lived sessions with no shared password.

- [Architecture and workflow](docs/ARCHITECTURE.md)
- [API, local testing and deployment](docs/DEPLOYMENT.md)
- [Private integrations](docs/INTEGRATIONS.md)
- [Implementation and verification status](docs/IMPLEMENTATION_STATUS.md)

The free hosting target is a portfolio demonstration. Render can sleep when idle, and the first request may take longer. Demo records expire, and a restricted Atlas identity is separate from the private development connection.
