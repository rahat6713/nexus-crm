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

- [Frontend on Vercel Hobby](https://nexus-crm-three-delta.vercel.app/)
- [Backend readiness on Render Free](https://nexus-crm-api-eack.onrender.com/health/ready)
- [Public source and CI](https://github.com/rahat6713/nexus-crm)

Each visitor receives a fictional sales-manager workspace and a 45-minute maximum session. A rotating HTTP-only refresh cookie stays first-party through the Vercel API rewrite. The API limits login bursts, active workspaces, writes and attachments. The dedicated Atlas M0 project allows only the Render service’s verified egress ranges. The Atlas runtime identity has read/write access to the demo database on that cluster only. Public AI recommendations use the mock provider, with zero requests to paid or live models.

## Deployment sources

Vercel is connected to `rahat6713/nexus-crm`, with `main` as the production branch and the repository root as the build directory. Its production settings use the public proxy path, Render Socket.IO origin and public demo flag.

Vercel automatically built and promoted GitHub `main` to the public production domain. The backend-only verification commit `70e83b2` also reached **Ready** on Vercel from Git.

Render reports `rahat6713/nexus-crm`, branch `main`, the repository root as its build directory, and Auto-Deploy set to **On Commit**. Its service API did not expose include or ignore path rules. A push that changed only a comment in `backend/src/app.js` (`70e83b2`) produced no Render deploy or skip event during verification. Render continued serving the API-triggered deployment of `89f67d8`, and its readiness endpoint returned HTTP 200 with `status: ready`.

Render automatic deployment remains unverified. Check **Settings → Build & Deploy → Build Filters** for rules covering `backend/src/app.js`, then check the existing Render GitHub App's repository access and the service's Git credentials. If those settings already cover this repository and path, provide Render support with the service ID and commit SHA to trace receipt of the GitHub push event.

## Reproducing the public demo

- Build the Vite frontend from the repository root with `npm ci` and `npm run build`. Publish `frontend/dist`. The Vercel API rewrite keeps the refresh cookie first-party; the browser uses the Render HTTPS origin for Socket.IO.
- Run the API on Render using `npm ci` and `npm run start -w backend`. Use `/health/ready` as the readiness check. Render supplies `PORT`; the API handles shutdown signals.
- Use `NODE_ENV=production`, `PUBLIC_DEMO=true`, `DEMO_MODE=true`, all four mock provider settings, a restricted `MONGODB_URI` for `nexus_crm_demo`, fresh distinct JWT secrets, and the actual HTTPS frontend and backend origins. Keep all provider credentials unset. See the example files for accepted variables.
- Allowlist only existing approved addresses and the selected Render region’s published egress ranges in Atlas. The database user has access only to the demo database. Never copy the private database or local environment file.
- Use a Vercel Hobby project, Render Free web service and Atlas M0. Background schedules run only while Render is awake. On startup, expired demonstration workspaces are eligible for cleanup.

After deployment, check health, direct-route navigation, fresh-browser demo sign-in, isolation between two sessions, mocked communications, and the absence of private data. Do not register public Gmail, Meta or Twilio webhooks.
