# Architecture and CRM workflow

```mermaid
flowchart LR
    B[Browser] --> V[Vercel · React and Vite]
    V -->|Same-origin REST proxy| R[Render · Express API]
    B -->|Socket.IO invalidations| R
    R --> M[(MongoDB Atlas)]
    R --> W[Background maintenance]
    R --> P[Provider adapters]
    P --> D[Mock communication and AI in demo]
```

The frontend is an npm workspace in `frontend`. The API, Mongoose models, and integrations are in `backend`. `shared` contains logic used by both, including email reply handling and quotation pricing. Backend tests are in `backend/tests`, with Playwright workflows in `e2e`.

Express validates request input with Zod. Short-lived access JWTs stay in memory in the browser. Refresh tokens rotate and are kept in HTTP-only cookies. Organization and role come from the authenticated session, and tenant-scoped queries protect records. Salesperson access is further limited by assignment where applicable. Socket.IO sends change signals to authenticated organization rooms. The client reloads authorized data rather than receiving customer records over the socket.

```mermaid
erDiagram
    ORGANIZATION ||--o{ USER : contains
    USER ||--o{ SESSION : authenticates
    ORGANIZATION ||--o{ PRODUCT : lists
    ORGANIZATION ||--o{ LEAD : owns
    LEAD ||--o{ ENQUIRY : has
    ENQUIRY ||--o| OPPORTUNITY : qualifies_into
    OPPORTUNITY ||--o{ APPOINTMENT : schedules
    OPPORTUNITY ||--o{ QUOTATION : evaluates
    QUOTATION ||--o| RESERVATION : accepted_into
    RESERVATION ||--o{ DOCUMENTATION_FILE : links
    LEAD ||--o{ MESSAGE : communicates
    LEAD ||--o{ SUPPORT_TICKET : requests_help
```

Enquiries, opportunities and their histories are embedded in lead documents. Inventory, appointments, quotation versions, reservations, files, messages and support tickets have separate organization-scoped records. Sales closure records the final amount and updates the held property in a transaction. Background maintenance processes hold expiry, notifications, SLA deadlines and, in private mode, eligible Gmail work.

## Customer lifecycle

1. Staff capture or import an enquiry. Intake can identify an existing customer and link a separate enquiry. A salesperson qualifies it.
2. Staff review available inventory and suggested matches, choose a property and schedule a viewing. A salesperson records completion and follow-up.
3. Staff prepare and approve a quotation. Versions keep their own values, approvals and PDF history. The customer’s reply can inform negotiation or acceptance. A salesperson confirms decisions.
4. An authorized user approves a reservation and verifies applicable payments from company records. Staff map and review documents individually. Final approval and a zero remaining balance are required to complete the sale.
5. The completed sale updates inventory, pipeline and booked revenue. Support tickets retain their own status, SLA and communications without changing the sale.

Automation handles validation, calculations, notifications, synchronization and authorized stage transitions. AI assists with interpretation, matching and drafting. Staff make commercial decisions and approve outbound communications. Payments are tracked through references and verification. The application does not collect funds.
