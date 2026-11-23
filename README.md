# Quick Desk

Quick Desk is a backend-only demo for Gmail triage, owner approval through a Meta WhatsApp sandbox, and urgent owner SMS. Use fictional contacts and dedicated test accounts.

## Run locally

Install Node.js 24 or newer. Express renders the dashboard on the server. The test suite uses an embedded Postgres engine to exercise workflow migrations with fictional messages.

```powershell
npm ci
npm test
node src/server.ts
```

Open `http://127.0.0.1:10000/health` to confirm the server is running. The direct Node command skips the local `.env` file. For configured development, copy `.env.example` to `.env` if needed, fill in the relevant values, and run `npm start`. Use the port shown in the startup log. The example local configuration uses port 3000.

## MVP workflow

| Workflow | Input and result | Failure behavior |
|---|---|---|
| Intake and triage | A normalized Gmail message is saved once and classified as `quote`, `urgent`, or `other`. The configured model can classify it and draft a reply in French or English. | Local urgency rules cannot be downgraded by the model. Provider failures use bilingual templates. An urgent email with an invalid sender can still queue an owner alert. |
| Review and reply | Approve queues the exact reviewed version. Edit queues a WhatsApp prompt and opens the draft for replacement text of up to 400 characters. The owner can quote the card or prompt, or send a plain message. The replacement is copied into a new version for fresh approval. Reject closes the draft. | The signed webhook checks the sandbox phone number ID and owner. It rejects duplicate revisions, unrelated quoted replies, and decisions for stale versions. |
| Urgent alert | Urgent triage queues one owner SMS per incoming message. The worker prioritizes it ahead of queued reviews and replies in the poll cycle. | A definitive provider rejection is recorded as failed. An ambiguous or interrupted send is recorded as unknown and requires reconciliation before it can be resent. |

Run `node --test test/workflow.test.ts` for the full simulated demo. It exercises the HTTP webhook, the actual SQL procedures, Gmail MIME generation, and simulated Gmail, WhatsApp, and SMS providers. It requires no provider credentials or network calls outside localhost.

## Connect the separate Supabase project

1. Create a Free project under the separate Quick Desk Supabase account.
2. Apply pending migrations in filename order in that project's SQL editor. For a project with the foundation and workflow migrations already applied, run only [the edit prompt migration](supabase/migrations/202611200002_whatsapp_edit_prompts.sql).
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

   The command saves a fictional quote and queues a review. Allow up to one poll interval for the card to arrive. Tap **Edit**, wait for the confirmation, then send your replacement text. A plain message targets the most recent Edit tap. To edit a specific awaiting draft, swipe-reply to its original card or prompt. The worker wakes after a recorded owner action to send the prompt or **Draft v2**. The synthetic quote is blocked from Gmail delivery. To test the WhatsApp transport alone, use `npm run whatsapp:probe`.

   Filter Render Logs for `whatsapp.webhook`. Each delivery logs the signature result and request ID. Message entries show the masked sender, match result, event type, recognized Quick Desk button ID or text length, and action such as `awaiting_edit` or `revision_queued`. Logs omit tokens, signatures, full phone numbers, and message text.

## WhatsApp Utility templates

Apply [the WhatsApp template migration](supabase/migrations/202611230003_whatsapp_templates.sql) before deploying the worker. The recipient's most recent signed WhatsApp message opens the free-form window for 23 hours and 50 minutes. Outside this window, or after Meta rejects a rich message with code 131047, the worker sends the corresponding approved Utility template. A delayed duplicate webhook does not reopen the window.

Create the templates on the WhatsApp Business Account that owns the sending number. The names below and the default locale (`fr`) can be overridden with the matching variables in `.env.example`. Configure the body variables in this order and use Meta **Quick Reply** buttons for the listed actions.

| Template | Positional body variables | Quick Reply labels |
| --- | --- | --- |
| `greenline_new_email` | Sender, subject, summary | Voir le brouillon, Ignorer |
| `greenline_urgent_alert` | Sender, urgency label, summary | Voir l’urgence |
| `greenline_schedule_brief` | Date, summary | Voir l’agenda |
| `greenline_job_reminder` | Minutes, title, location | OK, bien reçu |
| `greenline_pending_reminder` | Count, short preview | Voir les brouillons, Tout ignorer |
| `greenline_connection_alert` | Integration, reconnection reason/link | — |

A template button opens a fresh reply window and may bring back the review card. Email delivery and LinkedIn publication still require approval on the corresponding interactive card. Use fictional customer details and the allowlisted sandbox recipient when testing. A sandbox or sender without the approved templates can reject closed-window sends.

## WhatsApp conversational assistant

Apply [the chat migration](supabase/migrations/202611230004_whatsapp_chat.sql) and configure the existing Gemini API key. The signed owner webhook queues conversational text for the worker. Quick Desk keeps the latest ten conversational turns as context and uses the connected Google and Supabase records to answer in French or English. It can show review cards, send the schedule brief, or discard all pending drafts when explicitly asked. Email and LinkedIn publishing still require review-card approval.

Use `post:` or `linkedin:` for a new LinkedIn draft, or send media. During an active edit, the revision flow takes priority. Owner chat text and assistant replies are persisted in Supabase, and relevant history and requested live tool results are sent to Gemini.

## Gmail connection

Open `/dashboard` and sign in with `GMAIL_OWNER_PASSWORD`. The dashboard uses an eight-hour session cookie and exposes Gmail Connect, Reconnect, and Disconnect controls. Apply the Supabase migrations in order. Disconnect disables the selected integration and clears and revokes the shared credentials when neither Gmail nor Calendar is connected.

## Google Calendar morning brief

Apply [the Calendar migration](supabase/migrations/202611220003_calendar.sql), enable the Google Calendar API and its read-only scope on the existing OAuth app, then choose **Connect Calendar** in `/dashboard`. Use the same configured Google test account. Calendar and Gmail share an encrypted grant with independent connection controls.

With WhatsApp sending configured, the worker sends one brief per local date starting at `MORNING_BRIEF_HOUR` (default `7`) in `MORNING_BRIEF_TIMEZONE` (default `Europe/Paris`). `CALENDAR_MIN_BUFFER_MINUTES` defaults to `30`, and `MORNING_BRIEF_LANGUAGE` accepts `fr` (default) or `en`. Use **Send Brief Now** or text `agenda` or `brief` from the owner number for an immediate copy. During a draft edit, unquoted owner text is treated as replacement text. The worker reserves a daily date before sending to prevent duplicates after restarts. If WhatsApp fails after reservation, use **Send Brief Now** to resend manually.

## Operations alerts

Apply the [operations alert migration](supabase/migrations/202611230001_operations_alerts.sql) and [pending draft cleanup](supabase/migrations/202611230002_pending_draft_cleanup.sql). The **Alert preferences** controls on the WhatsApp card cover appointment reminders, pending approvals, the end-of-day recap, and urgent SMS. Reminders default to 45 minutes before a timed appointment. Approval reminders group drafts aged 2–24 hours into at most one message per local day. The recap defaults to 19:00 in `MORNING_BRIEF_TIMEZONE`. Owner-facing messages use `MORNING_BRIEF_LANGUAGE`. Text `clear`, `vider`, or `tout ignorer` outside an active edit to dismiss pending email and LinkedIn drafts. Text `help`, `aide`, or `?` for shortcuts. For a Gmail edit, paste the replacement or begin an instruction with `Edit:` when Gemini is configured.

LinkedIn expiry and Google credential failures alert once per affected connection. A definite WhatsApp rejection can fall back to SMS if enabled. The worker reserves each proactive notification in Supabase before sending. This prevents duplicate sends after restarts and means an uncertain delivery is not retried automatically.

Apply [the Gmail connection migration](supabase/migrations/202611210001_gmail_connection.sql) before enabling Gmail. Enable the Gmail API for a Google OAuth web application, register the exact HTTPS `GOOGLE_REDIRECT_URI` ending in `/oauth/google/callback`, and add the test mailbox to the consent screen's test users if the app is in Testing.

Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GMAIL_ACCOUNT_EMAIL`, and a strong `GMAIL_OWNER_PASSWORD`. Open `/oauth/google/start` and sign in with username `greenline` and that password, then grant the requested Gmail permissions using the configured test mailbox. The same credentials protect `/oauth/google/status`. OAuth tokens are encrypted in Supabase using a key derived from the Google client secret. Reconnect after changing that secret.

With WhatsApp configured, the worker polls unread Primary Inbox mail. It filters automation, security and billing messages before Gemini, and queues review only for actionable messages with a usable draft and at least 0.75 confidence. An urgent emergency can queue an SMS without a draft. Apply [the Gmail intent migration](supabase/migrations/202611220006_gmail_intent.sql) and set `GEMINI_API_KEY` for live Gmail review. Skips stay unread and their message IDs and reasons are recorded to prevent repeated triage. Unavailable or malformed Gemini output never produces a generic reply. WhatsApp cards show the classifier’s reason in the configured morning-brief language.

Approval sends the reviewed reply on the original Gmail thread. The sender, matching thread ID, and original Message-ID are required for threaded delivery. Delivery timeouts remain unresolved for manual reconciliation to avoid duplicate sends.

The Gmail poller checks up to five unread Primary Inbox messages per tick. It uses a two-minute overlap in the Gmail query and discards messages whose Gmail timestamp predates the connection cutoff. The [poll-window migration](supabase/migrations/202611210002_gmail_poll_window.sql) initializes that cutoff for existing connections. Reauthorizing resets it, while token refresh preserves it. Filtered automated messages stay unread and their IDs are recorded by mailbox.

Quick Desk queues an owner-only WhatsApp receipt after Gmail confirms a reply, a reply definitively fails, or a draft is rejected. A fresh tap on an already approved or rejected draft reports its recorded decision. Applying the [receipt migration](supabase/migrations/202611210003_whatsapp_owner_receipts.sql) enables these messages.

## Drafting provider

| Setting | Default or behavior |
|---|---|
| `LLM_PROVIDER` | Blank selects `gemini` with `GEMINI_API_KEY`, `anthropic` with only `ANTHROPIC_API_KEY`, or `stub` with neither. Set it explicitly to choose a provider. |
| `GEMINI_API_KEY` | Required for Gemini. |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` |
| `GEMINI_FALLBACK_MODEL` | `gemini-4-hydrogen`. Attempted once after HTTP 429 or 5xx. |
| `ANTHROPIC_API_KEY` | Required for Anthropic. |
| `ANTHROPIC_MODEL` | `claude-sonnet-4-5` |

The live provider receives a bounded subject and body for classification and initial drafting. Use only fictional messages for the demo. The adapter accepts a validated JSON response, with an eight-second deadline per request. Invalid output, timeouts, and other provider errors use deterministic French or English templates. Owner edits store the replacement text as written and do not call the model. A live key must have access to the configured model IDs.

## Live integration phase

Startup connects the workflow to Supabase when its URL and server key are configured. Adding the complete WhatsApp settings activates the review worker. It polls every 30 seconds between cycles. The webhook persists owner actions before acknowledging them and returns a retryable status if persistence fails.

Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `URGENT_ALERT_PHONE_NUMBER` to enable urgent SMS. Supply `TWILIO_FROM_NUMBER` or `TWILIO_MESSAGING_SERVICE_SID`. When both are set, Quick Desk uses the Messaging Service. Use E.164 format for phone numbers. Apply the [SMS context migration](supabase/migrations/202611220001_urgent_sms_context.sql) for customer and subject details in the alert.

Quick Desk records the Twilio message SID when Twilio accepts an SMS. Ambiguous sends remain unresolved to prevent duplicate alerts. Use the Meta sandbox and fictional contacts. Automatic client acknowledgments are disabled until the owner approves exact text and a trigger.
## WhatsApp and urgent SMS recipients

Use **Connect Number**, **Change Number**, or **Disconnect** on the **WhatsApp & Urgent SMS** card to manage the owner’s recipients. Enter the country code with a leading `+`. The WhatsApp number also receives urgent SMS unless you enter a separate SMS number. Apply [the owner recipients migration](supabase/migrations/202611220004_owner_recipients.sql) before deploying these controls.

Until the first save or disconnect, Quick Desk uses `WHATSAPP_OWNER_ID` (or `ALLOWED_SENDER_PHONE`) and `URGENT_ALERT_PHONE_NUMBER` as fallbacks. Meta and Twilio credentials and sender settings still come from Render. Set optional `WHATSAPP_DISPLAY_PHONE` to the **business sender’s** international number to show **Open WhatsApp & Say Hi**. For the demo, add the linked recipient to the Meta sandbox allowlist and have them message the business number to open the 24-hour messaging window. Twilio trial accounts may also require verification of the SMS recipient.

## Public legal pages

`/privacy` and `/terms` are public and default to French. Add `?lang=en` for the English versions. Use the public privacy URL in OAuth app settings.

Set `LEGAL_ENTITY_NAME`, `LEGAL_ENTITY_ADDRESS`, and `LEGAL_CONTACT_EMAIL` to the verified operator details before public or client use. Demo defaults are Quick Desk, France, and the connected Gmail address or `privacy@greenline.app`. The fallback address is displayed publicly. `LEGAL_SIRET`, `LEGAL_PUBLICATION_DIRECTOR`, and `LEGAL_CONTACT_PHONE` display when configured. Complete all disclosures applicable to your entity, including registration, publication director, and publisher and host contact details.

The notices describe current disconnect and storage behavior. Disconnecting integrations leaves prior workflow records in Supabase. Before using real client data or submitting for OAuth review, confirm and document concrete retention periods or criteria, the operator’s role, provider contracts and international transfer safeguards, and compatibility of the selected AI provider and account tier with Google’s Limited Use requirements. Google OAuth permission alone does not establish a GDPR legal basis.

## LinkedIn publishing

Apply the [LinkedIn migration](supabase/migrations/202611220005_linkedin.sql) before enabling the integration. Enable **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** in the LinkedIn Developer Portal. Register the exact redirect URL ending in `/oauth/linkedin/callback`. Set `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET`, and `APP_BASE_URL` (for example, `https://greenlight-agent.onrender.com`), or supply the full callback URL in `LINKEDIN_REDIRECT_URI`. The Google callback origin is also accepted as a base when Gmail is configured. The LinkedIn token is encrypted in Supabase using the LinkedIn client secret. Reconnect when it expires or after changing that secret.

Set `GEMINI_API_KEY` and configure the WhatsApp sandbox sender. Apply the [media migration](supabase/migrations/202611220007_linkedin_media.sql) before deploying the upgraded worker. Connect LinkedIn in the dashboard, then send a fictional note starting with `post:` or `linkedin:`, or send an attachment. Images (JPEG, PNG, WebP) and voice notes (OGG, MP3, M4A) are capped at 8 MB. H.264 MP4 videos and PDFs are capped at 40 MB. Forwarded image/video documents follow their MIME type. Set optional `LINKEDIN_FFMPEG_PATH` to an installed FFmpeg binary with libx264 to convert MOV, WebM, or incompatible MP4 videos. PDF publishing uses the versioned Documents and Posts APIs, with `LINKEDIN_API_VERSION` defaulting to `202609`.

Gemini uses voice notes to draft text-only posts. Photos, video, and PDF files may accompany the published post. **Edit** creates a new preview and approval card. **Publish** is required for each public post. If LinkedIn cannot upload an image, the approval preview allows the reviewed text to be sent on its own. Video and PDF processing failures stop publication. Quick Desk enforces a 15-minute cooldown, five public posts per rolling 24 hours, and a 24-hour duplicate guard. An ambiguous upstream publish reserves a slot while its outcome is unresolved.

Pending attachments are stored in the private, automatically provisioned `linkedin-pending-media` bucket. Temporary-disk fallback cannot survive a host restart. Quick Desk deletes stored attachments after publication, rejection, or failure and retries deletion if needed. Drafts with no updates for seven days expire. Use only fictional media for the demo.

Disconnect clears the stored credential and invalidates prior approval cards. A reconnect also invalidates previous cards. Review ambiguous publish outcomes on LinkedIn before asking Quick Desk to create another post.
