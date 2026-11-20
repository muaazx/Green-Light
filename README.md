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

1. In the existing Meta sandbox, whitelist your test phone. Set `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `META_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, and `WHATSAPP_OWNER_ID` on the running backend. Use the sandbox **phone number ID** and the whitelisted owner's international number without the plus sign. Use the same verify token in the backend and Meta. `META_GRAPH_VERSION` is an optional override.
2. Set the Meta callback to the Render service URL plus `/webhooks/whatsapp` and subscribe to the WhatsApp `messages` field. For a local backend, use an HTTPS tunnel to the port shown in the startup log.
3. Send a WhatsApp message from the whitelisted phone to the sandbox sender to open the conversation.
4. In a terminal with `.env` pointed at the running backend's Supabase project, run:

   ```powershell
   npm run whatsapp:review
   ```

   The command saves a fictional quote and queues a review. Allow up to one poll interval for the card to arrive. Tap **Edit** and quote the original card with your replacement text, or tap **Approve** or **Reject**. The synthetic quote is permanently blocked from Gmail delivery. To test the WhatsApp transport alone, use `npm run whatsapp:probe`.

## Live integration phase

Startup connects the workflow to Supabase when its URL and server key are configured. Adding the complete WhatsApp settings activates the review worker. It polls every 30 seconds between cycles. The webhook persists owner actions before acknowledging them and returns a retryable status if persistence fails.

Gmail inbox polling and Gmail and Twilio delivery are disabled in this integration step. If the worker claims a job for a disabled channel, it records a failure without contacting that provider. Use only the Meta sandbox and fictional contacts. Automatic client acknowledgments are disabled until the owner approves exact text and a trigger. Quote and invoice follow-ups, morning briefs, calendar, and LinkedIn publishing and prospecting follow the initial email demo.
