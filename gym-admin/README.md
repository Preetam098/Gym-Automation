# Gym Admin

An internal MERN dashboard for adding gym clients, saving their Google Workspace links and n8n credential references, and provisioning a separate n8n draft per gym.

## Run locally

Use Node.js 22.12 or later and MongoDB. To start a local MongoDB with Docker:

```sh
docker run -d --name gym-admin-mongo -p 127.0.0.1:27028:27017 -v gym-admin-data:/data/db mongo:8
npm ci
npm run build
npm start
```

Open [Gym Admin](http://127.0.0.1:4173). The default demo mode saves gym records in MongoDB and simulates creating an n8n draft. Demo and connected mode use separate databases by default. If port 27028 already has a running MongoDB from the demo, reuse it or set a different `MONGODB_URI`.

## Connect the existing n8n instance

1. Copy `.env.example` to `.env`. Set `N8N_MODE=connected`, a private `ADMIN_PASSWORD` of at least 16 characters, and `N8N_API_KEY`. If scoped keys are available in n8n, enable `workflow:list`, `workflow:read`, `workflow:create`, and `credential:list`. Keep the key in the server environment.
2. Set `N8N_BASE_URL` to the n8n base URL reachable from Node. With your Mac's SSH tunnel open, this can be `http://127.0.0.1:15678`. `N8N_EDITOR_URL` optionally points the browser to a different base URL. Leave out `/api/v1` in both values.
3. Run `npm start` and sign in with the configured admin account. Keep the panel on loopback or behind HTTPS and private network access. For local frontend development, run `npm run dev` alongside `npm start`.
4. In the gym's Google account, copy the live tracker structure into a fresh workbook. Link that gym's Enquiry and Signup Forms to its own `Enquiries` and `Signups` tabs. Check the headers and use the full Google Forms responder URLs ending in `/viewform`.
5. In n8n, authorize a Google Sheets OAuth2 credential for the gym and set up its SMTP credential. Copy each credential ID from its n8n editor URL along with the display name. Enter references in the panel. OAuth tokens and email passwords stay in n8n's credential store.
6. **Add gym → Save gym → Create n8n draft.** Saving requires the gym name, owner email, Sheet and both Form links. Connected mode requires the Google Sheets reference and, when email is enabled, the sender address and SMTP reference. The workflow is created unpublished with dry run enabled. Email is on by default and WhatsApp is off until configured. The existing gym's Sheet and Form links are blocked from provisioning.
7. Open the new workflow in n8n. Verify its Sheet, Forms, credentials and owner address with a dry run. When ready for production, finish configuration and publish in n8n. Return to the admin panel to refresh its status.

The panel verifies credential IDs, names and types against n8n when saving setup and creating drafts. Test Google access and SMTP in n8n before publishing. First publication happens in n8n. Use **Refresh status** to check the published version. **Published (dry run)** means Sheet writes and emails are disabled. **Published (unverified)** means the panel could not read the published dry-run setting. If n8n confirms a workflow is **Missing**, use **Recreate n8n draft** to make a replacement draft using the gym's setup.

## Notification channels

Use **Channels** on a gym to turn daily owner email and WhatsApp expiry reminders on or off separately. The first successful scan at or after the report hour queues one owner report per day. Verify delivery in the inbox. The scan runs every minute while the workflow is published.

For WhatsApp, create a **WhatsApp API** credential in n8n. Store the Meta token and Business Account ID there. In the panel enter the credential ID and name, the sender’s numeric Phone Number ID, the approved template and its language, and the reminder hour in IST. The membership-expiry template uses two positional body values, member name and expiry date. A reminder is queued two days before expiry for opted-in members. The Notifications tab records accepted, failed or uncertain provider responses. Confirm real delivery with an opted-in test recipient before rollout.

Saving channel settings on an unpublished draft keeps it unpublished. For a published managed workflow the panel applies the settings to its published version, using `workflow:update` and, if necessary, `workflow:activate`. Resolve any outstanding n8n draft edits before updating live channels. The `execution:list` API scope allows the panel to show the latest execution after a status refresh.

## Client intake

Open **Client intake** to add a gym by name and owner email. Contact name, phone, city and notes are optional. Saving adds the gym to **Client gyms** as **Not set up**. If the name and owner email already exist, open the existing record. Use **Complete setup** to add the Sheet, Forms and credentials to that same record when ready.

## Table actions

- **Edit** opens the gym setup and notes.
- **Suspend** records the selected reason and pauses scheduled n8n runs for the managed workflow. Form responses can still arrive and an execution already running may finish.
- **Resume** reactivates the previously published version when applicable. An unpublished workflow stays a draft.
- **Delete** pauses the workflow and archives the gym. Select **Archived** in the status filter to find it and restore it. Restore leaves the gym suspended and preserves its Google data, credentials, and n8n workflow.

For suspension and resume on a real instance, the key also needs the `workflow:deactivate` and `workflow:activate` scopes when scoped keys are available. The panel applies these actions to workflows it provisioned.

## Client billing

Use **Billing** on a gym row to record the monthly fee in INR, the current invoice's due date, and its Paid or Unpaid status. The panel tracks your service fee for the gym, separately from the gym's member payments.

The admin server checks overdue billing once a minute while it is running. An Unpaid invoice becomes overdue after its due date in Asia/Kolkata. The server pauses the gym's managed workflow and marks it **Suspended — Payment overdue**. Paid invoices, invoices due today and gyms without a managed workflow are skipped.

Saving an invoice as **Paid** records the payment and opens next month's invoice as **Unpaid**. The due date advances from the current invoice's due date. A shorter month uses its last day, and later months return to the original billing day.

**Billing → Payment history** shows the billing month, the recorded fee, and when the payment was marked Paid in IST. Fee changes apply to the current invoice and preserve historical amounts. For records created before payment history was added, the previously retained last payment is included.

If automatic overdue suspension paused the gym, payment resumes the previously published workflow version once the next invoice is no longer overdue. A draft returns to draft status. The server retries a failed resume on its minute scan. A manual suspension or archive stays in place.

## Verification

```sh
npm test
TEST_MONGODB_URI=mongodb://127.0.0.1:27028 npm test
```

The first command tests template isolation. The second also runs dummy onboarding with real MongoDB. For a real n8n API integration test, start a **fresh disposable** n8n container on `127.0.0.1:15679` and run `node test/local-n8n.mjs`. The smoke test creates only synthetic credentials and an unpublished workflow in that local fixture. The production server is outside the test path.
