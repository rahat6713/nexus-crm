# API, verification and hosting

The API prefix is `/api/v1`. Requests use a bearer access token except sign-in, session refresh and health checks. Organization IDs are derived from the session.

| Surface | Representative routes |
| --- | --- |
| Session | `POST /auth/login`, `/auth/demo`, `/auth/refresh`, `/auth/logout` |
| Sales | `GET /dashboard`, `/leads`, `/pipeline`, `/products` |
| Viewings and quotes | `/appointments`, `/quotations`, `/quotations/:id/pdf` |
| Reservation and closure | `/quotations/:id/reservation`, `/quotations/:id/reservation/documentation`, `/sales/:id/complete` |
| Communication and operations | `/inbox/conversations`, `/support`, `/notifications`, `/reports/activity`, `/search`, `/automation`, `/assistant/recommendations` |

## Local checks

```sh
npm test
npm run build
```

Run database-backed tests with `RUN_MONGODB_TESTS=true`, `RUN_TRANSACTION_TESTS=true` and a disposable replica-set URI in `MONGODB_TEST_URI`. Use the dedicated `nexus_crm_test` database. For browser checks set `NEXUS_E2E_URI` to the same kind of disposable database and run `npm run test:e2e`. Playwright uses mocked providers. Set `NEXUS_BROWSER_PATH` to use an installed Chromium executable.

## Verified public deployment

- [Frontend on Vercel Hobby](https://nexuscrm-demo.vercel.app/)
- [Backend readiness on Render Free](https://nexus-crm-api-eack.onrender.com/health/ready)
- [Public source and CI](https://github.com/rahat6713/nexus-crm)

Each visitor receives a fictional sales-manager workspace and a 45-minute maximum session. A rotating HTTP-only refresh cookie stays first-party through the Vercel API rewrite. The API limits login bursts, active workspaces, writes and attachments. The dedicated Atlas M0 project allows only the Render service’s verified egress ranges. The Atlas runtime identity has read/write access to the demo database on that cluster only. Public AI recommendations use the mock provider, with zero requests to paid or live models.

## Deployment sources

Vercel is connected to `rahat6713/nexus-crm`, with `main` as the production branch and the repository root as the build directory. Its production settings use the public proxy path, Render Socket.IO origin and public demo flag. The frontend origin on Render is `https://nexuscrm-demo.vercel.app`. It controls CORS, Socket.IO, and demo sign-in. Vercel routes the former public domain to the new domain with a permanent redirect that preserves paths and query strings.

Vercel automatically built and promoted GitHub `main` to the public production domain. The backend-only verification commit `70e83b2` also reached **Ready** on Vercel from Git.

Render uses the GitHub App connection for `rahat6713/nexus-crm`, tracks `main`, and is set to **On Commit**. The service builds from the repository root with no included or ignored path filters. The earlier missed deployments occurred while the Render GitHub App was authorized for another repository only. Repository access now includes Nexus CRM.

Verify a release by matching the same commit SHA in [Render Events](https://dashboard.render.com/web/srv-dcagt4h7lnhs73bgjm8g/events), [Vercel Deployments](https://vercel.com/rahat-1733/nexus-crm/deployments), and [GitHub Actions](https://github.com/rahat6713/nexus-crm/actions/workflows/ci.yml?query=branch%3Amain). Render should show a Git-triggered deployment in **Live**, Vercel a Git-triggered production deployment in **Ready** assigned to the public domain, and CI a successful run. Confirm the [backend readiness endpoint](https://nexus-crm-api-eack.onrender.com/health/ready) returns HTTP 200 with `status: ready`.

## Reproducing the public demo

- Build the Vite frontend from the repository root with `npm ci` and `npm run build`. Publish `frontend/dist`. The Vercel API rewrite keeps the refresh cookie first-party; the browser uses the Render HTTPS origin for Socket.IO.
- Run the API on Render using `npm ci` and `npm run start -w backend`. Use `/health/ready` as the readiness check. Render supplies `PORT`; the API handles shutdown signals.
- Use `NODE_ENV=production`, `PUBLIC_DEMO=true`, `DEMO_MODE=true`, all four mock provider settings, a restricted `MONGODB_URI` for `nexus_crm_demo`, fresh distinct JWT secrets, and the actual HTTPS frontend and backend origins. Keep all provider credentials unset. See the example files for accepted variables.
- Allowlist only existing approved addresses and the selected Render region’s published egress ranges in Atlas. The database user has access only to the demo database. Never copy the private database or local environment file.
- Use a Vercel Hobby project, Render Free web service and Atlas M0. Background schedules run only while Render is awake. On startup, expired demonstration workspaces are eligible for cleanup.

After deployment, check health, direct-route navigation, fresh-browser demo sign-in, isolation between two sessions, mocked communications, and the absence of private data. Do not register public Gmail, Meta or Twilio webhooks.
