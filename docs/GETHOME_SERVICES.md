# GetHome Services (moving, cleaning, fumigation marketplace)

On-demand services for property customers. Customers use their existing GetHome login; providers register
against the same login (one provider profile per category); admins manage everything from
Admin > GetHome Services.

## Setup (staging first)

1. Run `migrations/2026_12_gethome_services.sql` in the Supabase SQL editor.
2. Create a **private** Storage bucket named `service-files` (provider documents, booking and job photos).
3. Deploy the backend, then the frontend. Nothing else changes: the module is additive (`services/`, `svc_*` tables).
4. Flutterwave: the existing `FLW_SECRET_KEY` and `FLW_WEBHOOK_HASH` are reused. In the Flutterwave dashboard make sure the
   webhook also receives **transfer** events (provider payouts) and that **Transfers/Payouts is enabled and funded** for your account.
5. Admin > GetHome Services > Configuration: confirm commission (20%), radius steps (5,10,20), pilot city (Abuja), pricing rules.
6. Onboard a handful of Abuja providers, verify them, then run test bookings with small amounts before opening it up.

## How money works

* The customer pays the full agreed price through the existing Flutterwave hosted checkout. GetHome receives it.
  **No split settlement or escrow product is used**: GetHome holds the money and the ledger (`svc_commissions`) records
  the split. This avoids depending on Flutterwave subaccounts/escrow approvals.
* At payment time the commission % is read from settings and **locked on that booking** (changing the rate later
  never alters bookings already paid).
* Ledger states: `held` (paid, job not confirmed) -> `earned` (customer confirmed or auto-confirmed; provider can withdraw)
  -> `paid_out` (Flutterwave transfer succeeded). `reversed` = refunded.
* Provider withdrawals are requested by the provider, then paid by the admin (Pay via Flutterwave, or mark paid after a manual bank transfer).
  Transfer success/failure arrives on the existing webhook (reference prefix `GHSVP-`).
* Refunds use Flutterwave's refund API. A failed refund is kept visible in Financials with a Retry button.
* Payment webhook (reference prefix `GHSVC-`) is idempotent. A payment that arrives for a booking that is no longer waiting for
  payment queues a refund and alerts the admin. `Reconcile` in Financials re-checks stale pending payments.

## Booking flow and statuses

REQUESTED -> MATCHING -> PROVIDER_ACCEPTED -> PAYMENT_PENDING -> PAYMENT_CONFIRMED -> PROVIDER_EN_ROUTE -> IN_PROGRESS ->
COMPLETED -> SETTLEMENT_PENDING -> SETTLED, plus CANCELLED, REJECTED, DISPUTED, REFUNDED. Allowed transitions are defined once in
`services/logic.js` and enforced with conditional database updates (a status change only succeeds from the expected status).

* **Matching** (`services/logic.js`): verified + online + offers the service + inside working hours + not fully booked +
  provider's own coverage reaches the customer + (moving) a vehicle at least as big as the job needs and enough workers +
  (fumigation) an approved permit. Searches 5 km, then 10, then 20 (configurable). Ranked by distance, rating, experience, free capacity.
* **Instant** bookings: offers go to the top 5; the first to accept wins (the accept is a single conditional update, so two
  providers cannot both get it). Unanswered offers expire after the acceptance window and the search widens automatically.
* **Quotation** bookings: up to 8 providers are asked to quote; the customer compares and accepts one.
* The customer sees an **estimate range** until a provider accepts/quotes; the confirmed price is shown before paying.
* Privacy: the provider sees only city and job details until the customer pays; then the exact address, contact and photos.
* Start-of-job requires the customer's 4-digit code. Fumigation completion requires a treatment record (products, re-entry hours).
* Cancellation: free until payment; after payment free more than 24h before, otherwise fees from the cancellation policy setting.

## Admin API (all under `/api/services/admin`, admin role only)

`overview, providers, providers/:id, providers/:id/status, documents/:id/review, bookings, bookings/:id, bookings/:id/assign,
bookings/:id/cancel, disputes, disputes/:id/resolve, refunds, finance, finance.csv, reconcile, payouts/:id/pay|finish|reject,
config, catalog, notifications, audit`. Every admin action writes to `svc_audit_log`.

## Tests

`npm test` runs the business-logic tests (commission, transitions, cancellation fees, matching, vehicle suitability, pricing)
and API access-control tests with a stub database.

## Not built / needs a decision

* **Live route distance and address search**: no map or geocoding service is configured in this project. Distance is
  straight-line x 1.3 from GPS points the customer/provider capture, or a distance the customer enters. Add a maps API key
  and a routing call in `services/routes.js` (`resolveRoute`) to improve this. Provider "live tracking" is the provider's real
  shared GPS position shown as a maps link, not a drawn route.
* **Push notifications**: the project has no push infrastructure. Notifications are in-app (provider Alerts tab, customer
  booking page) plus email. WhatsApp is not used (no approved integration).
* **Platform booking fee** was left out (not needed yet).
* **Row Level Security**: all `svc_*` tables have RLS enabled with no policies; only the backend (service role) can read or write them.
* Concurrency (two providers accepting at once) and money flows are protected by conditional updates and Postgres functions,
  but have **not** been exercised against a live Supabase/Flutterwave in this build. Run the staging checklist before launch.

## Staging checklist

1. Register a provider (cleaning), upload ID, approve the document and verify the provider; go online.
2. Book a cleaning job as a customer in Abuja; confirm the provider receives the request; accept from two browsers at once.
3. Pay with a Flutterwave test card; confirm status becomes PAYMENT_CONFIRMED and the code is shown.
4. Provider starts (code), completes; customer confirms; check the ledger (80/20) and the provider balance.
5. Request a withdrawal; pay it from Admin > Financials; confirm the transfer webhook marks it paid.
6. Cancel a paid booking (inside and outside 24h) and confirm the refund and fee.
7. Raise a dispute and resolve it each of the three ways.

## v2 additions: radar, map search, service fee, contact, alerts

**Run order:** `migrations/2026_12_gethome_services.sql` first, then `migrations/2026_12_gethome_services_v2.sql`.

- **Nearby radar** – `GET /api/services/nearby?category&lat&lng`. Returns only real, verified, online providers whose coverage reaches the point, as approximate distance (0.5 km steps) and bearing (10° steps) plus name and rating. Exact coordinates and ids are never sent. The animation is decoration; the dots are real data.
- **Map search** – `GET /geocode?q=` and `GET /reverse?lat&lng` proxy OpenStreetMap Nominatim (1 request/second queue, 24h cache, generic User-Agent). Override with `GEOCODER_URL` / `GEOCODER_USER_AGENT`. Nominatim's public server is for light use; for heavy traffic point `GEOCODER_URL` at a paid or self-hosted geocoder. Map tiles come from OpenStreetMap (attribution shown); switch to a paid tile provider if volume grows.
- **Customer service fee** – admin setting `svc_booking_fee` (₦, default 0 = off). Added to the job price at payment, kept by GetHome, excluded from commission and provider earnings. Refunded on a free cancellation, kept when a cancellation fee applies.
- **Customer contact** – the customer gives a name and phone when booking. The provider sees them (with call and WhatsApp buttons) together with the exact address once the booking is **paid and confirmed**. To show contact earlier (at acceptance), change `AFTER_PAY` use in `providerView` in `services/routes.js`.
- **Notifications** – in-app bell (polled every 20s) plus email. Browser pop-up alerts work while the page is open and permission was granted. There is no mobile push; that needs a push provider (FCM/OneSignal) and is not built.

## v3: provider pricing and customer choice

**Run order:** `..._services.sql`, `..._services_v2.sql`, then `migrations/2026_12_gethome_services_v3.sql`.

- **How a price is made.** Every provider sets their own rates: a starting price and a per-km (movers) or per-room (cleaners) rate, extras for fridge/electronics, stairs and heavy items, loading/packing/extra-worker fees per vehicle, and optional **route prices** (pickup area to destination area, optionally per vehicle, e.g. Kuje to Lugbe ₦14,000, Kuje to Guzape ₦21,000). The system adds the customer's answers (distance, rooms, workers, ticked extras) to get each provider's own price. A matching route price replaces base + distance.
- **Customer picks.** `POST /options` returns every provider (and, for moving, each vehicle that fits) with its own price, cheapest first and marked **Best price**. The cheapest is preselected; the customer can choose anyone. Booking then sends the job to that one provider only. Nothing is auto-assigned.
- **If the chosen provider declines, times out, or the customer changes their mind** the booking stays open and the customer is notified to choose again (`GET /bookings/:id/options`, `POST /bookings/:id/choose`). Providers who already declined are not offered again.
- **Provider sees the amount and their earnings before accepting** (unchanged).
- **Rate advice.** `GET /rate-advice` gives providers the min / typical / max other verified providers in their city charge, and for a route the same for that route. Shown only when at least 3 providers compare; no individual provider's rates are revealed.
- **Route area matching** is by name: the route's "from" and "to" must appear in the customer's pickup/destination area or address (the map fills the area name). Providers should use the area names customers see.
- **Registration.** The site footer has "Register as a mover / moving company" and "Register as a cleaner / cleaning company". Cleaners can tick "I also offer fumigation"; they are then taken to add fumigation details (safety procedures, approved products, permit). It is the same account with a second provider profile. Fumigation jobs only go to providers with an approved permit.
- Quote mode ("request quotations") is unchanged for complicated jobs. Quotation-only services are not shown in the price comparison.

## Readiness check (read-only)
On staging, with the real environment variables set, run `node scripts/services-check.js`. It only reads: it confirms the tables and new columns exist, the seed data and settings are present, the `service-files` bucket exists and is private, the bookings-to-providers embed still works, and Flutterwave accepts the key (and says whether it is a TEST or LIVE key). It creates and charges nothing. A real payment, refund and payout still need to be tested by hand with Flutterwave TEST keys.

## v4: quotation-only services (interior decor, security systems, solar)

**Run order:** ... `..._services_v3.sql`, then `migrations/2026_12_gethome_services_v4_quote_categories.sql`.

- Three new categories: `interior_decor` (decor, finishing, soft furnishing, furniture styling, office interiors), `security_systems`
  (CCTV, alarms, electric fence, access control, gate automation, smart locks, repairs) and `solar` (home/commercial solar, battery and
  inverter upgrades, solar water pumps, design, maintenance).
- They are **quotation-only**: no instant price and no provider price comparison. `/estimate` returns `quote_only: true` with no range,
  `/options` refuses, and every booking in these categories is created with `pricing_mode = 'quote'` (a retry never switches it to instant).
  The customer's answers (spaces and style, cameras and features, power needs and goal) are saved in `details` and shown to providers with
  the photos. Providers send a price and message; the customer accepts one and pays through GetHome like any other service
  (commission, escrow-style hold, payout and refund are unchanged).
- Providers register the same way (one profile per category, same account). Required document: government ID. Optional: business
  registration, certificate, reference letters. Their services are saved as quotation-only, so there are no prices to set.
- Admin can tighten the required documents for a category in `REQUIRED_DOCS` (`services/routes.js`) and `services/admin.js`.
- "Service not yet available in <state>" shows to customers until at least one verified provider covers that state.
