# Dwella on Supabase: the plan

Read MASTER-BRIEF.md and DWELLA-BRIEF.md first. This plan replaces Dwella's Express server (`server/`) with Supabase:
- Supabase logins
- Postgres tables shared with Keyward, including a shared people table
- Row-level security on every table
- Edge Functions only for work that truly needs a server

It also covers syncing the home records on the phone to the database.

Written 2026-12-11 against commit `16ce5dc`. No code has been changed yet.

---

## Decisions already made

- **Logins:** Supabase Auth, with three ways in: a six-digit code by email, Sign in with Google, and Sign in with Apple. Passkeys are added later. There is no sign-in by text message. Dwella's own sign-in codes and sessions are retired.
- **No Express server:**
  - Simple reads and writes go straight from the app to the database, with row-level security deciding what each person may touch.
  - Steps that must happen together happen in Postgres functions, in one transaction.
  - Edge Functions handle only what needs a secret key or an outside service: the AI, email, texts, Stripe and scheduled jobs.
- **One Supabase project for both apps.** That is what makes one account across Keyward and Dwella possible.
- **A shared people table.** One row per human, whether or not they have a login yet.
- **The phone keeps working offline.** The record on the phone becomes a cache that syncs. It doesn't become a screen that needs a connection.

## Decisions still open

Each one is needed by the build step shown. A recommendation is given for each.

| # | Decision | Needed by | Recommendation |
|---|---|---|---|
| D1 | Which email service sends codes, invitations and reminders | Step 4a (now testing on the built-in mailer until a domain is chosen) | Resend or Postmark. Supabase's built-in email is only for testing, sends very few messages an hour, reaches only team members, and can't send a code on the free plan (see "Email codes"). |
| D2 | Hand-built sync, or a sync service such as PowerSync | Step 6 | Hand-built (described below). Dwella's data is small and mostly add-only, so a service adds cost and a dependency for little gain. |
| D3 | Can someone use Dwella without signing in? | Step 6 | Yes, as today: the record stays on the phone until they sign in, then uploads. |
| D4 | Address service for matching homes (one building, one record) | Step 5 for basic matching, the handoff for full matching | Basic matching on a cleaned-up address to start. Choose Smarty or Google Places before the Keyward handoff. |
| D5 | What to do with the simulated cards and charges until Stripe | Step 8 | Hide the payment-history screens until Stripe. Don't sync fake cards to the database. |
| D6 | Whether to keep text messages at all now that sign-in doesn't use them | Step 10 | Keep Twilio only for optional text reminders and urgent notices, with email and push as the default. It can wait until step 10. |

---

## What replaces each part of the Express server

| Today (Express) | On Supabase |
|---|---|
| `POST /auth/request`, `/auth/verify`, `/auth/signout` | Supabase Auth: `signInWithOtp` and `verifyOtp` for email codes, `signInWithIdToken` or `signInWithOAuth` for Google and Apple, and `signOut` |
| Sessions table, in-memory sign-in codes, code rate limits | Supabase Auth sessions, plus its built-in code limits (set in the dashboard) |
| `GET /me` | Reads of `people`, `memberships` and `homes`, filtered by row-level security |
| `POST /properties` | Postgres function `create_home` |
| `GET /properties/:id` | Reads filtered by row-level security |
| Invitations, accept, change role, remove member | Postgres functions `create_invitation`, `accept_invitation`, `set_member_role` and `remove_member`. Emails go out through the `notify` Edge Function. |
| `POST /properties/:id/transfer`, `/transfers/accept` | Postgres functions `create_transfer` and `accept_transfer` |
| `/ai/scan`, `/ai/document`, `/ai/problem`, `/ai/assistant` | One Edge Function, `ai`, with the same four routes |
| `POST /dispatch/requests` | Postgres function `submit_service_request` |
| `GET /dispatch/requests/:id?token=` | Reading the request through row-level security. Being a member of the home replaces the tracking token. |
| `/dispatch` web pages | A contractor page in Dwella's web build, hosted on Vercel. Edge Functions can't serve web pages on Supabase's default domain. |
| `/provider/api/*`, `/provider/photo/:id` | Reads filtered by row-level security, the Postgres function `advance_job`, and Storage links that expire |
| `DWELLA_PROVIDERS` shared tokens | Real contractor logins: each contractor's people row is linked to their company in `provider_members` |
| `limits.ts` (in memory) | Supabase Auth limits for codes; usage tables checked by the Edge Function and Postgres functions for AI and dispatch |
| `accounts.json` and the dispatch JSON file | Postgres. Nothing is carried over: the server has never had real users. |

The only data that needs moving is what already sits on people's phones (see "Syncing the phone").

---

## Database design

### How the identity tables fit together

```
auth.users  (Supabase's own table: the login)
    │ 1:1, optional
people  ── person_roles   (client, agent, brokerage_admin, homeowner, contractor, operator)
    │
memberships (role per home)  ──  homes  ──  ownership_periods
                                   │
                                   ├── home_private      (this household's own details)
                                   ├── Dwella record tables
                                   └── Keyward tables (added by the Keyward plan)
```

- **`auth.users` is the "accounts" table** the master brief names. Supabase owns and manages it.
- **`people`** is ours. It has one row per human, and a row can exist before the person ever signs in. Examples: a seller a Keyward agent adds, or someone invited to a household. When they first sign in with that verified email, by code, Google or Apple, their login is linked to that same row.
- **Roles live at two levels.**
  - What a person is overall (agent, client, homeowner) goes in `person_roles`.
  - What they may do on one home (owner, admin, manager, member, viewer, professional) goes in `memberships`.
  - Keyward reads the first. Dwella's rules use the second.

### Shared tables (both apps)

All ids are `text`, to keep Dwella's existing on-phone ids (`cmp_…`, `own_…`) unchanged. Every table has `created_at`, plus `updated_at` set by the database on every change.

- **`people`**
  - `id`
  - `auth_user_id` (unique, can be empty)
  - `display_name`
  - `email`: a copy of the verified email from the login. This is what links a person to invitations and to rows Keyward created before they signed in.
  - `phone`: a contact number only (contractor callbacks, optional texts). It is never used to sign in or to match people.
  - `time_zone`
  - `quiet_hours_start`, `quiet_hours_end`
  - `deleted_at`
- **`person_roles`**: `person_id`, `role`, `granted_at`, `granted_by`.
- **`homes`.** These are the facts about the building, and they stay with it:
  - `id`
  - `public_id`: unique, `DW-` plus a number from a Postgres sequence
  - `property_type`
  - `address_line1`, `city`, `state`, `postal_code`
  - `address_key`: a cleaned-up address, with a unique index, for matching (D4)
  - `year_built`, `square_feet`, `climate`
  - `tenure`: a number that goes up by one at every sale (see the privacy rules below)
- **`home_private`.** One row per home and tenure, holding this household's own details: `nickname`, `photo_path`, `mailing_address`, `default_payment_method_id`. It is cleared at a sale. Today these sit on `Home` and are already left out of transfers by `redactForTransfer`.
- **`memberships`**: `id`, `home_id`, `person_id`, `role`, `relationship`, `display_name`, `billing_admin`, `expires_at`, `pending`, `added_by`. The list of allowed roles comes from the `role_permissions` table (below), so adding a role such as `agent` for the handoff is one migration.
- **`ownership_periods`**: `id`, `home_id`, `person_id` (can be empty), `owner_label`, `started_on`, `ended_on`. Rows are only ever added; they are never edited or deleted.
- **`invitations`**: `id`, `home_id`, `email`, `display_name`, `role`, `invited_by`, `token_hash`, `expires_at`, `accepted_at`.
- **`transfers`**: `id`, `home_id`, `from_person_id` (can be empty, for an agent-led closing later), `to_email`, `effective_on`, `token_hash`, `expires_at`, `accepted_at`, `accepted_by`.
- **`home_stories`.** Created empty now and filled at the closing-day handoff: `home_id`, `written_by_person_id`, `welcome_note`, `quirks`, `local_favorites`, `breaker_map` (JSON), `visibility` (always `transferable`).
- **`role_permissions`**: `role`, `permission`. It is generated from `ROLE_PERMISSIONS` in `src/core/account.ts`, and a test fails if the two ever differ. One rulebook, read by the app and the database.
- **`notifications`.** A queue of messages waiting to be sent: `person_id`, `channel` (email, sms or push), `template`, `data`, `send_after`, `sent_at`, `error`.
- **`push_tokens`**: `person_id`, `token`, `platform`.

### Dwella tables

Each record row carries `home_id` and `tenure`, and where it applies, `visibility` and `provenance`. Deleting is a soft delete (`deleted_at`) so other phones learn about it when they sync.

| Table | From the app type | Notes |
|---|---|---|
| `components` | `HomeComponent` | Specs and warranties stay as JSON, each entry with its provenance. Photos become `media` rows. |
| `timeline_events` | `TimelineEvent` | **No cost column.** Costs live in `event_costs`. |
| `event_costs` | `TimelineEvent.costCents` | Separate so the rules can hide money from roles without the `view_costs` permission. |
| `maintenance_completions` | `MaintenanceCompletion` | Costs live in `completion_costs`, for the same reason. |
| `completion_costs` | | |
| `documents` | `DocumentRef` | `storage_path` replaces `uri`. Extracted fields are JSON. |
| `media` | `MediaRef` | `storage_path` replaces `uri`. |
| `service_requests` | `ServiceRequest` | The homeowner's copy, including the packet that was shared. |
| `providers`, `provider_members` | `Provider`, plus contractor logins | `provider_members` links contractors' people rows to their company. |
| `dispatch_jobs`, `dispatch_job_history` | Dispatch `StoredRequest` | The contractor's copy. It holds only the packet, never a link to the home record. |
| `subscriptions` | `PropertySubscription` | One per home. **Only the server writes these** (trial function, Stripe webhook, agent gift), so the app can't give itself Dwella+. |
| `care_visits` | `CareVisit` | Written by the server. |
| `ai_usage` | `UsageState` | One row per AI call that counts against an allowance. Used for limits and monthly allowances. |
| `waitlist_entries` | `WaitlistEntry` | Inserted by an Edge Function. Keeps the three consents as separate columns. |
| `share_links` | | Token-protected links to the buyer-facing record, for selling later. |

**Not stored in the database:** the schedule, the health score and the forecast. They stay calculated on the phone from the record, as today. Assistant chat history stays on the phone too, as it does now.

### Keyward tables

Keyward's plan creates its own tables: agents, brokerages, clients, journeys, check-ins and billing. They point at `people.id` and `homes.id`. This plan only makes sure those two tables are ready to be pointed at.

### Privacy rules, built into the tables

- **The money stays with the person.** Costs are in their own tables, readable only with `view_costs` and only within the current tenure. Managers and viewers never receive them, not even hidden.
- **Private entries stay with the seller.** Every record row is stamped with the home's `tenure` when it is written. A row marked `private` (and every cost row) can be read only while its tenure is the home's current tenure. A sale adds one to `tenure`, so the buyer inherits the transferable work and none of the private history. This is the database version of `redactForTransfer`.
- **Before the transfer completes, the seller is offered an export** of their full record, including private entries and costs. They lose access once the sale goes through.
- **People's contact details stay hidden.** People see their own `people` row. Members of a household see each other's names through `memberships.display_name`, not each other's email or phone. Keyward adds its own rule for agents seeing their clients.

---

## Permissions and row-level security

Row-level security is switched on for every table. Nothing is readable or writable unless a rule allows it. Edge Functions use the service key only when they must, such as for webhooks and scheduled jobs.

**One permission check, in the database:**

```sql
-- Mirrors permissionsFor() in src/core/account.ts.
create function app.can(p_home text, p_permission text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.memberships m
    join public.role_permissions rp on rp.role = m.role
    where m.home_id = p_home
      and m.person_id = app.current_person_id()
      and not m.pending
      and (m.expires_at is null or m.expires_at > now())
      and (rp.permission = p_permission
           or (m.billing_admin and p_permission in ('view_billing','manage_billing','view_plan')))
  );
$$;
```

`app.current_person_id()` looks up the people row for `auth.uid()`. Contractor access ends at `expires_at` because the clock is checked on every read; no cleanup job is needed.

**The rules, by table:**

| Table | Read | Write |
|---|---|---|
| `homes` | `can(id,'view_record')` | Update requires `edit_property`. Create and delete only through Postgres functions. |
| `home_private` | `view_record` and current tenure | `edit_property` |
| Record tables (`components`, `timeline_events`, `documents`, `media`) | `view_record`, and either transferable or current tenure | Add requires `add_records`. Edit and delete require `edit_records`. |
| `maintenance_completions` | Same as the record tables | `complete_tasks` |
| `event_costs`, `completion_costs` | `view_costs` and current tenure | `view_costs` |
| `memberships`, `ownership_periods` | `view_record` | Only through Postgres functions (last-owner check, transfer rules) |
| `invitations`, `transfers` | The sender, with `manage_members` or `transfer_property`, or the recipient with a matching verified email | Only through Postgres functions |
| `subscriptions`, `care_visits` | `view_benefits` or `view_plan` | Server only |
| `service_requests` | `view_record` | `request_service`, through `submit_service_request` |
| `dispatch_jobs` and their history | Members of the job's provider | Only through `advance_job`, which enforces the existing status rules from `src/dispatch/contract.ts` |
| `people` | Your own row | Your own row: name, contact phone, time zone and quiet hours. Email changes through Supabase Auth. |
| `notifications`, `ai_usage`, `waitlist_entries` | Your own rows (`ai_usage`), otherwise none | Server only |

**Files (Supabase Storage):**
- Two private buckets: `home-files` for documents and photos on a record, and `dispatch-files` for photos contractors add.
- The read rule for a file looks up the record row that points at it and applies that row's rule. A private invoice is hidden in Storage exactly as it is in the table.
- A third bucket, `uploads`, holds photos sent for identification before they become part of the record. Each person can use only their own folder, and a cleanup job empties it after 7 days.

**Steps that must happen together are Postgres functions, each one transaction:**
- `create_home`: the home, the owner membership, an ownership period (owners only), `home_private`, and a free subscription.
- `create_invitation` and `accept_invitation`.
- `set_member_role` and `remove_member`, with the last-owner check from `canRemoveMember`.
- `create_transfer` and `accept_transfer`: close the old period, open the new one, replace memberships, add one to tenure, clear `home_private`.
- `start_trial`: once per home, at the end of the guided scan.
- `submit_service_request`: validates the request, applies the daily limit, and sets priority from the plan.
- `advance_job`.

Each one checks `app.can(...)` itself, and queues any email in `notifications`.

**Testing the rules:**
- Automated database tests, using pgTAP through the Supabase CLI, sign in as each kind of person and try every table:
  - owner, household admin, manager, member, viewer
  - a contractor before and after their access expires
  - a stranger
  - the previous owner and the buyer after a sale
  - an agent, once that role exists
- A rule change without a matching test fails review.

---

## Logins

Three ways to sign in, all creating the same kind of Supabase account:
1. a six-digit code by email
2. Sign in with Google
3. Sign in with Apple

Passkeys come later (below). There is no sign-in by text message.

### Email codes

- `signInWithOtp({ email })`, then `verifyOtp`. The email template is changed to send the six-digit code rather than a link. Dwella's current screen already expects a code.
- Six digits, the same as today. Set Supabase's rate limits for sending and checking codes in the dashboard to roughly match today's (five codes an hour per address).
- Needs the email service (D1) connected to Supabase Auth as its mail server. The built-in mailer is for testing only.
- **Until D1, the email holds a link, not a code.** On the free plan with Supabase's built-in mailer, the email templates can't be changed, and the default sign-in email carries a link. So the code field also accepts that link, pasted, and verifies the token inside it (`src/auth/emailSignIn.ts`). Once D1 is connected:
  - set the template from `supabase/templates/email_code.html` (uncomment `auth.email.template` in `supabase/config.jsonc` and run `supabase config push`)
  - remove the paste-a-link hint from `app/auth/email.tsx`
- **The built-in mailer only delivers to members of the Supabase organization's team**, and only a few emails an hour. Test with a team member's address.
- **Settings live in `supabase/config.jsonc`** and are applied with `npx supabase config push`: six digits, 10-minute expiry, one email per address per minute, and 30 code checks per 5 minutes per IP address. Run `npx supabase config pull` first if the dashboard was changed by hand.

### Sign in with Google

- **Phone app:** the native Google sign-in sheet (`@react-native-google-signin/google-signin`). It returns a Google ID token, which goes to `signInWithIdToken({ provider: 'google', token })`. There's no browser redirect.
- **Web:** `signInWithOAuth({ provider: 'google' })`, which redirects to Google and back.
- **Setup:**
  - A Google Cloud project with OAuth clients for web, iOS and Android, and a consent screen that shows Dwella's name and logo.
  - Turn on the Google provider in Supabase.

### Sign in with Apple

- **iPhone:** the native Apple sheet (`expo-apple-authentication`). It returns an Apple ID token and a nonce, which go to `signInWithIdToken({ provider: 'apple', token, nonce })`.
- **Web and Android:** `signInWithOAuth({ provider: 'apple' })` through an Apple Services ID.
- **Setup:**
  - An Apple Developer Program membership.
  - An App ID with Sign in with Apple, a Services ID, and a signing key (`.p8`).
  - Turn on the Apple provider in Supabase.
- **The web and Android route needs a secret that expires every six months.** Generate a new one from the `.p8` key before it lapses, and put it on the operator calendar. The iPhone route doesn't need it.
- **Apple's App Store rules** require Sign in with Apple when Google sign-in is offered, so the two ship together.

### What changes for the app because of Google and Apple

- **Native sign-in doesn't run in Expo Go.** The Google and Apple sign-in modules need a development build of the app (made with Expo's build service, EAS). Email codes still work in Expo Go and on the web.
- **Web redirects need two changes:**
  - The web build must read the session from the address it returns to. Turn on `detectSessionInUrl` for the web only; step 1 set it off everywhere.
  - Add the Vercel domain and `localhost` to Supabase's list of allowed redirect addresses.
- **Apple users may hide their email.** Apple users can choose "Hide My Email," which gives Dwella a private relay address. That address won't match an invitation or a Keyward client record sent to their real email.

### One person, one account

- **Automatic linking.** Supabase links sign-ins that share a verified email. Someone who used an email code and later taps Google with the same address gets the same account.
- **Manual linking.** Turn on Supabase's manual linking so the profile screen can offer "Also sign in with Google / Apple" (`linkIdentity`). That covers a Google or Apple account under a different address, including Apple's private relay.
- **Separate logins by mistake.** If someone still ends up with two logins, an operator-only function merges them. The sign-in screen says "Used Keyward or Dwella before? Use the same email or account" to make that rare.

### The people row

- A database trigger runs when a login is created. It links the login to an existing `people` row with the same verified email and no login yet, such as an invited household member or a seller an agent added. Otherwise it creates a new people row.
- Linking uses verified email addresses only. Email codes, Google and Apple all prove the address. Never match on name.
- An invitation sent to someone's real email can be accepted from an Apple relay address only after they link the two (manual linking above), or by entering the invitation code while signed in.

### Passkeys (later)

- Add passkeys as an extra way into an existing account: "Add a passkey" on the profile, then "Sign in with a passkey" on the sign-in screen.
- Supabase Auth has passkey support in beta (`registerPasskey`, `signInWithPasskey`), with the app-side part still marked experimental. Wait until it is stable, and confirm it works in React Native, before building it.
- **Setup:**
  - A domain Dwella controls, used as the passkey's home (the "relying party").
  - Apple and Android files on that domain that tie it to the app (`apple-app-site-association` and `assetlinks.json`).
  - Changing that domain later invalidates every existing passkey, so choose it once.

### On the phone, the session is stored encrypted

Done in step 1 (`src/supabase/client.ts`): the key goes in the phone's secure storage, the encrypted session in AsyncStorage. It replaces `src/auth/session.ts`.

### Files in the app that change

- `src/auth/client.ts` and `src/auth/session.ts` are replaced by `src/supabase/client.ts`. Their "not built yet" Google and Apple buttons become real.
- `app/auth/email.tsx` moves to Supabase email codes.
- `app/auth/choose.tsx` gets working Google and Apple buttons.
- `app/claim.tsx` is rewired.
- In `src/state/store.ts`, `signIn` and `signOut` change.
- `app.json` gains the Apple and Google sign-in plugins and the iOS Sign in with Apple capability.

---

## Edge Functions

Each is written in TypeScript for Deno, kept in `supabase/functions/`, and checks the caller's Supabase login unless noted.

| Function | Job | Called by |
|---|---|---|
| `ai` | The four AI routes, moved from `server/src/index.ts` and `anthropic.ts` (details below) | The app |
| `notify` | Sends whatever is due in `notifications`: email (D1), text (Twilio) or push (Expo's push service). Respects each person's quiet hours, except for sign-in codes and emergencies. | A database webhook on new queue rows, and a cron job every few minutes as a backup |
| `reminders` | Daily: runs Dwella's schedule logic for each home and queues "due soon" and "overdue" messages. Weekly: queues summaries. | `pg_cron`, through `pg_net` |
| `waitlist` | Records a waitlist entry, with a limit per IP address. No login needed. | The app, before signup |
| `account` | `export` (the full record and files as a download) and `delete` (removes the person's private data, keeps the building's transferable record, and closes the login) | The app's profile screen |
| `record-share` | Returns the buyer-facing record for a share link. No login, but the link token is required. | The Keyward listing page, later |
| `stripe-webhook` | Updates `subscriptions` from Stripe events | Stripe, at step 8 |
| `cleanup` | Empties the `uploads` folder after 7 days. Permanently removes soft-deleted rows after 90 days. | `pg_cron` |

### The `ai` function in detail

- **Photos go to Storage first.**
  - Today the app sends up to six photos inside the request, roughly 5 MB each.
  - Instead, it uploads them to `uploads/{person_id}/…` and sends the file paths.
  - The function checks the paths are in the caller's own folder, then downloads them.
  - This keeps requests small, and photos the owner keeps don't upload twice.
- **Checks, in order:**
  1. Signed in.
  2. Has `view_record` on the home in question.
  3. Hourly limit: count of `ai_usage` rows in the last hour, default 60.
  4. Monthly allowance for the home's plan, from `src/core/entitlements.ts`. For example, five questions a month on Free.
  5. Only then call the model, and add an `ai_usage` row.
  - Questions answered straight from the record never reach the function, so they never count, as today.
- **Prompts and schemas stay shared.** The function uses `src/ai/prompts.ts` and `src/ai/schemas.ts`, the same files the app uses.
- **Time limits:**
  - An Edge Function must start responding within 150 seconds. It can run 150 seconds in total on the free plan and 400 on Pro.
  - Problem triage runs at extra-high effort, so measure it first.
  - If it runs long, send the response as a stream, or lower the effort for photo-only triage.
  - The app's own 90-second timeout in `src/ai/client.ts` needs to match.
- **The Anthropic key** is set with `supabase secrets set` and never leaves the server, as today.

### Sharing Dwella's core code with Edge Functions

The `ai`, `reminders` and `account` functions need code from `src/core/` and `src/ai/`.

First task of step 7: confirm the Supabase CLI can bundle those files straight from `../../src/...`. Deno is stricter than the app's bundler about file extensions on imports.

If it can't, a small script copies `src/core` and `src/ai` into `supabase/functions/_shared/` before each deploy, and a test fails if the copy is out of date. Either way, there is still one source of truth.

---

## Syncing the phone

### Goals

- The app works in a basement with no signal, exactly as today.
- Everything a signed-in owner records reaches the database, and from there their household's other phones.
- A buyer inherits the transferable record through the database at a sale.
- The database rules decide what syncs. The app can never write something the rules would refuse.

### How it works (D2: hand-built)

1. **The store stays.** Zustand plus AsyncStorage remains the copy the screens read, so every screen and calculation keeps working unchanged.
2. **An outbox.**
   - Every store action that changes the record also adds an entry to a saved `outbox`: table, row id, the full row, and the time.
   - New rows keep their phone-made ids, so nothing needs renumbering.
   - New ids switch to `expo-crypto` random UUIDs, with the same prefixes, so two phones can never collide.
3. **Push.**
   - When signed in and online, the app sends the outbox in order: homes first, then components, then events and the rest.
   - Each entry is sent as an insert-or-update.
   - Photos and documents upload to Storage before the row that points at them.
   - If the rules refuse a write (for example, a member whose access was removed), the entry is dropped and the owner is told plainly. It is not retried forever.
4. **Pull.**
   - For each home, the app asks for rows changed since its last pull, using `updated_at` with a small overlap, and merges them into the store.
   - Soft-deleted rows remove the local copy.
   - It pulls when the app opens, when it comes back to the foreground, after a push, and on pull-to-refresh.
   - Live updates between household members (Supabase Realtime) can come later.
5. **Conflicts.**
   - The last change to reach the server wins, row by row. The database sets `updated_at`, so the phones' clocks don't matter.
   - Most of the record is added rather than edited (events, completions, documents), so real conflicts should be rare.
   - Edits to a component are where they can happen, and the latest edit to arrive wins.
6. **Losing access.** When the app learns that a membership ended (removed, expired or sold), it deletes that home's cached rows from the phone.

### Moving existing records off the phone

- **Version 6 of the store adds the outbox, the pull cursors, and a "synced" flag on each home.**
- **The first time someone signs in with Supabase**, any home on the phone that isn't in the database is offered for upload: "Back up 412 Marsh Point Lane to your account?"
  - Saying yes calls `create_home` with the existing home id, then sends every record row through the outbox.
  - The phone's public id is kept if no other home uses it, otherwise the database issues a new one. These ids have never left the phone, so nothing printed is affected.
  - Photos saved inside the record (home photos) and files on the phone are uploaded to Storage, and their paths replace them.
- **The sample home (`DW-829173`) never uploads.**
- **Duplicate check.** If `create_home` finds a home already registered at the same cleaned-up address, it stops and offers to join that home instead. That join needs an invitation or transfer from the current owner. One building, one record.
- **Billing state:**
  - Plans and trials are re-created on the server: a trial already in progress carries over with its original dates.
  - Simulated cards and charges are not uploaded (D5).

### Files that change

- `src/state/store.ts`: actions add to the outbox; version 6 migration; sign-out clears synced homes from the phone.
- New `src/sync/`: outbox, push, pull, merge, file upload. All pure logic, with Vitest tests.
- `src/ai/client.ts` and `src/dispatch/client.ts`: call Supabase instead of the Express server.

---

## Hosting and environments

- **Two Supabase projects:** `dwella-keyward-dev` for building and testing, and `dwella-keyward-prod` for real users. Keyward uses the same two.
- **Plan:**
  - Production needs Supabase Pro for daily backups (a master-brief requirement), no pausing when idle, and the longer Edge Function time limit.
  - Development can start on the free plan, which pauses after about a week without use.
- **Migrations and functions** live in the Dwella repo under `supabase/` (`supabase init`). Every database change is a migration file; nobody edits tables in the dashboard. Keyward's migrations go in the same project. Agree with the Keyward work which repo is the source of truth for shared tables. Recommendation: Dwella's, since it creates them first.
- **Local development:**
  - The Supabase CLI's local stack needs Docker Desktop (it runs on Windows 10 Home through WSL 2).
  - Without Docker (the current setup), build against the project: `npx supabase db push --remote` applies migrations, and `npm run db:test` runs the pgTAP tests in `supabase/tests/database` through `supabase db query --remote` (`scripts/run-db-tests.mjs`). Every test file runs inside `begin … rollback`, so tests leave nothing behind. `supabase test db` itself needs Docker even for a remote database.
  - After changing `ROLE_PERMISSIONS` in `src/core/account.ts`, run `npm run db:role-permissions` to write the matching migration. A unit test fails until you do.
- **App hosting:** the web build (`npm run build:web`) goes to Vercel. It includes the contractor page. Phone apps go through Expo's build service (EAS) later.
- **Secrets:** Anthropic, the email service, Stripe and (if D6 keeps texts) Twilio keys live in Supabase function secrets. The Google OAuth secret and the Apple `.p8` key go into Supabase Auth's provider settings and are kept offline as well. The app only ever holds the project URL and the publishable key, which row-level security makes safe to ship.

---

## Build steps

Each step ends with all tests passing (`npm test`, `npm run typecheck`, plus database tests from step 2 on). Each step is its own pull request, and the app keeps working after every one.

The Express server stays in the repo and keeps working until step 12, so nothing breaks halfway.

**Step 0: Set up.**
- Create the `main` branch from `claude/home-digital-os-app-oi3pi0` and make it the default. Delete `claude/dwella-security-hardening`.
- Create the Supabase project. Decide D1.
- Twilio is no longer needed for sign-in. It waits for D6 at step 10.
- *Done when:* the repo has a `main` branch and both projects exist.

**Step 1: Supabase in the repo.**
- `supabase init`, with the `supabase/` folder (migrations, seed, functions, tests).
- Add `@supabase/supabase-js` and the encrypted session storage to the app, in `src/supabase/client.ts`.
- Add `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` to `.env.example`. Use the publishable key (`sb_publishable_…`), which Supabase now recommends over the legacy anon key.
- *Done when:* the app can reach the dev project, and nothing else changes yet.

**Step 2: Shared tables, permissions, rules.**
- Migrations for:
  - the tables: `people`, `person_roles`, `homes`, `home_private`, `memberships`, `ownership_periods`, `invitations`, `transfers`, `home_stories`, `role_permissions`, `notifications`, `push_tokens`
  - the public-id sequence
  - `app.current_person_id()` and `app.can()`
  - row-level security on all of them
  - the trigger that links a new login to a people row
- Add a script that generates `role_permissions` from `src/core/account.ts`, and a test that fails if they differ.
- Add database tests for every role.
- *Done when:* the database tests prove each role sees and changes exactly what the permission matrix says.

**Step 3: Dwella record tables and files.**
- Migrations for all Dwella tables, including separate cost tables and the tenure stamp.
  - Built in this step: the home-record tables (`components`, `timeline_events`, `event_costs`, `maintenance_completions`, `completion_costs`, `documents`, `media`, `service_requests`), plus `component_notes` and `completion_notes`, which keep personal notes from passing to the next owner, as `redactForTransfer` does.
  - The other tables come with the steps that use them: `ai_usage` in step 7, `subscriptions` and `care_visits` in step 8, providers and dispatch in step 9, and `waitlist_entries` and `share_links` in step 11.
  - Photos have no visibility in the app. `media.visibility` defaults to transferable, and sync (step 6) marks a photo private when everything it belongs to is private.
  - `service_requests` is read-only for the app until `submit_service_request` (step 9).
- Create the three Storage buckets, with rules that follow the record rows.
- Add database tests for costs, private entries across a sale, and files.
- *Done when:*
  - a test sale shows the buyer seeing transferable work and none of the seller's costs or private entries
  - a manager sees no costs
  - a private invoice file is unreadable by the buyer

**Step 4a: Email-code sign-in.**
- Turn on email codes in Supabase Auth with the email service (D1). Change the email template to send a code and set the rate limits.
- Rebuild the email sign-in screen on Supabase.
- Remove `src/auth/client.ts` and `src/auth/session.ts`.
- *Done when:*
  - you can sign in with an email code on a phone (Expo Go is fine) and on the web
  - signing in as an invited person links to their existing people row
  - the session survives restarting the app

**Step 4b: Sign in with Google and Apple.**
- **Deferred (December 2026)** until the Apple Developer Program membership is set up. Apple's App Store rules mean Google and Apple ship together, so both wait. Step 5 onward uses email sign-in and does not depend on this step.
- **Before this step:** an Apple Developer Program membership and a Google Cloud project.
- Create the Google OAuth clients (web, iOS, Android) and the Apple App ID, Services ID and `.p8` key. Turn on both providers and manual identity linking in Supabase. Add the redirect addresses.
- Native sign-in on the phone, through `@react-native-google-signin/google-signin` and `expo-apple-authentication` with `signInWithIdToken`. Redirect sign-in on the web, with `detectSessionInUrl` on for the web only.
- Make the first EAS development build, since native sign-in doesn't run in Expo Go.
- Add "Also sign in with Google / Apple" to the profile (`linkIdentity`).
- Put the Apple secret's six-month renewal on the operator calendar.
- *Done when:*
  - Google and Apple sign-in work on an iPhone, an Android phone and the web
  - Google with the same email as an existing email-code account lands in that same account
  - an Apple "Hide My Email" account can be linked to an existing account from the profile
  - Apple and Google are offered together on iOS

**Step 5: Homes and households.**
- Postgres functions: `create_home` (with the address duplicate check), `create_invitation`, `accept_invitation`, `set_member_role`, `remove_member`, `create_transfer`, `accept_transfer`.
- Connect the household screens, the transfer flow, and `app/claim.tsx`, so codes really join a home.
- Invitation and transfer emails are queued in `notifications`. Until `notify` exists in step 10, they show in the dev project's queue table.
- As built:
  - Invitation and transfer codes are 12 characters (`XXXX-XXXX-XXXX`), single use, tied to one verified email, and stored only hashed. Until step 10 sends email, the person who made the code sees it in the app and passes it on.
  - An invited person appears straight away as a pending member. Someone with no login yet gets a people row that their login links to when they sign up.
  - `create_home` keeps the phone's home id and, when free, its public id, and is safe to repeat. A home is registered the first time its household or transfer screen opens while signed in. The sample home never is.
  - The free subscription that `create_home` should add waits for the `subscriptions` table in step 8.
  - Errors carry their own codes (DW401, DW403, DW404, DW409, DW410, DW422) and are worded for people.
  - A person who joins or buys sees the home, its household and its ownership history. The equipment and history arrive with sync in step 6, which also clears a seller's phone.
- *Done when:*
  - an owner on one phone invites a member on another, who joins the same home
  - an owner transfers a home to a buyer, who receives it with the same public id

**Step 6: Sync.**
- Build `src/sync/` (outbox, push, pull, merge, file upload) with Vitest tests.
- Store version 6 migration, and the "back up this home" upload of existing records.
- Removed access clears the phone's copy.
- *Done when:*
  - a record built offline appears on a second signed-in phone after reconnecting
  - deleting on one phone removes it on the other
  - a phone with an existing local record uploads it intact, with every count matching
  - the sample home stays local

**Step 7: AI on Edge Functions.**
- First, test whether the shared code can be bundled straight from `src/` (see above).
- Then build the `ai` function with the four routes, photos sent as Storage paths, and the login, permission, hourly-limit and monthly-allowance checks. Write the `ai_usage` rows.
- Measure problem triage against the time limits.
- Point `src/ai/client.ts` at the function. The claude.ai artifact mode stays as the fallback, as today.
- *Done when:*
  - scanning a nameplate, reading an invoice, triaging a problem and asking a question all work through Supabase
  - the Free plan's limits are enforced by the server

**Step 8: Plans on the server.**
- `subscriptions` and `care_visits` written only by the server.
- `start_trial` Postgres function. The app reads its plan from the database. Entitlements are still worked out by `src/core/entitlements.ts`.
- Hide the simulated payment screens (D5).
- *Done when:* the app cannot give itself Dwella+ by editing its local store, and the server's limits match what the app shows.

**Step 9: Dispatch.**
- Tables `providers`, `provider_members`, `dispatch_jobs` and their history.
- Postgres functions `submit_service_request` (with the daily limit) and `advance_job` (with the existing status rules).
- Contractor photos in `dispatch-files`.
- A contractor page in the web build: contractor sign-in through Supabase, their queue, and one page per job. It replaces `server/src/dispatch/web.ts`.
- New jobs queue a notice to the contractor.
- *Done when:* a homeowner sends a request, a contractor signs in, quotes, schedules and completes it, and the homeowner sees each status. A contractor can't see any other company's jobs, or any home record beyond the packet.

**Step 10: Messages and scheduled jobs.**
- `notify` (email, text, push, with quiet hours) and push-token registration in the app (`expo-notifications`).
- `reminders` (daily due-soon and overdue, weekly summary) on `pg_cron`, and `cleanup`.
- *Done when:*
  - invitations, transfers and maintenance reminders actually arrive by email, text or push
  - nothing but sign-in codes and emergencies is sent during quiet hours

**Step 11: Personal-data controls and the waitlist.**
- `account` export and delete.
- The `waitlist` function.
- `record-share` links, built on `redactForTransfer` and the tenure rules.
- *Done when:*
  - a person can download everything and delete their account
  - the building's transferable record survives the deletion
  - a share link shows the buyer-facing record and nothing private

**Step 12: Retire Express and go live.**
- Delete `server/` and the Express-only code: `src/core/signinCodes.ts`, `src/core/rateLimit.ts` and their tests, if nothing else uses them.
- Update `README.md`, `DWELLA-BRIEF.md` and the master brief's "Shared back end" section.
- Set up the production project: run the migrations, set the secrets, turn on Pro with daily backups, add uptime alerts on the functions.
- Deploy the web build to Vercel.
- *Done when:* Dwella runs with no Express server, against production, with backups on.

**Later: passkeys.** Once Supabase's passkey support is stable and confirmed to work in React Native:
- Choose the passkey domain (once, for good).
- Publish the Apple and Android association files on it.
- Add "Add a passkey" to the profile and "Sign in with a passkey" to the sign-in screen, as an extra way into existing accounts.
- *Done when:* someone can add a passkey on a phone and sign in with it on both the phone and the web.

**After this plan:** Keyward adds its tables to the same project and signs in with the same Supabase Auth (Keyward plan, step 3). The closing-day handoff (the agent role on a home, home stories, agent branding, gifted Dwella+) and the verified record for selling build on `transfers`, `home_stories`, `share_links` and the tenure rules created here.

---

## Risks to watch

- **Slow AI calls.** Extra-high-effort triage may come close to the Edge Function time limits. Measure in step 7, stream if needed, and use Pro in production.
- **Code that won't bundle.** Deno may refuse the app's import style. The copy-script fallback is planned.
- **Sync bugs lose trust fast.** The record is the product. The sync logic needs thorough tests, including a phone offline for days and two phones editing the same component. The upload in step 6 must be checked against counts before the "synced" flag is set.
- **Duplicate homes.** Until a real address service is chosen (D4), matching on a cleaned-up address will miss spelling differences. Keep the duplicate check and a manual merge tool on the operator side.
- **Two logins for one person.** The usual cause will be Apple's "Hide My Email," or a Google account under a different address from the one Keyward or an invitation used. Manual linking, the sign-in prompt and the merge function handle it. Don't auto-merge on name.
- **Apple's six-month secret.** If it lapses, Sign in with Apple stops working on the web and Android. The operator calendar reminder is the guard.
- **Native sign-in needs development builds.** From step 4b on, testing Google and Apple on a phone needs an EAS development build, not Expo Go.
- **Rules drifting apart.** `role_permissions` and `src/core/account.ts` must stay identical. The test in step 2 is the guard.
- **Supabase's built-in email limits** will block real users until D1 is connected.

## Rules for this work

- Never break the shared home record or one-account sign-in. Every change to shared tables is checked against what Keyward needs.
- One building, one record. Every path that attaches a person to a home checks for an existing home first.
- Never present an estimate as a fact. Provenance is a column on every table that holds facts.
- Private entries and costs never reach a buyer, a contractor, or a role without `view_costs`. They are hidden by the database, not just by the screen.
- No secret key in the app. Only the project URL and anon key ship.
- Every table has row-level security on and a test proving it.
- Run all tests after every change.
