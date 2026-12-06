# Private integration setup

## Connect live providers

Mock mode is the default. Put credentials in `backend/.env` and restart the API. Set `DEMO_MODE=false` for live operation. Live voice, WhatsApp, OpenAI, and legacy environment-based Gmail are bound to `INTEGRATION_ORG_SLUG`. Gmail OAuth connections are stored per organization. Use a public HTTPS origin for `BACKEND_URL` when registering webhooks.

- **Meta WhatsApp.** Set `WHATSAPP_PROVIDER=meta`, `WHATSAPP_GRAPH_VERSION`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, and `WHATSAPP_VERIFY_TOKEN`. Set `WHATSAPP_BUSINESS_ACCOUNT_ID` to also pin inbound events to that account. Register `/webhooks/whatsapp` with Meta and subscribe to the messages field. The API verifies webhook signatures, captures inbound enquiries, and accepts staff-written replies inside the 24-hour service window. Outbound templates and media processing are pending. [Meta WhatsApp documentation](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview)
- **Gmail.** Use **Integrations → Connect Gmail**. See the Gmail OAuth setup below for the exact callback, environment variables and test steps.
- **Twilio Voice.** Set `TELEPHONY_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER`. Add `TWILIO_SALES_NUMBER` and `TWILIO_SUPPORT_NUMBER` as the department destinations. Point the number’s inbound webhook to `/webhooks/twilio/incoming-call` with POST, and set the status callback to `/webhooks/twilio/call-status`. Copy the public URLs exactly so signature verification matches. Callers press 1 for sales or 2 for support. The CRM records routing outcomes without recording audio. [Twilio webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security)
- **OpenAI.** Set `AI_PROVIDER=openai`, `OPENAI_API_KEY`, and a Responses API model with structured-output support in `OPENAI_MODEL`. The model sees candidate references, match scores, and prices. The server validates the chosen listing and builds the reply from CRM data for staff review. [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)
- **Gemini.** Set `AI_PROVIDER=gemini`, `GEMINI_API_KEY`, and `GEMINI_MODEL=gemini-3.1-flash-lite` in `backend/.env`. Set `GEMINI_ORG_SLUG` to the authorized organization slug. If omitted, it uses `INTEGRATION_ORG_SLUG`. An optional `GEMINI_TIMEOUT_MS` overrides the default per-request timeout. Gemini uses the existing AI actions for staff-reviewed recommendations and drafts. To restore mock AI, set `AI_PROVIDER=mock` and restart the API. [Gemini model documentation](https://ai.google.dev/gemini-api/docs/models/gemini-3.1-flash-lite)

Provider acceptance and delivery are separate inbox statuses. If sending has an ambiguous outcome, the inbox records it as unknown and the same request ID is not automatically resent.

Managers can adjust the appointment reminder window and enable or disable each notification from **Automation**. **Global search** finds tenant-scoped leads, listings, and support tickets subject to the signed-in user’s permissions.

**Reports** gives managers a date-filtered activity summary and a CSV export for lead sources, appointments, mock and live inbox activity, support tickets, and closed sales.


## Gmail OAuth setup

1. In Google Cloud project `<your-google-cloud-project-id>`, configure the Google Auth consent screen. If the OAuth app is in Testing, add the mailbox owner as a test user. Create or select a **Web application** OAuth client.
2. Add the exact Authorized redirect URI `http://localhost:5000/api/integrations/gmail/callback`. This server-side flow does not use Authorized JavaScript origins. For a deployed instance, use its HTTPS backend origin with the same callback path.
3. In the ignored `backend/.env`, set the following values. Keep your existing valid encryption key. Generate one with `openssl rand -hex 32` only if you have not established a key yet. Keep it private and persistent so stored tokens remain decryptable.

```dotenv
FRONTEND_URL=http://localhost:5173
BACKEND_URL=http://localhost:5000
EMAIL_PROVIDER=gmail
DEMO_MODE=false
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GOOGLE_REDIRECT_URI=http://localhost:5000/api/integrations/gmail/callback
ENCRYPTION_KEY=
```

The app requests `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send` with offline consent. Leave `GOOGLE_REFRESH_TOKEN` and `GOOGLE_MAILBOX_ADDRESS` unset for in-app authorization. Existing installations can keep those variables and `INTEGRATION_ORG_SLUG` for the environment-based fallback. Once an administrator explicitly disconnects, the fallback stays disabled for that organization until it is connected again.

Restart the backend, sign in as an organization administrator, and open **Integrations → Connect Gmail**. Confirm both Google permissions. The settings page should display the authorized address. Open **Unified inbox → Sync Gmail**, confirm an inbound test message appears, reply to it, and test an attachment under 5 MiB. Disconnect clears the saved authorization from Nexus CRM. To revoke the grant at Google as well, remove the app in your Google Account settings. Reconnect starts a new consent flow.

### Endpoint reference

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/v1/integrations/gmail/status` | Organization administrator connection status and mailbox |
| POST | `/api/v1/integrations/gmail/connect` | Organization administrator starts connect or reconnect |
| GET | `/api/integrations/gmail/callback` | Google redirects here to complete authorization |
| DELETE | `/api/v1/integrations/gmail/connection` | Organization administrator disconnects the mailbox |
| POST | `/api/v1/inbox/gmail/sync` | Page through recent inbound Gmail messages |
| POST | `/api/v1/inbox/reply` | Send a Gmail reply with JSON or multipart form data with an `attachment` file |
| GET | `/api/v1/inbox/messages/:id/attachments/:part` | Download an attachment from an authorized inbound message |

Gmail supports manual synchronization and background polling, with optional Pub/Sub pull notifications. Run the isolated database tests with `RUN_MONGODB_TESTS=true npm test` and a dedicated `MONGODB_TEST_URI` ending in `/nexus_crm_test`. OAuth provider calls in these tests are mocked. [Google OAuth web server guide](https://developers.google.com/identity/protocols/oauth2/web-server) · [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)

### Gmail filtering and inbox

Open **Integrations → Gmail synchronization** as an organization administrator. Configure the Gmail label, look-back period, keywords, exclusions, and existing-contact matching. The default **Conservative** mode accepts explicitly labeled or already-tracked threads, matches established CRM leads when enabled, and requires both topic evidence and enquiry language before importing an unfamiliar inbound thread. **Review new enquiries** queues unfamiliar candidates for approval. **Label only** requires an existing Gmail label, such as `CRM`. If you choose label-only mode, create and apply the label in Gmail before syncing.

Use **Unified inbox → Sync Gmail** to start from the newest Gmail Inbox and Sent pages. Use **Import older emails** to start an optional historical scan and **Continue older emails** to advance one small batch at a time. The first page also refreshes up to 12 recently tracked threads. The app groups inbound and sent messages by Gmail thread, orders them by Gmail timestamps, and de-duplicates using message IDs. Gmail HTML is never rendered. Messages use plain text or the provider’s text snippet. Choose **Needs Review** to import or ignore uncertain enquiries. Gmail compose targets CRM leads, including converted customers. The reply composer offers two built-in templates and the existing attachment support.

Use **Integrations → Review earlier imports** to preview potentially irrelevant Gmail conversations. Confirm the selected conversations to archive their CRM copies. The server rechecks relevance and preserves approved threads, CRM-sent messages, and contacts with linked appointments, quotations or support tickets. Lead records and Gmail messages are unchanged.

### Automatic Gmail synchronization

Connected Gmail mailboxes are checked every 60 seconds by the backend. OAuth credentials and business relevance settings remain in use. The first run and recovery after an expired Gmail history ID establish a fresh checkpoint. Use the optional historical import to fill gaps in the configured look-back window. Historical imports fetch at most one thread per Gmail label per batch and retry transient reads with exponential backoff. The inbox displays historical progress and errors separately from automatic polling. **Sync Gmail** remains available for a fresh manual scan. **Continue older emails** remains available for manual history pagination.

For faster updates, configure a dedicated Pub/Sub pull subscription. Localhost does not need a public callback or tunnel for this subscription. The existing Gmail OAuth callback remains separate.

1. Open Google Cloud Console for project `<your-google-cloud-project-id>`. In **APIs & Services → Enabled APIs & services**, verify that **Gmail API** and **Cloud Pub/Sub API** are enabled.
2. Go to **Pub/Sub → Topics → Create topic**. Use topic ID `nexus-gmail-events` in the same project as the Gmail OAuth client. In the topic’s **Permissions**, grant **Pub/Sub Publisher** to `gmail-api-push@system.gserviceaccount.com`.
3. Go to **Pub/Sub → Subscriptions → Create subscription**. Use subscription ID `nexus-gmail-local`, select `nexus-gmail-events` as the topic, and choose **Pull** delivery.
4. Grant the backend runtime identity **Pub/Sub Subscriber** on that subscription. For local development, authenticate that identity using Application Default Credentials. For example, run `gcloud auth application-default login` with a Google account that has the subscriber role, or set `GOOGLE_APPLICATION_CREDENTIALS` to an absolute path to an authorized credential file kept outside the repository. These credentials are separate from Gmail OAuth.
5. Add the following to `backend/.env`, then restart the backend.

```dotenv
GOOGLE_PUBSUB_TOPIC=projects/<your-google-cloud-project-id>/topics/nexus-gmail-events
GOOGLE_PUBSUB_SUBSCRIPTION=projects/<your-google-cloud-project-id>/subscriptions/nexus-gmail-local
```

An already-connected mailbox registers a watch automatically. No OAuth reconnection is needed. The backend renews each watch when it is within a day of expiry. It acknowledges Pub/Sub messages after persisting the mailbox wake-up in MongoDB, then processes Gmail History under a MongoDB mailbox lease. Automatic sync status, last success, and errors appear in **Integrations** and **Unified Inbox**. If Pub/Sub fails, the backend keeps polling on its regular schedule. Connection and unread updates use an authenticated Socket.IO event. After disconnect, the mailbox is removed from the sync schedule and its local watch registration is cleared. The old Google watch expires at Google.

To verify, leave the inbox open and send a relevant test email or reply through Gmail. The conversation and its unread count should update when sync completes. Check **Integrations** for the mode and last successful automatic sync. To exercise fallback, unset `GOOGLE_PUBSUB_SUBSCRIPTION` and restart. With a valid Gmail connection, automatic polling should continue. [Gmail push and watch setup](https://developers.google.com/workspace/gmail/api/guides/push) · [Pub/Sub pull API](https://cloud.google.com/pubsub/docs/reference/rest/v1/projects.subscriptions/pull)

### Lead enquiries and cleanup

Open a lead by selecting its name in **Leads**. Qualified Gmail threads can add an enquiry to the existing customer record. Each mailbox and thread produce at most one automatic enquiry. Replies stay with the thread. If a reply changes the buying requirement, edit the enquiry or create a separate one. Qualify and convert an enquiry to give it an independent pipeline card, or create a qualified opportunity directly from the lead. Use the enquiry’s **Schedule appointment** and **Draft quotation** links to associate those records. Internal notes and follow-ups can be linked to an enquiry or kept at lead level.

Lead documents store an array of enquiries, with an independent opportunity and stage history inside each converted enquiry. Older single-opportunity leads continue to use their original data. Appointments and quotations carry an optional enquiry ID.

Organization administrators can open **Leads → Review irrelevant leads**. Select eligible candidates and confirm archival. Candidates come from historical email activity, and the API rechecks for protected activity at confirmation. **Archived leads** lists records that can be restored. This tool does not permanently delete leads or alter Gmail. Restoring a lead leaves any separately archived inbox messages in their existing state.
