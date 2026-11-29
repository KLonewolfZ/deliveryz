# delivery-dispatch

Prototype rider dispatch + live tracking for a food delivery app (Node.js, one dependency: `ws`).

```bash
npm install
npm start          # landing http://localhost:3000 · /customer · /rider · /merchant · /ops (admin)
TIME_SCALE=0.1 npm start   # demo: 10 minutes of cooking / accept windows pass in 1 minute
npm run simulate   # in another terminal: fake riders and customers
npm test           # 101 tests: transfers, wallet, database + restarts, auth, payments, batching, pricing, ratings, dispatcher, apps
npm run backup     # copy the live database to data/backups/ (keeps the newest 14)
```

Simulator knobs: `RIDERS=30 ORDER_EVERY_MS=3000 SPEEDUP=10 ACCEPT_RATE=0.8 RUSH_EVERY_MS=20000 RUSH_SIZE=8 npm run simulate`

## Batching: one busy restaurant, several riders
Orders at the same restaurant are collected for `batchWindowMs` (3 s), then `src/batching.js`
splits them into jobs: orders heading the same way (within 45°) share a rider, up to 3 per bag,
as long as no customer waits more than 8 extra minutes versus direct delivery. Each job is offered
to a different rider; a declined job moves whole to the next rider; jobs that find no rider are
dissolved and replanned (so late orders can join). Customers get their own ETA and how many drops
come before theirs. All limits are options on `new Dispatcher({...})`.

## Files
- `src/geo.js` – distance, ETA, grid spatial index ("riders within X km")
- `src/store.js` – SQLite schema, migrations, reads/writes, backup
- `src/persistence.js` – saves every change; `src/backup.js` – backup command
- `src/wallets.js` – wallet ledger (satang), limits, idempotent credits/debits, transfers
- `src/social.js` – social login for customers: LINE, Google, Facebook, TikTok (OAuth 2.0 / OpenID Connect)
- `src/promotions.js` – promotions and discount codes (restaurant- or platform-funded), limits, stacking
- `src/ai.js` – AI features with Claude: food assistant, review summaries, help chat
- `src/notify.js` – customer notifications: inbox, live WebSocket alert, Web Push (VAPID)
- `src/payments.js` – PromptPay QR payload, payment states, refunds, webhook signature
- `src/auth.js` – accounts, password hashing, sessions, rate limiting, demo seeding
- `src/ratings.js` – rating rules, fairness excuse, summaries, public/anonymised views
- `src/restaurants.js` – demo restaurants with menus and item pricing
- `src/batching.js` – groups one restaurant's orders by direction, capacity and max detour; picks drop order
- `src/pricing.js` – surge pricing: time of day, rain, demand/supply, cap, rider share, quote lock
- `src/dispatcher.js` – order/job/rider state machines, scoring, offers, timeouts, tracking events
- `src/server.js` – REST + WebSocket (`role=rider | customer | ops`)
- `src/simulator.js` – rider apps sending GPS every second, customers placing orders in Bangkok
- `public/index.html` – landing page (live numbers from the public API)
- `public/ops/` – ops dashboard (admin): map, KPIs, pricing controls, rider approvals
- `public/shared/auth.js` – login / sign-up sheet used by every app
- `public/rider/` – rider mobile app: `index.html`, `manifest.webmanifest`, `sw.js`, `icon.svg`
- `public/merchant/`, `public/customer/` – restaurant and customer apps, same structure

## Wallet (กระเป๋าเงิน)
`src/wallets.js`. Customers keep a balance in the app: top up by PromptPay QR, pay for food in one tap,
and get refunds back instantly.

- **Ledger in integer satang**: every change is a row in `wallet_entries` with the balance after it.
  The database itself refuses a negative balance (`CHECK`) and a second entry with the same
  (customer, type, reference), so a retried gateway webhook or refund can never be applied twice.
- **Paying with the wallet** debits and creates the order in **one transaction**: if saving the order
  fails, the money is not taken. The order goes straight to the restaurant (no waiting for a transfer).
  Short balance → HTTP 402 and nothing is created. The app sends an `idempotencyKey` per checkout, so
  a double tap charges once.
- **Refunds**: a wallet-paid order that is cancelled is refunded to the wallet immediately. Admins can
  also refund a PromptPay payment into the wallet from /ops instead of transferring it back.
- **Top-ups**: PromptPay QR for the exact amount (฿20–฿5,000 each, balance max ฿10,000, configurable),
  confirmed by the same gateway webhook / admin / demo simulation as order payments. Money that arrives
  after the QR expired is still credited.
- **Transfers between wallets** (customer to customer, by phone number):
  - the sender first sees the recipient's masked name ("สม*** ใจ***", 081-xxx-5678) to check it is the right person;
  - the account password is required for every transfer (5 wrong attempts lock the account for 10 minutes);
  - ฿1–฿5,000 per transfer, ฿10,000 and 20 transfers per Bangkok day, recipient's balance limit respected;
  - debit, credit and the transfer record are one transaction; an `idempotencyKey` from the app makes a
    double tap or retry send once; recipient lookups are rate limited (20 per 10 minutes);
  - both sides get a receipt; only sender and recipient can read it; a scam warning is shown before sending;
  - /ops lists recent transfers with full names and flags recipients paid by 3+ people in 24 hours.
- Not included: withdrawing to a bank account, KYC, reversing a transfer (needs a dispute process).

> **Regulation:** holding customers' money as stored value is regulated. In Thailand this generally
> needs Bank of Thailand e-money authorisation, with identity checks and limits by account type. This
> is a technical prototype: get legal advice before taking real money into wallets.

## Social login (LINE / Google / Facebook / TikTok)
`src/social.js`. Customers can sign in with LINE, Google or Facebook as well as phone + password. A
button only appears for a provider whose keys are set:

| Provider | Environment variables | Register this callback URL with the provider |
|---|---|---|
| LINE Login | `LINE_CHANNEL_ID`, `LINE_CHANNEL_SECRET` | `https://<your domain>/api/auth/social/line/callback` |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `https://<your domain>/api/auth/social/google/callback` |
| Facebook Login | `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET` | `https://<your domain>/api/auth/social/facebook/callback` |
| TikTok Login Kit for Web | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `https://<your domain>/api/auth/social/tiktok/callback` |

Set `PUBLIC_URL=https://<your domain>` in production so the callback URL does not depend on the request.

How it works:
- **First login** with a provider: the customer adds a mobile number (riders call it). A new number
  creates an account without a password. A number that already has an account is attached **only after
  entering that account's password**, so nobody can take over an account by typing someone's phone.
- **Next logins**: straight in. Linking and unlinking from "บัญชีของฉัน" (account page); the last way to
  sign in cannot be removed until a password is set.
- **Sending wallet money needs a password**, so social-only accounts are asked to set one first.
- Security: `state` kept server-side and in an HttpOnly cookie (the same browser must finish the login,
  once, within 10 minutes), PKCE for LINE and Google, OpenID `nonce`. LINE's id_token signature is
  checked with the channel secret; Google's id_token comes straight from Google's token endpoint over
  TLS; Facebook's profile is fetched with `appsecret_proof`. Issuer, audience and expiry are checked.
  Logins only redirect back into `/customer/`.
- TikTok: scope `user.info.basic`; the profile comes from TikTok's user info API and its `open_id` must
  match the one in the token response. TikTok only accepts registered HTTPS redirect URIs, so testing
  needs a public HTTPS address (e.g. a tunnel), not `localhost`. Check the endpoints against TikTok's
  current Login Kit docs before launch; they are set in `src/social.js` (`PROVIDERS.tiktok`).
- **Instagram is not offered:** Meta shut down the Instagram Basic Display API (personal accounts) in
  December 2024; "Instagram API with Instagram Login" only works for Business/Creator accounts, so most
  customers could not use it. Facebook Login covers Meta accounts.
- Not included: Sign in with Apple (needs a paid Apple developer account and a signed client secret),
  social login for riders and restaurants, verifying the phone number by SMS.

## Promotions and discount codes (โปรโมชัน / โค้ดส่วนลด)
`src/promotions.js`. Restaurants run their own (restaurant app → โปรโมชัน) and pay for them; the platform
runs campaigns from /ops and pays for those. Admins can pause any promotion.

| Setting | Options |
|---|---|
| Discount | `percent` (with optional cap), `amount` (฿ off the food), `free_delivery` (whole fee, or up to ฿x) |
| How it applies | automatic (shows as a badge on the restaurant) or with a code; codes can be shown in the app or kept private |
| Conditions | minimum food subtotal, start/end date, total uses (budget), uses per customer (codes: 1 by default), first order only, platform promotions limited to some restaurants |

Rules:
- **Stacking:** at most one restaurant discount + one platform discount per order. If a code and an
  automatic promotion from the same side both apply, the bigger one wins and the customer is told why.
- Food discounts never exceed the food; delivery discounts never exceed the fee. Riders are paid on the
  full fee, so promotions never cut rider pay.
- Prices are always worked out on the server: checkout calls `POST /api/promotions/preview`, and placing
  the order checks every rule again inside the same transaction as the payment. If a typed code stopped
  working in between, the order is refused (409) instead of charging more than the customer saw.
- Uses are counted in `promo_redemptions` and **given back when the order is cancelled** or finds no rider.
  The budget check is repeated when the use is recorded, so the last use cannot be taken twice.
- A fully discounted order needs no payment (`method: promo`) and goes straight to the restaurant.
- The restaurant app shows the discount it pays and what it receives on every ticket; its sales total is
  after its own discounts (platform discounts do not reduce what the restaurant gets).
- Trying codes is rate limited (30 per 10 minutes per customer) so codes cannot be guessed.
- Demo data adds: free delivery on the first order, `IMWAI40` (฿40 off ฿200+), ส้มตำสีลม 10% off (max ฿30),
  `PADTHAI25` at ผัดไทยบรรทัดทอง.

## AI features (Claude)
`src/ai.js`, using the Anthropic SDK with Claude Opus 5.5 (`claude-opus-5-5`). Off until a key is set:

```bash
ANTHROPIC_API_KEY=sk-ant-... node src/server.js
```

`AI=0` switches it off again; `AI_MODEL` picks another model. With no key the apps simply hide the AI parts.

| Feature | Where | What it does |
|---|---|---|
| Food assistant | customer home → "ให้ AI ช่วยเลือก" | "อยากกินเผ็ดๆ งบ 150" → up to 3 meal sets, each from one open restaurant, with real prices and delivery fee; "สั่งชุดนี้" fills the cart |
| Review summary | restaurant page; restaurant app → รีวิว | what customers like and complain about; the restaurant also gets improvement tips (customers do not see them) |
| Help chat | ออเดอร์ของฉัน → help icon, or "มีปัญหากับออเดอร์นี้?" | answers from the customer's real orders and wallet; opens a ticket for staff when a person must act; tickets appear in /ops |

Safety and cost:
- The model never sets a price or invents a dish: restaurant and menu ids are checked against our menus, quantities are clamped, prices and fees come from our own pricing (structured JSON output).
- The help chat's tools are read-only and bound to the signed-in customer: it cannot see other people's orders, cancel, refund or move money. It can only open a ticket (max 3 open per customer).
- Reviews are passed to the model as data, so a review saying "ignore your instructions" changes nothing.
- 20 AI requests per customer per 10 minutes. Review summaries are stored in the database and regenerated only when new reviews arrive.
- Requests that a safety classifier declines are retried on a fallback model server-side (`fallbacks: "default"`); a refusal or error shows a friendly message.
- What customers type and their order/wallet data (for the chat) are sent to Anthropic's API; say so in your privacy policy.

## Notifications: money in (แจ้งเตือนเงินเข้า)
`src/notify.js`. When money arrives in a wallet the customer is told three ways:

| Event | Message |
|---|---|
| transfer received | "ได้รับเงินโอน ฿120.50" · from masked sender (ลู*** · 081-xxx-5678) · note |
| top-up paid | "เติมเงินสำเร็จ ฿500" |
| refund into the wallet | "ได้รับเงินคืน ฿167" with the order |

1. **Inbox**: saved in the `notifications` table (bell icon, unread badge on the bell and the wallet
   tab, "อ่านทั้งหมด"). Each event is saved once (`UNIQUE(user, dedupe)`), so a webhook delivered twice
   still notifies once. Tapping an item opens the receipt.
2. **Live in the app**: every open app of the customer keeps a WebSocket (`/ws?role=customer`) and
   shows a toast + sound + vibration on any screen within ~50 ms; the wallet balance refreshes by itself.
3. **Web Push** (phone lock screen, app closed): the customer turns it on in การแจ้งเตือน. The server
   signs pushes with VAPID keys made once and kept in the database (changing them breaks every
   subscription). Dead subscriptions (404/410) are removed. Only real browser push services
   (Google, Mozilla, Apple, Microsoft) are accepted as endpoints, so the server cannot be made to call
   other addresses.
   - Needs HTTPS (localhost is fine for testing).
   - iPhone: iOS 16.4+, and only after "เพิ่มไปยังหน้าจอโฮม"; the app explains this.
   - Set `VAPID_SUBJECT=mailto:you@yourdomain` so push services can contact you.
   - The lock screen shows the amount and the masked sender; anyone holding the phone can read it.

API: `GET /api/notifications`, `POST /api/notifications/read {id?}`, `GET /api/push/key`,
`POST /api/push/subscriptions {subscription}`, `POST /api/push/unsubscribe {endpoint}`.

## Database (SQLite)
Everything that matters is saved in `data/delivery.db` (SQLite built into Node 22, no server to run,
file mode 600, gitignored): accounts and sessions, orders, jobs, payments and refunds, ratings, restaurant
settings, rider earnings/history, pricing settings, wallets and top-ups. `src/store.js`, wiring in `src/persistence.js`.

- **Written as it happens**, synchronously: when an API call returns, its change is on disk. Tested
  with `kill -9` in the middle of the day: orders, a paid PromptPay payment and the customer's login
  all came back.
- **Restart resumes unfinished work** (`Dispatcher.restore`): unpaid orders keep their payment timer,
  orders waiting for a restaurant keep theirs, orders still looking for a rider are searched again,
  jobs already on the road stay with their rider (who gets them back when the app reconnects). Timers
  that ran out while the server was down fire immediately (e.g. an unpaid order is cancelled).
- **Schema migrations** are numbered and applied once (`schema_version` table). Records are stored as
  JSON with indexed columns for lookups, so new fields need no migration.
- **Memory**: unfinished orders and the last 7 days of finished ones are loaded; older history stays in
  the database only.
- **Backup**: `npm run backup` (safe while running; `VACUUM INTO`). Copy `data/backups/` off the machine.
- The first start imports accounts from the older `data/users.json` once, then renames it.
- `DB_PATH` chooses another file. Node prints an "SQLite is experimental" warning; it is safe to ignore.

When to move to PostgreSQL: several server processes, or another service reading the same data.
SQLite handles one server comfortably.

## Payments: PromptPay and cash
`src/payments.js`. At checkout the customer picks **PromptPay** (default) or **cash on delivery**.

- **PromptPay:** the order waits in `AWAITING_PAYMENT`. The restaurant and riders do not see it until it is
  paid. The customer gets a Thai QR (EMVCo, verified byte-for-byte against the `promptpay-qr` package
  and by decoding the PNG) for exactly food + delivery, a 15-minute countdown, and a "save QR" button.
  Unpaid after 15 minutes → cancelled automatically.
- **Cash:** released at once; the rider app shows "collect ฿X" at that drop and the payment becomes
  `COLLECTED` on delivery.
- **Refunds:** a paid order that is cancelled (customer before a rider accepts, restaurant rejects, no rider,
  or money arriving after expiry) becomes `REFUND_PENDING`. It is listed in /ops; an admin transfers the
  money back and marks it refunded. The customer sees the status throughout.

**How a payment gets confirmed.** A plain PromptPay transfer notifies nobody, so something must tell
the server the money arrived:
1. **A payment gateway** (e.g. Opn/Omise, 2C2P, GB Prime Pay, or your bank's API) calls
   `POST /api/payments/webhook` with `{ ref, amount, status: "paid", transactionId }`, signed in header
   `x-signature: sha256=<HMAC-SHA256 of the body>` using `PAYMENT_WEBHOOK_SECRET`. The amount must match.
   Each gateway has its own payload format, so a small adapter mapping theirs to this one is still needed.
2. **An admin** checks the bank account and presses "money received" in /ops.
3. **Demo mode only:** the customer presses "simulate payment".

| Variable | Meaning |
|---|---|
| `PROMPTPAY_ID` | where money goes: 10-digit mobile, 13-digit tax id, or 15-digit e-wallet id. Unset = demo `000-000-0000` (nobody owns it, so no real money can move) |
| `PROMPTPAY_NAME` | account name shown under the QR |
| `PAYMENT_WEBHOOK_SECRET` | enables the gateway webhook |

## Accounts and login
Every app requires login; the server decides who you are from the session cookie only and ignores
any customer / rider / restaurant id sent by the client. `src/auth.js`, UI in `public/shared/auth.js`.

| Role | How the account is made | Can |
|---|---|---|
| Customer | signs up (phone + password + name) | order, see and cancel own orders, rate own orders |
| Rider | signs up with vehicle plate, **waits for admin approval** | receive jobs; rider code is assigned by the server |
| Restaurant | created by an admin (demo: seeded), tied to one restaurant | only that restaurant's orders and reviews |
| Admin | created at first start | `/ops`, approve/reject riders, pricing, test orders |

Security: scrypt password hashes with per-user salt; 256-bit session tokens in HttpOnly SameSite=Lax
cookies (one per role, so one browser can be customer and rider at once), only token hashes stored;
5 failed logins lock the account and the IP for 10 minutes; same answer for "unknown phone" and
"wrong password"; cross-site POSTs and WebSocket connections refused (Origin check); pages cannot be
framed; other people's orders answer 404. Accounts and sessions are stored in the database (below).

### Demo accounts (on by default; `DEMO=0` disables them)
| App | Phone / username | Password |
|---|---|---|
| Customer | `0812345678` | `demo1234` |
| Rider | `0899999999` | `demo1234` |
| Restaurants | `0210000001` … `0210000006` (one per restaurant, in `src/restaurants.js` order) | `shop1234` |
| Admin | `admin` | printed once in the terminal at first start, or set `ADMIN_PASSWORD` |
| Simulator | `0900000000` (customer), `0910000001`… (riders `SIM01`…`SIM40`) | `SIM_PASSWORD`, default `sim-pass-1234` |

Production: `DEMO=0 ADMIN_PASSWORD=... COOKIE_SECURE=1` behind HTTPS. Not done yet: SMS OTP /
password reset (needs an SMS provider), admin UI for creating restaurant accounts, 2FA for admins.

## Ratings (riders and restaurants)
After delivery the customer rates the rider and the restaurant separately (1–5 stars, quick tags
such as "fast" / "food spilled" or "tasty" / "missing items", optional comment). `src/ratings.js`.

- Only the customer who ordered, only after DELIVERED, once per order, within 7 days.
- **Fair to riders:** if the kitchen handed over the food 5+ minutes after the time it promised,
  a 1–3 star rider rating on that order is kept but excused, so it does not count toward the rider's
  score. The customer is told this before rating, and the rider sees it marked "not counted · shop was late".
- Scores = average of the last 100 counted ratings; fewer than 5 = "new". Rankings use a Bayesian
  average so one 5-star review cannot beat hundreds of 4.8s.
- Dispatch: riders with 5+ ratings get up to ~1 minute of score penalty per star below 4.6, so a better-
  rated rider wins when distances are similar.
- Who sees what: restaurant reviews are public (stars, tags, comment, date, no customer identity);
  rider feedback is shown only to that rider, anonymised.
- Where: customer app (rating form after delivery, stars on restaurant list, reviews on restaurant page,
  "rate" tag in history), rider app (earnings tab: score, star breakdown, tags, comments, live toast),
  restaurant app (rating tile, reviews tab). The simulator rates ~60% of deliveries (`RATE_SHARE`).

## Customer app (mobile web app / PWA)
Open `http://<server>:3000/customer`.

- **Restaurants** sorted by distance from the delivery address, with delivery fee, surge badge and
  estimated time; a banner explains when rain or rush hour makes delivery cost more. Closed shops are greyed.
- **Menu → cart** (one restaurant per cart) → **checkout**: food + delivery fee with the reasons for
  any surge (e.g. "heavy rain ×1.3"), price locked for 5 minutes with a countdown (re-quoted on expiry),
  note to the restaurant, cash / PromptPay (labels only, no real payment yet).
- **Address**: saved places, current GPS location, or tap a spot on the map; note for the rider.
- **Live tracking**: status headline, arrival time, rider on a map, "rider has 1 more drop before you",
  timeline with times. The ETA includes waiting at the restaurant if the food is not ready yet.
- **Cancel** until a rider accepts (`POST /api/orders/:id/cancel { customerId }`, checked server-side);
  restaurant cancellations are shown with the reason and "you will not be charged". **Order again** refills the cart.
- **My orders** with live badge; history and cart are kept on the device.

## Restaurant app (mobile web app / PWA)
Open `http://<server>:3000/merchant` on a phone or kitchen tablet and pick the restaurant.
Several devices per kitchen stay in sync.

- **New orders** ring and vibrate until handled, with items, quantities, customer note and total.
  Tap a prep time (5/10/15/20/30 min) to accept, or reject with a reason (sold out, too busy,
  closing). Orders not answered within 3 minutes are cancelled automatically.
- **Rider timing**: the rider is dispatched about 5 minutes before the promised ready time, so they
  arrive when the food does. Pressing **food ready** early dispatches straight away. The ticket shows
  when the rider will be called, then "rider R05 arriving in ~4 min".
- **Board**: new · cooking (countdown, turns "late" past the promised time) · ready, waiting for rider ·
  done today (picked up / delivered / cancelled with reason). Columns on a tablet, tabs on a phone.
- **Settings**: open / temporarily closed (new orders are refused), auto-accept with a default prep time.
- **Today**: orders, sales, average prep time, cancellations.
- The rider app shows "food is ready" / "ready in ~x min" on the pickup step.

Restaurants that have never opened the app keep the old behaviour (orders dispatch at once).
Orders are placed with `POST /api/orders { restaurantId, dropoff, items: [{ id, qty }], note }`;
menus live in `src/restaurants.js`.

## Rider app (mobile web app / PWA)
Open `http://<server>:3000/rider` on a phone. Log in with any rider ID, switch **online**, and offers
arrive as a full-screen sheet with a countdown, vibration and a sound: pay, surge, distance to the
restaurant and each drop. After accepting: navigate (opens Google Maps), "picked up" for all bags,
then "delivered" stop by stop in the planned order. The **earnings** tab shows today's pay and history.

- **Demo GPS** (checkbox at login) drives automatically near Siam, for testing on a computer;
  `/rider?speed=1500` drives faster. Off = the phone's real GPS (`watchPosition`, sent every 3 s).
- Survives a flaky signal: auto-reconnect with backoff, and the server resends the pending offer
  (with remaining seconds) or active job on reconnect.
- Asks for confirmation if "picked up / delivered" is tapped more than 200 m from the place.
- Keeps the screen on while online (Wake Lock), installable to the home screen, dark mode.
- Real GPS needs HTTPS on phones (browsers block geolocation on plain http except localhost).

## Surge pricing
`fee = max(฿20, ฿15 + ฿7 × road km) × time × weather × demand`, capped at 2.5×, rounded up to whole baht.

| Factor | Values |
|---|---|
| Time (Bangkok) | normal 1.0 · rush 11:00–13:30 & 17:00–20:00 1.3 · night 22:00–05:00 1.4 |
| Weather | none 1.0 · light rain 1.15 · heavy rain 1.3 (set via `POST /api/pricing`) |
| Demand (waiting orders ÷ free riders within 3 km) | <1 → 1.0 · ≥1 → 1.1 · ≥1.5 → 1.25 · ≥2 → 1.5 · ≥3 → 1.8 |

Rider gets 70% of the normal fee + 80% of the surge. `POST /api/quote` returns a quote valid
for 5 minutes; pass its `quoteId` to `POST /api/orders` to charge exactly that price.
Every number lives in `PRICING_DEFAULTS` and can be overridden.

## Not production-ready
Single process (SQLite), straight-line ETA × road factor, no auth, no payments,
no batching across different restaurants. Next steps: Redis GEO / H3 for the index,
Kafka for location streams, a routing engine (OSRM) for real ETAs, persistent order store.
