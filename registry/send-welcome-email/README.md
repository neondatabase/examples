# Send a welcome email with Resend

This Neon Function sends each new user a welcome email. It listens for Managed Better Auth's `user.created` webhook, sends the email through [Resend](https://resend.com), and records the send in Postgres, so a retried webhook does not send a second email. It's built on [Hono](https://hono.dev) for routing, and the signature check uses Node's built-in crypto.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new send-welcome-email
```

The CLI writes `functions/sendwelcomeemail/index.ts`, declares the function in `neon.ts`, turns on Managed Better Auth there (`auth: true`), and adds `RESEND_API_KEY` and `WELCOME_EMAIL_FROM` to `.env.example`. The deploy below turns Managed Better Auth on for the branch. The function reads the `NEON_AUTH_JWKS_URL` that Neon sets, and uses it to check each webhook's signature.

## Configure

Create an API key in [Resend](https://resend.com/api-keys), and use a sender address on a domain you have verified there. Add both values to `.env.local`, keeping the Neon values already there:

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

Replace `<function-host>` with the host from `neon functions get sendwelcomeemail`, for example `br-example-123456-sendwelcomeemail.compute.c-1.us-east-2.aws.neon.tech`. The webhook URL must be HTTPS and must not redirect. The 10-second timeout leaves room for a cold start, which fetches the signing keys before it sends.

## Test it

Sign-ups from the API need an `Origin` your Auth settings trust. Add your app's origin first, including the scheme:

```bash
neon neon-auth domain add https://your-app.example
```

Then sign up a test user, either in your app or with the API:

```bash
curl -s -X POST "$NEON_AUTH_BASE_URL/sign-up/email" \
  -H 'content-type: application/json' \
  -H "origin: https://your-app.example" \
  -d '{"email": "test-user@example.com", "password": "a-long-test-password", "name": "Test User"}'
```

The new user's welcome email arrives within a few seconds, and the `welcome_emails` table gets one row for that user. Managed Better Auth does not send test events, so a real sign-up is the only test.

If `RESEND_API_KEY` or the sender is wrong, Resend rejects the send. The function logs `Resend rejected the email`, returns `502`, and saves the error in the user's `welcome_emails` row with `sent_at` left empty, so the next attempt tries again.

## Routes

<Operations>

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/auth-webhook` | Managed Better Auth signature | Verifies the signature, then sends the welcome email for `user.created`. Other event types return `200` without doing anything. |
| `GET` | `/` | None | The function name and route list. |

</Operations>

## How it works

1. The function checks the webhook's Ed25519 signature against the signing keys in `NEON_AUTH_JWKS_URL`, and rejects a request older than five minutes.
2. It inserts a row into `welcome_emails` keyed by the user ID. If the row already exists and `sent_at` is set, the function returns `200` and sends nothing.
3. If the row exists but has no `sent_at`, another delivery is still sending, so the function returns `503` and Neon delivers the event again. A claim that's more than 10 seconds old with no `sent_at` belongs to an invocation that stopped mid-send, and the next attempt takes it over. Resend's idempotency key stops a second copy if that earlier send did go out.
4. Otherwise it sends the email through Resend with an idempotency key derived from the user ID, then sets `sent_at`. If Resend rejects the email, the function keeps the row, records the error in `last_error`, returns `502`, and makes the claim free, so the next delivery can try again.

The subject and text sit at the top of `functions/sendwelcomeemail/index.ts`.

## Ways to adapt it

Give your agent one of these prompts:

- "Change the welcome email in send-welcome-email to mention my product's free trial, and add a button that links to /get-started."
- "Change send-welcome-email to send the email through Postmark instead of Resend."
- "Change send-welcome-email to also add the new user to a Loops audience."

## Notes

- Managed Better Auth allows one webhook URL per branch. If you also want the `user.before_create` sign-up check from the `screen-signups` template, run both handlers from one function.
- Managed Better Auth makes up to three attempts within 15 seconds for a `5xx` or a timeout, and doesn't retry a `4xx`. After the last attempt the event is gone, so find users who never got a welcome with `SELECT user_id, email, last_error FROM welcome_emails WHERE sent_at IS NULL`, and send those yourself. See [Retry behavior](https://neon.com/docs/auth/guides/webhooks#retry-behavior).
- Sign-up is open by default and doesn't require a verified email, so anyone can make your app send one welcome email to any address by signing up with it. To limit that, require verification with `neon neon-auth config email-password update --require-email-verification`, or turn off public sign-up with `--disable-sign-up` if you invite users.
