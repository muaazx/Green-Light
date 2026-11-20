# Greenline

Greenline is a backend-only demo for Gmail triage, owner approval through a Meta WhatsApp sandbox, and urgent owner SMS. Use fictional contacts and dedicated test accounts.

## Run locally

Install Node.js 24 or newer. The backend has no runtime dependencies. The test suite uses an embedded Postgres engine to exercise both migrations with fictional messages.

```powershell
npm ci
npm test
node src/server.ts
```

Open `http://127.0.0.1:10000/health` to confirm the server is running. The direct Node command skips the local `.env` file. For configured development, copy `.env.example` to `.env` if needed, fill in the relevant values, and run `npm start`. Use the port shown in the startup log. The example local configuration uses port 3000.

## MVP workflow

| Workflow | Input and result | Failure behavior |
|---|---|---|
| Intake and triage | A normalized Gmail message is saved once and classified as `quote`, `urgent`, or `other`. Rules and fixed draft templates keep the demo free of model charges. | An invalid sender cannot become an email recipient. An urgent message with an invalid sender can still queue an owner SMS. Intake errors are reported. |
| Review and reply | The review card displays the full recipient, subject, and draft. Approve queues that exact version as a threaded email reply. Edit accepts a quoted reply with up to 400 characters of replacement body and queues another review. Reject closes the version. | The signed webhook accepts events from the configured owner and sandbox sender. It checks the original review message and ignores duplicates, unrelated replies, and decisions for stale versions. |
| Urgent alert | Urgent triage queues one owner SMS per incoming message. The worker prioritizes it ahead of queued reviews and replies in the poll cycle. | A definitive provider rejection is recorded as failed. An ambiguous or interrupted send is recorded as unknown and requires reconciliation before it can be resent. |

Run `node --test test/workflow.test.ts` for the full simulated demo. It exercises the HTTP webhook, the actual SQL procedures, Gmail MIME generation, and simulated Gmail, WhatsApp, and SMS providers. It requires no provider credentials or network calls outside localhost.

## Connect the separate Supabase project

1. Create a Free project under the separate Greenline Supabase account.
2. Run the [foundation migration](supabase/migrations/202611190001_demo_foundation.sql) and then the [workflow migration](supabase/migrations/202611200001_demo_workflows.sql) in that project's SQL editor. If the foundation is already applied, run only the workflow migration.
3. In the local `.env`, set `SUPABASE_URL` to the project URL and `SUPABASE_SECRET_KEY` to its server secret key. Restart the backend. Keep `.env` out of Git.
4. Check `http://127.0.0.1:3000/ready` for HTTP 200 and `{"supabase":"ok"}`.

## Verify the WhatsApp sandbox

1. In the existing Meta sandbox, whitelist your test phone. Set the four webhook settings and two probe settings shown in [.env.example](.env.example). Use the sandbox **phone number ID** for `WHATSAPP_PHONE_NUMBER_ID` and your international number without the plus sign for `WHATSAPP_OWNER_ID`. Choose a random webhook verify token for Greenline and use the same token in Meta.
2. Restart the app and expose port 3000 through a free HTTPS tunnel. Use the tunnel URL plus `/webhooks/whatsapp` as the sandbox callback and subscribe to the WhatsApp `messages` field.
3. Send a message from your test phone to the Meta test sender to open the conversation. In a second terminal run `npm run whatsapp:probe`.
4. Tap a button and check for `WhatsApp sandbox tap received` in the server terminal. The probe only verifies the connection and the sender check.

## Live integration phase

Live adapters implement `WorkflowProviders` in `src/workflow/workflow.ts`. Pass them to `createBackend` in `src/backend.ts` to activate the inbox poller, the delivery worker, and the approval callback. The default worker interval is 30 seconds between cycles. Provider calls need bounded timeouts. A send error should be reported as a definite rejection only if the provider did not accept the request.

The server starts in foundation mode pending live adapter setup. Run the real Gmail, Meta sandbox, and Twilio free-trial tests before recording the demo. Automatic client acknowledgments are disabled until the owner approves exact text and a trigger. Quote and invoice follow-ups, morning briefs, calendar, and LinkedIn publishing and prospecting follow the initial email demo.
