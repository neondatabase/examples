# Store form submissions and notify Slack

This Neon Function takes a contact or waitlist form submission, blocks obvious spam, stores it in Postgres, and posts it to a Slack channel. Your site's form posts straight to the function from the browser, so you don't write a server route. It uses [Hono](https://hono.dev) for routing and CORS, and zod for validation.

## Scaffold it

```bash
npm install -g neon@latest
neon login
neon link
neon functions new handle-form-submissions
```

The CLI writes `functions/handleformsubmission/index.ts`, declares the function in `neon.ts`, and adds the variables below to `.env.example`.

## Configure

Create an [incoming webhook](https://api.slack.com/messaging/webhooks) for the channel that should get submissions. Append it and your site's origin to `.env.local`, which keeps the Neon values already there. All three variables are optional, so add only the ones you need:

```bash
cat >> .env.local <<EOF_ENV
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T000/B000/XXXX
ALLOWED_ORIGINS=https://example.com
EOF_ENV
```

<EnvironmentVariables>

- `SLACK_WEBHOOK_URL`: Optional. The Slack incoming webhook URL for the channel that gets each new submission. Without it, submissions are stored but not sent anywhere.
- `ALLOWED_ORIGINS`: Optional. Comma-separated origins that can post from a browser, such as `https://example.com,https://www.example.com`. A browser request from any other origin gets `403`. Leave it empty to accept any origin while you test, and set it before you go live.
- `FORM_SUBMIT_TOKEN`: Optional. Set it only if your own server forwards submissions instead of the browser. It must be at least 32 characters, for example from `openssl rand -hex 32`, and your server sends it as `Authorization: Bearer <token>`. When it's set, browsers can't post directly.

</EnvironmentVariables>

## Run locally

```bash
neon dev
```

Send a submission, as the browser would:

```bash
curl -s -X POST http://localhost:8787/submit \
  -H 'origin: https://example.com' \
  -H 'content-type: application/json' \
  -d '{"email": "ada@example.com", "name": "Ada", "message": "Add me to the waitlist"}'
```

```json
{ "id": 1, "stored": true, "notified": true }
```

`notified` is `true` only when `SLACK_WEBHOOK_URL` is a working Slack webhook. With the placeholder URL or an empty value, the row is still stored and `notified` is `false`.

## Deploy

```bash
neon deploy --env .env.local
neon functions get handleformsubmission
```

Your form posts to `/submit` on the URL that `neon functions get` prints. That URL already ends in `/`, so add `submit` to it, for example `https://br-example-123456-handleformsubmission.compute.c-1.us-east-2.aws.neon.tech/submit`.

## Routes

<Operations>

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/submit` | None, or `Authorization: Bearer <FORM_SUBMIT_TOKEN>` when that's set | Validates `{ email, name?, message? }` as JSON or form fields, stores the row, and posts to Slack. Returns `201`. |
| `OPTIONS` | `/submit` | None | Answers the browser's CORS preflight for allowed origins. |
| `GET` | `/` | None | The function name and route list. |

</Operations>

## Call it from your site

Post the form with `fetch`. Include a hidden honeypot field named `website`: people leave it empty, and a bot that fills it in gets `400`.

```html
<form id="waitlist">
  <input name="email" type="email" required />
  <input name="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" />
  <button>Join the waitlist</button>
</form>
<script>
  document.getElementById("waitlist").addEventListener("submit", async (event) => {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.target));
    const res = await fetch("https://<your-function-url>/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(fields),
    });
    event.target.replaceWith(res.ok ? "Thanks, you're on the list." : "Something went wrong. Try again later.");
  });
</script>
```

The function also reads URL-encoded and multipart fields, so `body: new FormData(event.target)` works without the `content-type` header. A plain HTML form with `action` set to the function URL works too. The browser then shows the raw JSON response, so `fetch` gives a better page.

## Errors

Every error is JSON with an `error` message.

| Status | When |
| --- | --- |
| `400` | The body isn't a JSON object or form fields, the honeypot field is filled in, the email is invalid, or a field is too long. |
| `401` | `FORM_SUBMIT_TOKEN` is set and the bearer token is missing or wrong. |
| `403` | The `Origin` header isn't in `ALLOWED_ORIGINS`. |
| `405` | A method other than `POST` or `OPTIONS` on `/submit`. |
| `413` | The body is larger than 20,000 bytes. |
| `429` | The submission went over a rate limit. `Retry-After` gives the seconds until the window resets. |
| `503` | `FORM_SUBMIT_TOKEN` is shorter than 32 characters, or Postgres is unreachable. |

## How it works

1. A browser request from an origin that isn't in `ALLOWED_ORIGINS` gets `403`. Browsers always send an `Origin` header on these posts. The function allows requests without one, such as from `curl` or a server. When `FORM_SUBMIT_TOKEN` is set, the function also checks the bearer token in constant time and rejects a missing or wrong one with `401`.
2. A non-empty `website` field returns `400`, and the function stores nothing.
3. The function trims and lowercases the email and checks the length of the name and message.
4. The function checks three fixed-window limits, in this order:
   - 10 submissions per IP address every 10 minutes
   - 5 submissions per email address every 10 minutes
   - 200 accepted submissions per hour for the whole form

   The first limit that a submission goes over returns `429` with `Retry-After`. The function doesn't count that submission against the later limits, so a flood from one address doesn't use up the form's limit. The counters use the same atomic Postgres upsert as `rate-limit-postgres`. They store a hash of each address, not the address itself. The IP address is the first `X-Forwarded-For` entry, which Neon sets to the real client address on deployed Functions.
5. The function inserts the row into `form_submissions` in the same statement that takes a slot from the whole-form limit, so concurrent submissions can't go past it. It then posts a summary to Slack. It escapes `<`, `>`, and `&` first, so a submission can't ping a channel or add links. If the Slack post fails, the row is still stored, `notified` is `false`, and `notified_at` stays empty.

## Ways to adapt it

Give your agent one of these prompts:

- "Change the fields in handle-form-submissions to take a company name and a plan, and store them in the form_submissions table."
- "Change the notify function in handle-form-submissions to send an email with Resend instead of posting to Slack."
- "Change the rate limits in handle-form-submissions to 2 submissions per address per hour."

## Notes

- The function doesn't retry a failed Slack post. The row is still stored, so find unsent submissions with `SELECT * FROM form_submissions WHERE notified_at IS NULL`.
- Add a `form_submissions` retention job if you keep personal data you no longer need.
- `ALLOWED_ORIGINS` stops other websites from posting to your form from their pages. A script outside a browser can send any `Origin` header or none. Only the honeypot and the rate limits stop those scripts, and a bot can get past a honeypot. For stronger protection, add a CAPTCHA such as Cloudflare Turnstile and verify its token in `submit`.
- Someone who rotates many IP addresses and email addresses can still reach the form-wide limit. The form then returns `429` to everyone until the hour ends. If your form must stay open, raise `FORM_LIMIT` or add a CAPTCHA.
