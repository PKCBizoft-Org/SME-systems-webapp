# Messenger bot: Meta App Review (for PKC)

Until Meta approves the app, the bot only answers people added under **App roles**
(admins, developers, testers). Real customers get no reply. This is how to get it approved.
It must be done by the account that owns the app **PKC NetLink Bot** (App ID 1510949990942041).

## 1. Business verification (Meta Business Settings)

business.facebook.com → Settings → **Security Center** → Start verification.
You need: business name exactly as on DTI/SEC papers, business address, phone,
website `https://bizoftph.com`, and a document (DTI certificate, Mayor's permit or BIR 2303).
Takes 1–5 days.

## 2. App settings (developers.facebook.com → PKC NetLink Bot → App settings → Basic)

| Field | Value |
|---|---|
| Privacy Policy URL | https://bizoftph.com/privacy |
| Terms of Service URL | https://bizoftph.com/terms |
| User data deletion | Choose "Data deletion instructions URL": https://bizoftph.com/privacy (section 3, Meta, says how) |
| App icon | PKC NetLink logo, 1024×1024 |
| Category | Business and pages |
| Contact email | PKC's support email |

## 3. Request the permission

App Review → **Permissions and features** → `pages_messaging` → Request advanced access.

**How will your app use pages_messaging? (paste this)**

> PKC NetLink is a fiber internet provider in Mabini and Pantukan, Davao de Oro. Our app
> answers customers who message our Facebook Page. It replies only to messages the customer
> sends first, within the 24-hour window. It answers questions about plans, coverage areas,
> office hours and how to pay. A customer can link their account by sending their registered
> mobile number and the 6-digit code we text them. After that, the bot can tell them their
> balance, file a repair request when their internet is down, and show the status of the
> repair. People who want a new connection give their contact number and installation
> address; a technician surveys the area. When their application changes status (survey
> scheduled, can or cannot install, installed) we send them one non-promotional update, using
> the ACCOUNT_UPDATE message tag if it is past 24 hours. Anything the bot cannot answer is
> passed to our staff, who reply from the Page inbox. We do not send marketing messages and we
> do not share Messenger data with anyone.

**Step-by-step instructions for the reviewer (paste this)**

> 1. Open https://m.me/1118883557985011 and send "hi". The bot replies with buttons.
> 2. Tap "Plans": it lists our plans and prices.
> 3. Tap "Coverage": it lists the areas we serve.
> 4. Tap "New connection": it asks for a contact number, then the installation address, and
>    says a technician will contact you to survey the area.
> 5. Send "agent": the chat is passed to our staff.
> Linking an account needs a real customer mobile number, so the screen recording shows that part.

## 4. Screen recording (about 1 minute, record on a phone)

Use an account that has an App role (for example a tester). Record the screen while you:

1. Open the PKC NetLink Page in Messenger and send **hi**. Show the reply and the buttons.
2. Tap **Plans**. Show the list of plans.
3. Tap **Coverage**. Show the areas.
4. Type **pila akong bayronon**. The bot asks for the mobile number. Send it, show the
   code arriving by SMS, type the code, and show "Linked".
5. Type **wala koy internet**. Show the repair request reply.
6. Tap **New connection**. Send a number and an address; show the "technician will contact
   you" reply. On the web (Accounting > Messenger > New connection leads), assign a survey and
   show the update message arriving in Messenger.
7. Type **agent**. Show the "passing to staff" reply.
8. Then open the Page inbox (business.facebook.com) and show that staff can see and reply
   to the same chat.

Upload the video in the `pages_messaging` request and submit.

## 5. After approval

App dashboard → switch **App Mode** from Development to **Live**. From then on every
customer gets bot replies.

Meta usually answers in a few days to two weeks. If they reject it, they say why. Most
rejections are a missing step in the video or a privacy policy link that doesn't open.
