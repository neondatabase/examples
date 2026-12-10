# Send a welcome email with Resend

This Neon Function sends each new user a welcome email. It listens for Managed Better Auth's `user.created` webhook and sends the email through [Resend](https://resend.com). It records each send in Postgres, so a retried webhook doesn't send a second email. Routing uses [Hono](https://hono.dev), and the signature check uses Node's built-in crypto.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new send-welcome-email
```

The CLI writes `functions/sendwelcomeemail/index.ts` and declares the function in `neon.ts`. It also sets `auth: true` in `neon.ts` and adds `RESEND_API_KEY` and `WELCOME_EMAIL_FROM` to `.env.example`. The deploy below turns Managed Better Auth on for the branch, and Neon then sets `NEON_AUTH_JWKS_URL`. The function uses that URL to check each webhook's signature.

## Configure

Create an API key in [Resend](https://resend.com/api-keys). The sender address must be on a domain you have verified in Resend. Append both values to `.env.local`, which keeps the Neon values already there:

```bash
cat >> .env.local <<'EOF_ENV'
RESEND_API_KEY=re_your_key
WELCOME_EMAIL_FROM="Acme <hello@example.com>"
EOF_ENV
```

<EnvironmentVariables>

- `RESEND_API_KEY`: An API key from Resend with permission to send email.
- `WELCOME_EMAIL_FROM`: A verified sender address for the welcome email, for example `Acme <hello@example.com>`.

</EnvironmentVariables>

## Deploy

```bash
neon deploy --env .env.local
neon functions get sendwelcomeemail
```

Point the branch's Managed Better Auth webhook at the function. The URL from `neon functions get` already ends in `/`, so add `auth-webhook` to it:

```bash
neon neon-auth config webhook update --enabled \
  --url https://<function-host>/auth-webhook \
  --enabled-events user.created \
  --timeout 10
```

Replace `<function-host>` with the host from `neon functions get sendwelcomeemail`, for example `br-example-123456-sendwelcomeemail.compute.c-1.us-east-2.aws.neon.tech`. The webhook URL must be HTTPS and must not redirect. A cold start fetches the signing keys before it sends, and the 10-second timeout leaves time for that.

## Test it

Managed Better Auth only accepts API sign-ups from an `Origin` it trusts. Add your app's origin first, including the scheme:

```bash
neon neon-auth domain add https://your-app.example
```

Then sign up a test user in your app or with the API:

```bash
curl -s -X POST "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' \
  -H "origin: https://your-app.example" \
  -d '{"email": "test-user@example.com", "password": "a-long-test-password", "name": "Test User"}'
```

The welcome email arrives within a few seconds, and the `welcome_emails` table gets one row for the new user. Managed Better Auth doesn't send test events, so you have to test with a real sign-up.

If `RESEND_API_KEY` or the sender is wrong, Resend rejects the send. The function then logs `Resend rejected the email` and returns `502`. It saves the error in the user's `welcome_emails` row and leaves `sent_at` empty, so the next attempt tries again.

## Routes

<Operations>

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/auth-webhook` | Managed Better Auth signature | Verifies the signature, then sends the welcome email for `user.created`. Other event types return `200` and do nothing. |
| `GET` | `/` | None | The function name and route list. |

</Operations>

## Errors

Every error is JSON with an `error` message. Managed Better Auth retries a `5xx` and gives up on a `4xx`.

| Status | When |
| --- | --- |
| `400` | A signed `user.created` event has no user ID or email. |
| `401` | The signature headers are missing, the signature is invalid, or the timestamp is more than five minutes off. |
| `405` | The request to `/auth-webhook` used a method other than `POST`. |
| `413` | The body is larger than 64,000 bytes. |
| `502` | The function couldn't fetch the signing keys, or Resend rejected the email. |
| `503` | Resend or Managed Better Auth isn't configured, another delivery for the same user is still sending, or Postgres is unreachable. |

## How it works

1. The function reads the signature from the `Neon-Better-Auth-*` headers and checks it against the signing keys in `NEON_AUTH_JWKS_URL`. It rejects a request whose timestamp is more than five minutes old.
2. It inserts a row into `welcome_emails` for the user ID and sets `claimed_at`. If the row already has `sent_at`, the function returns `200` and sends nothing.
3. If the row exists without `sent_at`, another delivery is still sending. The function returns `503`, and Managed Better Auth delivers the event again. A `claimed_at` more than 10 seconds old means the earlier invocation stopped mid-send, so the next attempt takes over the row. If the earlier send reached Resend, Resend drops the second copy because both use the same idempotency key.
4. Otherwise the function sends the email through Resend with an idempotency key built from the user ID, then sets `sent_at`. If Resend rejects the email, the function keeps the row, saves the error in `last_error`, clears `claimed_at`, and returns `502`. The next delivery can then try again.

The subject and text are at the top of `functions/sendwelcomeemail/index.ts`.

## Ways to adapt it

Give your agent one of these prompts:

- "Change the welcome email in send-welcome-email to mention my product's free trial, and add a button that links to /get-started."
- "Change send-welcome-email to send the email through Postmark instead of Resend."
- "Change send-welcome-email to also add the new user to a Loops audience."

## Notes

- Managed Better Auth allows one webhook URL per branch. To also run the `user.before_create` check from the `screen-signups` template, handle both events in one function.
- Managed Better Auth makes up to three attempts within 15 seconds for a `5xx` or a timeout, and doesn't retry a `4xx`. After the last attempt it drops the event. Find users who never got a welcome with `SELECT user_id, email, last_error FROM welcome_emails WHERE sent_at IS NULL`, and send those yourself. See [Retry behavior](https://neon.com/docs/auth/guides/webhooks#retry-behavior).
- Sign-up is open by default and doesn't require a verified email. Anyone can sign up with someone else's address and make your app send that person one welcome email. To stop that, require verification with `neon neon-auth config email-password update --require-email-verification`. If you invite users instead, turn off public sign-up with `--disable-sign-up`.
