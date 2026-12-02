# Messenger bot: what PKC does, and how to ship (2026-12-03)

## For PKC (no code)

1. **Turn off Facebook's own Away message.** Business Suite → Inbox → Automations →
   *Away message* → Off. The bot already says when the office is closed; with both on,
   customers get two different first replies (seen in the 2026-12-02 test).
   Also check that *Instant reply* and *Frequently asked questions* are off.
2. **App Review** — follow `docs/messenger-app-review.md`. Until the app is **Live**, only
   people with a role on the Meta app get bot replies; real customers get nothing.
3. **Technicians**: update the app to **1.1.6**. Assigned surveys show on the home screen
   ("Area surveys") with Call, Map, *Can install*, *Not covered*.
4. **Coverage words**: the bot checks the installation address for `mabini` and `bongabong`.
   If PKC covers more places (other barangays/towns), tell us the names to add.
5. **Promo**: Accounting → Plans & prices → Installation fee → Edit. Fee ₱250 with regular
   price ₱1,000 shows as a promo. Clear the regular price when the promo ends.

## How a new connection now works

1. Customer: "pwede patauod ug internet?" → bot asks active contact number → installation
   address → "a technician will contact you to survey the area".
   Admins and technicians get a push ("New connection request").
2. Staff: Accounting → Messenger → **New connection leads** → *Assign survey* (technician + date).
   Technician gets a push; customer gets "survey scheduled" on Messenger.
3. Technician (app) or staff (web): *Can install* / *Not covered* (+ note). Customer is told.
4. After installation (technician installs the app and registers the customer there):
   staff press *Installed* → customer gets a welcome message.

Updates go by Messenger (ACCOUNT_UPDATE tag after 24 h), or by SMS if Meta refuses.
Accounting → Messenger → **Insights** shows 30-day numbers and the most-missed questions
(with a *Teach the bot* button).

## Ship order (important)

1. Apply migration `20261203100000_messenger_lead_survey.sql` **first**
   (the new web code reads `tenants.coverage_keywords` and the new lead columns).
2. Push web `main` (Vercel deploys).
3. Push mobile `main` and tag `v1.1.6(LIVE)` (APK build).
