# Authentication and rate limits

**English** · [日本語](AUTH.ja.md) · [README](README.md)

The official service uses email verification. Self-hosted installations default to device tokens. Both modes use the same source code, with separate builds and databases. The official service starts with an empty database.

## Configuration

- `npm run build` builds device mode by default. Only provisioned device tokens work. Email authentication routes return `404`.
- `npm run build -- --mode email` builds email mode. It uses the Cloudflare Email Service binding and rejects device-mode tokens. There are no password registration, login, change or recovery endpoints.
- `npm run test:email` builds email mode and runs tests with mock services. Test registration overrides and the mock inbox stay out of production.

Give each environment its own database, keys, Worker name and rate limit namespaces. Keep secret values out of source files. Registration requires the `ALLOW_REGISTRATION` binding to be explicitly set to `true`. The new service does not use previous account records.

| Secret binding | Purpose |
|---|---|
| `MAIL_FROM` | Verified sender address |
| `TURNSTILE_HOST` | Hostname serving the sync API and challenge |
| `TURNSTILE_SITE_KEY` | Public Turnstile site key |
| `TURNSTILE_SECRET` | Secret for server-side Turnstile verification |
| `ADDRESS_KEY` | Identifies normalized email addresses across deployments |
| `CODE_KEY` | Authenticates challenge IDs and verification codes with separate inputs |
| `SESSION_KEY` | Signs access and refresh tokens with distinct purposes |

For each of the last three keys, encode at least 32 independently generated random bytes from a cryptographically secure source. Back up the keys and test reindexing before rotation. Losing or simply replacing `ADDRESS_KEY` breaks lookups for existing identities. Changing `SESSION_KEY` affects every active session.

## Client flow

1. When requesting a code, open `GET /v1/auth/challenge` on the API origin in an isolated window. Complete Turnstile with the action `biscuit_sync_email`. Send the resulting token as `turnstile` with `email` and `purpose` in a JSON body to `POST /v1/auth/request`. The server checks success, hostname and action through [Siteverify](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/). If verification is unavailable, the server does not send a code.
2. Send `purpose: "login"` for everyone. The server also accepts `"register"` from older clients. Both values sign in active, verified owners. When `GET /v1/info` returns `autoRegistration: true`, either value can also request a code for an unused address. The server charges the registration quota in that case and creates the account only after successful verification. Disabled, pending and unverified accounts cannot re-register. For older servers with `registration: true` and no `autoRegistration` field, retain the separate registration option. Addresses are trimmed and lowercased. Dots and plus signs are preserved. Resolve unsupported formats, duplicates or identity changes before proceeding.
3. A `202` response acknowledges the request. It does not disclose whether the account exists, is blocked, has reached its address limit or received an email. Tell the user “If this address is eligible, you’ll receive a verification code.” Keep the `challengeId` in the current session and avoid automatic resends.
4. Send the `challengeId` and the eight-digit `code` as strings to `POST /v1/auth/verify`. Preserve leading zeros. Each challenge allows up to five attempts in five minutes and can succeed once. A [D1 batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) verifies the code and issues the session together. The client cannot change the address or owner during verification.
5. Success returns `owner`, `accessToken`, `refreshToken` and `expiresIn` in seconds. Handle tokens in the main process and keep them in the OS credential store by destination and owner. An access token lasts up to one hour. The refresh window ends 30 days after the original session starts.
6. Serialize calls to `POST /v1/auth/refresh` per device. Replace both tokens, reconnect to notifications and fetch the current state. The previous pair cannot be reused. A lost response may require a new sign-in. Preserve local edits on network errors, `429` or `503`.
7. Call `POST /v1/logout` with a valid access token to revoke that device's session. Close the client WebSocket. The server rechecks existing sockets before the next notification.

## Limits and operational checks

| Scope | Limit |
|---|---|
| Per source IP | Independent limits of 6 code requests, 30 verification attempts and 90 refreshes per minute. Responses over the limit carry `429` and `Retry-After`. |
| Per recipient | One email per 60 seconds and five per rolling hour. Delivery failures consume quota. |
| All recipients | 60 emails per rolling minute and 950 per rolling 24 hours, including at most 750 registration emails. D1 serializes recipient and global reservations. |
| Authentication request body | 4,096 bytes |

[Workers rate limits](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) are approximate and local to each location. The code request and verification limits do not apply to normal sync. Invalid challenge signatures and invalid email-mode token signatures are rejected before a D1 lookup.

Authentication records do not store plaintext email addresses or codes. Subsequent delivery requests remove records at least 24 hours old in batches. Workspace content may independently contain email addresses.

A third party who completes Turnstile can still request a code. Check the effect of shared IPs and exhausted recipient quotas on legitimate sign-ins. Before opening registration, review unused authentication routes, protection against distributed traffic, monitoring, alerts and email delivery failures. Application limits do not configure a WAF.

## QA environment

`npm run build -- --mode qa` uses a separate Worker and rate limit namespaces. Set `SYNC_QA_HOST` to a dedicated hostname starting with `sync-qa.` and `SYNC_QA_DATABASE_ID` to a new QA D1 database ID. Match the ID to the intended database name before deployment. Registration, `workers.dev`, preview URLs and Worker observability are disabled. Disable message previews separately on the sending subdomain.

Use separate keys, Turnstile settings, sender subdomain and test identities for QA. Provision only the lookup values of approved test addresses. Keep customer data out of tests and never reuse QA databases or keys in production.
