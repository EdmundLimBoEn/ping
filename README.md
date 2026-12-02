# Ping

Personal bot-to-iPhone push for Edmund Lim. A Cloudflare Worker accepts `POST /notify` from bots such as steve, stores a thin inbox in D1, and sends APNs alerts to phones registered by the Ping iOS app.

This repo is the Worker, the D1 schema, and a SwiftUI app with bundle id `co.sillyapps.ping`. There is no Android client.

The production API hostname is **`https://api-ping.sillyapps.co`**. `wrangler.jsonc` attaches that hostname as a Workers Custom Domain and keeps the `*.workers.dev` URL as a fallback (`workers_dev: true`). `ping.sillyapps.co` is reserved for a later landing page and is not routed in this pass.

## How it fits together

1. You create an APNs AuthKey (`.p8`) in Apple Developer and put the key, Key ID, Team ID, and bundle id on the Worker as secrets and vars.
2. Each bot gets its own secret. The Worker stores `HMAC-SHA256(BOT_KEY_PEPPER, secret)` only.
3. The iPhone app registers its APNs device token with `OWNER_SECRET`.
4. A bot posts `{title, body, tag?}`. The Worker writes the inbox, then sends a push unless mute, a muted tag, or quiet hours say otherwise.

Local `wrangler dev` cannot speak HTTP/2 to Apple. Keep `APNS_DRY_RUN=1` locally. Real pushes happen after `wrangler deploy`.

## Create the Cloudflare resources

You need a free Cloudflare account and Wrangler login.

```bash
npm install
npx wrangler login
```

`wrangler.jsonc` already points at the production D1 database `ping` (`480c8082-276a-4c73-8c37-0ec915714dbf`). Local D1 is separate and is created by `npm run migrate:local`.

```bash
cp .dev.vars.example .dev.vars
```

Set `OWNER_SECRET` and `BOT_KEY_PEPPER` to different values from `openssl rand -base64 32`.

Apply the schema:

```bash
npm run migrate:local
npx wrangler d1 migrations apply ping --remote
```

## Put APNs credentials on the Worker

In [Apple Developer > Keys](https://developer.apple.com/account/resources/authkeys/list), create a key with Apple Push Notifications enabled. Download the `.p8` once. Note the Key ID. Your Team ID is on the account membership page. The app bundle id is `co.sillyapps.ping`.

Do not commit the `.p8` or any secret.

Local file `.dev.vars` (already gitignored):

```
APNS_KEY_ID=XXXXXXXXXX
APNS_TEAM_ID=XXXXXXXXXX
APNS_P8="-----BEGIN PRIVATE KEY-----
paste-the-p8-body
-----END PRIVATE KEY-----"
APNS_DRY_RUN=1
```

`wrangler.jsonc` already sets `APNS_BUNDLE_ID` to `co.sillyapps.ping`. Change that var if you change the Xcode bundle id.

Deployed Worker (never pass secret values on the command line):

```bash
npx wrangler secret put OWNER_SECRET
npx wrangler secret put BOT_KEY_PEPPER
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_P8
```

Leave `APNS_DRY_RUN` unset in production. To force dry-run on the deployed Worker, run `npx wrangler secret put APNS_DRY_RUN` and enter `1`.

In the Apple Developer app identifier for `co.sillyapps.ping`, enable Push Notifications. In Xcode, select the Ping target, set your Team, and confirm the Push Notifications capability.

## Mint a bot key (steve)

The mint script hashes with the same HMAC the Worker uses. It prints the plaintext secret once.

Each invocation generates a new secret. Use the pepper configured for the target you are minting for.

### Local setup

```bash
node scripts/mint-bot-key.mjs steve --apply-local
```

Save the secret printed by the local invocation in the bot:

```bash
export STEVE_BOT_SECRET='png_…' # Local invocation output
export PING_URL='http://127.0.0.1:43123'
```

### Remote setup

```bash
node scripts/mint-bot-key.mjs steve --apply-remote
```

Save the secret printed by the remote invocation in the bot:

```bash
export STEVE_BOT_SECRET='png_…' # Remote invocation output
export PING_URL='https://api-ping.sillyapps.co'
```

Until the custom domain is live, you can use the `https://ping.<your-subdomain>.workers.dev` fallback that Wrangler prints.

When switching between local and remote, change both `PING_URL` and `STEVE_BOT_SECRET` together, using the saved secret for that target.

## Run the Worker locally

```bash
npm test
npm run deploy:dry-run
npm run migrate:local
npm run dev
```

`npm run dev` binds `http://127.0.0.1:43123`. Open that URL for the status page. `GET /health` returns `{"ok":true,"service":"ping"}`.

### curl from steve

With no iPhone registered, the Worker stores the inbox row and returns `push: "none"`. The notify commands below require HTTP 200 (inbox acceptance, not guaranteed iPhone delivery).

```bash
(
  result=0
  response=$(curl -sS --fail-with-body --write-out '%{http_code}' "${PING_URL%/}/notify" \
    -H 'content-type: application/json' \
    -H "authorization: Bearer $STEVE_BOT_SECRET" \
    -d '{"title":"steve","body":"deploy finished","tag":"ci"}') || result=$?
  printf '%s' "${response%???}"
  [ "$result" -eq 0 ] || exit "$result"
  [ "${response#"${response%???}"}" = 200 ]
)
```

You can put the secret in the JSON body instead of the header:

```bash
(
  result=0
  response=$(curl -sS --fail-with-body --write-out '%{http_code}' "${PING_URL%/}/notify" \
    -H 'content-type: application/json' \
    -d "{\"title\":\"steve\",\"body\":\"hello\",\"tag\":\"chat\",\"secret\":\"$STEVE_BOT_SECRET\"}") || result=$?
  printf '%s' "${response%???}"
  [ "$result" -eq 0 ] || exit "$result"
  [ "${response#"${response%???}"}" = 200 ]
)
```

Read the inbox with the owner secret (the iOS app does this too):

```bash
curl -sS --fail-with-body "${PING_URL%/}/inbox" \
  -H "authorization: Bearer $OWNER_SECRET"
```

## Register the iPhone

1. Open `ios/Ping/Ping.xcodeproj` on a Mac.
2. Set the Team on the Ping target. Keep bundle id `co.sillyapps.ping` unless you also change `APNS_BUNDLE_ID`.
3. Run on a physical iPhone. The simulator does not receive APNs.
4. In Settings, paste `https://api-ping.sillyapps.co` (or the `*.workers.dev` fallback) and the `OWNER_SECRET` value.
5. Tap Enable notifications and accept the system prompt.
6. Confirm `POST /devices` succeeded. The status line should read `Registered sandbox` for a Debug build.

Debug builds register `environment: "sandbox"` and the Worker uses `api.sandbox.push.apple.com`. Release and TestFlight builds register `production`.

If a token is rejected with `Unregistered` or `410`, the Worker deletes that device row.

## Deploy

Apply migrations to the target D1 database before publishing the Worker:

```bash
npx wrangler d1 migrations apply ping --remote
npx wrangler d1 migrations list ping --remote
```

Confirm that the migration list reports zero pending migrations on the target database, including `0005_notification_retention_counts.sql`. Stop if any migration is pending or if migration application or confirmation fails. Without `0002`, valid `POST /notify` requests can return 500 even when `GET /health` returns 200. Without `0005`, the notification retention query fails because `bot_notification_counts` is missing. The test suite applies migrations during setup, so passing tests do not confirm that production has all migrations applied.

Only after confirming zero pending migrations, publish the Worker:

```bash
npx wrangler deploy
```

`wrangler.jsonc` is already set to:

- Custom Domain `api-ping.sillyapps.co` (the Worker is the origin; Cloudflare issues the certificate)
- `workers_dev: true`, so `https://ping.<your-subdomain>.workers.dev` stays up as a fallback

Attach the `sillyapps.co` zone in the Cloudflare dashboard separately (DNS is not created from this repo). After confirming zero pending migrations as above, `npx wrangler deploy` binds `api-ping.sillyapps.co`. If that hostname already has a CNAME, delete the CNAME first — a Custom Domain cannot sit on an existing CNAME.

Point the iOS app at `https://api-ping.sillyapps.co`. Use the printed `*.workers.dev` URL only if the custom domain is not live yet. Mint steve against `--apply-remote` if you have not already.

A successful `wrangler deploy --dry-run` only proves the Worker bundles. It does not prove APNs, D1, or DNS.

## Hostnames

| Hostname | Role |
| --- | --- |
| `https://api-ping.sillyapps.co` | Production Worker API (this pass) |
| `https://ping.<your-subdomain>.workers.dev` | Fallback while DNS is attached |
| `ping.sillyapps.co` | Landing page later — do not route the Worker here |

Local `wrangler dev` still binds `http://127.0.0.1:43123`.

## TestFlight later

This pass does not upload to App Store Connect. When you are ready:

1. Add a 1024px App Icon in `ios/Ping/Ping/Assets.xcassets/AppIcon.appiconset`.
2. Replace every `[PLACEHOLDER: …]` string in the app and write your own App Store listing copy.
3. In `Ping.entitlements`, Xcode will set `aps-environment` to `production` for a distribution signing identity.
4. Archive in Xcode, upload to App Store Connect, and add the build to an internal TestFlight group.

## API

Auth:

- Bots on `POST /notify` send `Authorization: Bearer <bot-secret>` or JSON `secret`.
- The iOS app on `/devices`, `/inbox`, and `/prefs` sends `Authorization: Bearer <OWNER_SECRET>`.

| Method | Path | Who | Body |
| --- | --- | --- | --- |
| GET | `/health` | anyone | |
| POST | `/notify` | bot | `{ "title", "body", "tag?", "secret?" }` |
| POST | `/devices` | owner | `{ "token", "environment": "sandbox" \| "production" }` |
| DELETE | `/devices` | owner | `{ "token" }` |
| GET | `/inbox?limit=50` | owner | |
| GET | `/prefs` | owner | |
| PUT | `/prefs` | owner | `{ "muted", "timezone", "quiet": { "start": "HH:MM", "end": "HH:MM" } \| null, "muted_tags": ["ci"] }` |

`POST /notify` writes an inbox row for each accepted notification. Each bot may send up to 20 notifications per 60-second window; excess requests return HTTP 429 with `{"error":"rate_limited"}` before push delivery or inbox storage. `push` is `sent`, `skipped`, `none`, or `failed`. `reason` is `muted`, `muted_tag`, `quiet_hours`, `no_devices`, or `null`. The inbox may show `push: "pending"` while delivery is in progress or if its final outcome could not be recorded.

Quiet hours use the stored IANA timezone. A window with `start` after `end` wraps midnight. `start` equal to `end` disables the window.

Inbox `GET` groups rows by bot, newest first, and retains the latest 500 notifications per bot.

## Tests

From a clean checkout, run the full local verification sequence:

```bash
npm run verify
```

This installs locked dependencies with `npm ci`, generates Wrangler types using the checked-in placeholder environment file, typechecks the Worker and test TypeScript projects, runs Vitest, and runs the Wrangler deployment dry-run. It stops on the first failure. No deployment or configured database migration is performed; Vitest uses its isolated test database.

To run only the tests:

```bash
npm test
```

Covers HMAC bot auth, owner vs bot isolation, quiet hours, tag mute, global mute, and dry-run send after device registration.
