# Greenline

Greenline is a backend-only demo for Gmail triage, owner approval through a Meta WhatsApp sandbox, and urgent owner SMS. Use fictional contacts and dedicated test accounts.

## Run locally

Install Node.js 24 or newer. The foundation uses Node's built-in TypeScript execution and has no package dependencies.

```powershell
Copy-Item .env.example .env
npm test
npm start
```

Open `http://127.0.0.1:3000/health` to confirm the server is running.

## Connect the separate Supabase project

1. Create a Free project under the separate Greenline Supabase account.
2. Run [the migration](supabase/migrations/202611190001_demo_foundation.sql) once in that project's SQL editor.
3. In the local `.env`, set `SUPABASE_URL` to the project URL and `SUPABASE_SECRET_KEY` to its server secret key. Restart the backend. Keep `.env` out of Git.
4. Check `http://127.0.0.1:3000/ready` for HTTP 200 and `{"supabase":"ok"}`.

## Verify the WhatsApp sandbox

1. In the existing Meta sandbox, whitelist your test phone. Set the four webhook settings and two probe settings shown in [.env.example](.env.example). Use the sandbox **phone number ID** for `WHATSAPP_PHONE_NUMBER_ID` and your international number without the plus sign for `WHATSAPP_OWNER_ID`. Choose a random webhook verify token for Greenline and use the same token in Meta.
2. Restart the app and expose port 3000 through a free HTTPS tunnel. Use the tunnel URL plus `/webhooks/whatsapp` as the sandbox callback and subscribe to the WhatsApp `messages` field.
3. Send a message from your test phone to the Meta test sender to open the conversation. In a second terminal run `npm run whatsapp:probe`.
4. Tap a button and check for `WhatsApp sandbox tap received` in the server terminal. The probe only verifies the connection and the sender check.

## Demo scope

Gmail intake, real draft approval, Gmail sending, and urgent SMS are the next implementation steps. Validate free-trial SMS delivery early. In parallel, confirm the intended LinkedIn publishing identity and test official API access. Both real email and SMS paths must pass locally before deployment.
