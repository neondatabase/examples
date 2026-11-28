# Screen sign-ups by email domain

This Neon Function decides whether each new Managed Better Auth sign-up goes through. It runs on the blocking `user.before_create` webhook, so the user is not created unless the function allows it. Use it to limit sign-ups to your company's email domains, or to block disposable email providers. It's built on [Hono](https://hono.dev) for routing.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new screen-signups
```

The CLI writes `functions/screensignups/index.ts`, declares the function in `neon.ts`, and turns on Managed Better Auth there (`auth: true`). The deploy below turns it on for the branch, and the function uses the `NEON_AUTH_JWKS_URL` that Neon sets to check each webhook's signature.

## Set the rules

The rules are two lists at the top of `functions/screensignups/index.ts`. No environment variables are needed.

- `ALLOWED_DOMAINS`: Leave it empty to allow any domain that is not blocked. Add domains, such as `"acme.com"`, to allow only those domains and their subdomains.
- `BLOCKED_DOMAINS`: Domains to reject. It starts with a short list of disposable email providers.

## Deploy

```bash
neon deploy
neon functions get screensignups
```

Point the branch's Managed Better Auth webhook at the function. Subscribe to this event only. Managed Better Auth allows one webhook URL per branch, and a blocking event needs an allow or deny answer. The URL from `neon functions get` already ends in `/`, so add `before-create` to it:

```bash
neon neon-auth config webhook update --enabled \
  --url https://<function-host>/before-create \
  --enabled-events user.before_create \
  --timeout 10
```

Replace `<function-host>` with the host from `neon functions get screensignups`, for example `br-example-123456-screensignups.compute.c-1.us-east-2.aws.neon.tech`. The webhook URL must be HTTPS and must not redirect. The 10-second timeout leaves room for the first sign-up after a deploy, when the function fetches Neon's signing keys on a cold start.

If the webhook can't reach the function, Managed Better Auth blocks the sign-up with `WEBHOOK_DELIVERY_FAILED`. Every sign-up fails until the URL is right, so test right after you set it.

## Test it

Sign-ups from the API need an `Origin` your Auth settings trust. Add your app's origin first, including the scheme:

```bash
neon neon-auth domain add https://your-app.example
```

Then try a sign-up from an allowed address, and one from a blocked address:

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

The first request returns the new user. The second returns an error with the message from the function, and no user is created.

If the first sign-up after a deploy fails with `WEBHOOK_DELIVERY_FAILED`, the function was starting up. Wait a few seconds and try again.

## Routes

<Operations>

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/before-create` | Managed Better Auth signature | Returns `{"allowed": true}` or `{"allowed": false, "error_message", "error_code"}` for a `user.before_create` event. |
| `GET` | `/` | None | The function name and route list. |

</Operations>

Error codes the function returns:

| `error_code` | When |
| --- | --- |
| `DOMAIN_BLOCKED` | The domain is in `BLOCKED_DOMAINS`. |
| `DOMAIN_NOT_ALLOWED` | `ALLOWED_DOMAINS` is set and the domain is not on it. |
| `INVALID_EMAIL` | The address has no usable domain. |

## How it works

1. The function checks the webhook's Ed25519 signature and rejects a request older than five minutes. A bad or missing signature returns `401`, so the sign-up fails.
2. It checks the domain against `ALLOWED_DOMAINS`, then against `BLOCKED_DOMAINS`.
3. It returns `200` with the decision. Managed Better Auth reads the body, so the function never needs to write to Postgres.

A missing signature, an unreachable signing-key endpoint, or any error in the function rejects the sign-up. Managed Better Auth treats a failed or invalid response the same way, so the default is to fail closed.

## Ways to adapt it

Give your agent one of these prompts:

- "Change screen-signups to also reject addresses that use plus signs, such as ada+test@acme.com."
- "Change screen-signups to read the allowed domains from a Postgres table called allowed_domains."
- "Change screen-signups to reject sign-ups whose name is blank, and return a message that tells the user to add their name."

## Notes

- The disposable list is short. Replace it with a maintained list if abuse is a problem.
- A blocked sign-up returns an error to the user with `error_message`, so keep that text friendly.
- The function keeps no state. Managed Better Auth retries a blocking event up to three times within 15 seconds, and the same input always gets the same answer.
