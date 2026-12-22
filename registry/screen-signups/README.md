# Screen sign-ups by email domain

This Neon Function decides whether each new Managed Better Auth sign-up goes through. It runs on the blocking `user.before_create` webhook, so Managed Better Auth creates the user only if the function allows it. Use it to limit sign-ups to your company's email domains or to block disposable email providers. Routing uses [Hono](https://hono.dev).

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new screen-signups
```

The CLI writes `functions/screensignups/index.ts` and declares the function in `neon.ts`. It also sets `auth: true` in `neon.ts`. The deploy below turns Managed Better Auth on for the branch, and Neon then sets `NEON_AUTH_JWKS_URL`. The function uses that URL to check each webhook's signature.

## Set the rules

The rules are two lists at the top of `functions/screensignups/index.ts`. The function needs no environment variables.

- `ALLOWED_DOMAINS`: Leave it empty to allow any domain that isn't blocked. Add domains, such as `"acme.com"`, to allow only those domains and their subdomains.
- `BLOCKED_DOMAINS`: Domains to reject. It starts with a short list of disposable email providers.

The function compares domains without regard to case, and a domain in either list also matches its subdomains.

## Deploy

```bash
neon deploy
neon functions get screensignups
```

Fetch the branch's signing keys once before the first sign-up:

```bash
source .env.local
curl -s "$NEON_AUTH_JWKS_URL" > /dev/null
```

Managed Better Auth creates its signing key on first use. If a webhook comes first, Managed Better Auth signs it with a key it never publishes, and the function rejects it. That first sign-up then fails with `WEBHOOK_DELIVERY_FAILED`. Fetching the keys first avoids that.

Point the branch's Managed Better Auth webhook at the function. Subscribe to this event only, because Managed Better Auth allows one webhook URL per branch and a blocking event needs an allow or deny answer. The URL from `neon functions get` already ends in `/`, so add `before-create` to it:

```bash
neon neon-auth config webhook update --enabled \
  --url https://<function-host>/before-create \
  --enabled-events user.before_create \
  --timeout 10
```

Replace `<function-host>` with the host from `neon functions get screensignups`, for example `br-example-123456-screensignups.compute.c-1.us-east-2.aws.neon.tech`. The webhook URL must be HTTPS and must not redirect.

If the webhook can't reach the function, Managed Better Auth blocks the sign-up with `WEBHOOK_DELIVERY_FAILED`. Every sign-up fails until the URL is right, so test right after you set it.

## Test it

Managed Better Auth only accepts API sign-ups from an `Origin` it trusts. Add your app's origin first, including the scheme:

```bash
neon neon-auth domain add https://your-app.example
```

Then try a sign-up from an allowed address and one from a blocked address:

```bash
curl -s -X POST "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' \
  -H "origin: https://your-app.example" \
  -d '{"email": "ada@acme.com", "password": "a-long-test-password", "name": "Ada"}'

curl -s -X POST "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' \
  -H "origin: https://your-app.example" \
  -d '{"email": "bot@mailinator.com", "password": "a-long-test-password", "name": "Bot"}'
```

The first request returns the new user. The second returns `403` with the function's message, and Managed Better Auth creates no user.

## Routes

<Operations>

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/before-create` | Managed Better Auth signature | Returns `{"allowed": true}` or `{"allowed": false, "error_message", "error_code"}` for a `user.before_create` event. |
| `GET` | `/` | None | The function name and route list. |

</Operations>

The function returns these error codes in the decision:

| `error_code` | When |
| --- | --- |
| `DOMAIN_BLOCKED` | The domain is in `BLOCKED_DOMAINS`. |
| `DOMAIN_NOT_ALLOWED` | `ALLOWED_DOMAINS` is set and the domain isn't on it. |
| `INVALID_EMAIL` | The address has no usable domain. |

## Errors

Every HTTP error is JSON with an `error` message. Managed Better Auth rejects the sign-up for any of them.

| Status | When |
| --- | --- |
| `401` | The signature headers are missing, the signature is invalid, the signing key is unknown, or the timestamp is more than five minutes off. |
| `405` | The request to `/before-create` used a method other than `POST`. |
| `413` | The body is larger than 64,000 bytes. |
| `502` | The function couldn't fetch the signing keys. |
| `503` | Managed Better Auth isn't set up on the branch. Run `neon deploy`. |

## How it works

1. The function reads the signature from the `Neon-Better-Auth-*` headers and checks it against the signing keys in `NEON_AUTH_JWKS_URL`. It rejects a request whose timestamp is more than five minutes old.
2. It checks the domain against `ALLOWED_DOMAINS`, then against `BLOCKED_DOMAINS`.
3. It returns `200` with the decision. Managed Better Auth reads the decision from the body, so the function never writes to Postgres.

Managed Better Auth rejects the sign-up when the function returns an error or an invalid response. A missing signature, an unreachable key endpoint, or a crash in the function therefore blocks the sign-up instead of letting it through.

## Ways to adapt it

Give your agent one of these prompts:

- "Change screen-signups to also reject addresses that use plus signs, such as ada+test@acme.com."
- "Change screen-signups to read the allowed domains from a Postgres table called allowed_domains."
- "Change screen-signups to reject sign-ups whose name is blank, and return a message that tells the user to add their name."

## Notes

- `user.before_create` also fires for OAuth sign-ups, such as Google or GitHub, so the same domain rules apply to them.
- The disposable list is short. Replace it with a maintained list if abuse is a problem.
- Managed Better Auth shows `error_message` to the user, so keep that text friendly.
- The function keeps no state. Managed Better Auth retries a blocking event up to three times within 15 seconds, and the same input always gets the same answer.
