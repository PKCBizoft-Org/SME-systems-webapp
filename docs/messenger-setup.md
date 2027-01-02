# Messenger bot setup (Facebook Page inbox)

The bot answers PKC's Facebook Page messages with human-written replies (Bisaya or
English) and the customer's real account data. No AI service, no monthly cost.
Code: `app/api/messenger/webhook/route.ts`, `lib/messenger/*`.

## What the bot does
- Greetings, thanks, how to pay (GCash in the app / cash to collector), payment status, plans.
- **Linking:** the customer types their registered mobile number, gets a 6-digit SMS code,
  and types it in Messenger. Only then can the bot show their bill or report repairs.
- **Bill:** balance and due date (and a disconnection warning if flagged).
- **No internet / slow / intermittent:** creates a repair request (technician job), or says
  one is already open.
- **Anything else, photos, "talk to a person":** tells the customer staff will reply.
- **Staff takeover:** when staff reply from the Page inbox, the bot stays quiet in that
  chat for 12 hours.

## Part A: PKC (Page admin), about 30 minutes
1. Log in at developers.facebook.com with the account that is admin of the PKC Page.
2. Create App, type **Business**, name it e.g. "PKC NetLink Bot".
3. Add product **Messenger**.
4. Messenger > Access tokens: connect the PKC Page, **Generate token**. Send it privately.
5. App settings > Basic: copy **App ID** and **App secret**. Send them privately.
6. After the server settings below are live: Messenger > Webhooks > callback URL
   `https://bizoftph.com/api/messenger/webhook`, verify token = the MESSENGER_VERIFY_TOKEN
   value, then subscribe the Page to **messages**, **messaging_postbacks** and
   **message_echoes** (echoes are needed for staff takeover).
7. Until App Review approves **pages_messaging**, only people added under App roles
   (testers) get replies. Then submit App Review with a short screen recording.

## Part B: server settings (Vercel environment variables)
| Name | Value |
|---|---|
| `MESSENGER_PAGE_TOKEN` | Page token from step 4 |
| `META_APP_SECRET` | App secret from step 5 |
| `META_APP_ID` | App ID from step 5 |
| `MESSENGER_VERIFY_TOKEN` | any long random word we choose |
| `MESSENGER_TENANT_ID` | PKC NetLink tenant id `4eefc34f-5475-4c54-886b-9d833ef3997a` |
| `MESSENGER_GRAPH_VERSION` | optional, e.g. `v23.0` |

Uses the existing Semaphore settings for the link-code texts.

## Database
Migration `20261129120000_messenger_bot.sql`: `messenger_threads` (link state, staff
pause) and `messenger_messages` (log). Server-only (RLS on, no policies).

## Tests
- `node --test lib/messenger/brain.test.ts` (matching, language, replies)

## Botcake (current bot on the PKC page)
PKC now answers Messenger with Botcake; the webhook bot above is unsubscribed from
the page (re-add the page's messages / messaging_postbacks / message_echoes fields
in the Meta app to bring it back, after turning Botcake off).

- Repair keyword flow: tips, then two questions saved to user fields `report_mobile`
  and `report_problem`, then a JSON API step `POST https://bizoftph.com/api/botcake/repair`
  with header `x-bizoft-secret` and body
  `{"psid":"{{psid}}","mobile":"{{<id>//report_mobile}}","problem":"{{<id>//report_problem}}"}`.
  The `reply` in the answer is saved to `bizoft_reply` and shown.
- When a technician accepts that job, `/api/sms/job-accepted` starts the flow
  "Bizoft - Technician assigned" (Botcake public API `send_flow`). Its JSON API step
  calls `POST /api/botcake/assigned` with `{"psid":"{{psid}}"}` and shows `reply`.
- Vercel env: `BOTCAKE_INBOUND_SECRET` (same value as the header in both flows),
  `BOTCAKE_API_TOKEN` (Botcake Settings > Integrations > API), `BOTCAKE_PAGE_ID`,
  `BOTCAKE_ASSIGNED_FLOW_ID`. Tables: `botcake_requests`, `botcake_repair_links`.
