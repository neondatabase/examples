# Paid API with MPP and Hono

This template is a pay-per-request JSON API that runs as a [Neon Function](https://neon.com/docs/compute/functions/overview). [MPP](https://mpp.dev), the Master Payment Protocol, protects `GET /resource`. Callers pay 0.01 OUSD on the Tempo testnet, and payment replay protection is shared across instances through [Lakebase Postgres](https://neon.com/lakebase).

- [Hono](https://hono.dev) handles routing and JSON responses.
- [`mppx`](https://www.npmjs.com/package/mppx), the official MPP TypeScript SDK, returns `402 Payment Required` with a payment Challenge, verifies the Credential the buyer retries with, and attaches a `Payment-Receipt` header to the paid response.
- [`pg`](https://node-postgres.com) backs [`Store.postgres`](https://mpp.dev/sdk/typescript/core/Store.postgres), so every instance sees consumed credentials. Neon injects `DATABASE_URL` from the linked branch.

The template is meant for API clients and agents, which get a JSON `402` problem document. Browsers are a rare case: `mppx` can also render an HTML payment page that hands off to Tempo Wallet, because the charge method sets `html: true`.

## Scaffold it

Install the latest Neon CLI, then create the function from the registry:

```bash
npm install -g neon@latest
neon login
neon link
neon functions new mpp-paid-api --slug paidapi
```

The CLI writes `functions/paidapi/index.ts`, declares `paidapi` in `neon.ts`, and adds `MPP_SECRET_KEY` and `MPP_RECIPIENT` to `.env.example`.

`neon.ts` passes the keys through as function env variables:

```ts
import { defineConfig } from "@neon/config/v1";

export default defineConfig({
  functions: {
    paidapi: {
      name: "Paid API with MPP and Hono",
      source: "./functions/paidapi/index.ts",
      env: {
        MPP_SECRET_KEY: process.env.MPP_SECRET_KEY!,
        MPP_RECIPIENT: process.env.MPP_RECIPIENT!,
      },
    },
  },
});
```

## Set the payment keys

<EnvironmentVariables>

- `MPP_SECRET_KEY`: A random hex string that signs payment challenges. Generate one with `openssl rand -hex 32`. Keep it server-side and never log it.
- `MPP_RECIPIENT`: A Tempo wallet address (`0x...`) that receives the payments. It's a public receiving address, not a secret, and doesn't need funds.

</EnvironmentVariables>

Add both to `.env.local`:

```bash
printf 'MPP_SECRET_KEY=%s\n' "$(openssl rand -hex 32)" >> .env.local
printf 'MPP_RECIPIENT=%s\n' "0xYourAddress" >> .env.local
```

The buyer needs Tempo testnet OUSD. See [fund a testnet wallet](https://mpp.dev/quickstart/client) in the MPP buyer quickstart. On mainnet, use a real receiving address.

## Run locally

```bash
neon dev
```

Call the URL that `neon dev` prints, which defaults to `http://localhost:8787/`:

```bash
# Describe the API
curl http://localhost:8787/

# Get the payment Challenge
curl -i http://localhost:8787/resource
```

The second request returns `402 Payment Required` with a `WWW-Authenticate: Payment` Challenge header naming the price, currency, recipient, and expiry. Check the price and payment method without paying:

```bash
npx mppx inspect http://localhost:8787/resource --json
```

To complete a payment, retry the same request with a Credential from an MPP client or wallet: `Authorization: Payment <credential>`. See the [MPP buyer quickstart](https://mpp.dev/quickstart/client) and [Testing your server](https://mpp.dev/quickstart/server#testing-your-server). A paid request returns the JSON response with a `Payment-Receipt` header.

The store creates the `mppx_store` table on first use, so there is no migration step.

## Routes

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/` | API name, price, route list, and buyer setup links |
| `GET` | `/resource` | The paid JSON response, or `402` with the payment Challenge |

Non-`GET` requests and any other path return `404`.

## Customize

The defaults are constants at the top of `functions/paidapi/index.ts`:

```ts
const CURRENCY = "0x20c0000000000000000000006a37DA5C996874BE" as const;
const PRICE = "0.01";
const PAID_PATH = "/resource";
```

- **Currency.** `CURRENCY` is OUSD on Tempo. Drop `currencies` from `tempo.charge()` to also accept the chain's fallback token. See [Tempo payment method](https://mpp.dev/payment-methods/tempo) for supported tokens.
- **Price.** `PRICE` is a decimal string in the accepted currency.
- **Network.** For mainnet, remove `testnet: true` from `tempo.charge()`. Test the full payment flow before switching to mainnet, which spends real funds.

Per-route overrides, fee sponsorship, push/pull modes, and OpenAPI discovery are covered in the [MPP server quickstart](https://mpp.dev/quickstart/server).

## Deploy

```bash
neon deploy --env .env.local
neon functions get paidapi
```

`--env .env.local` lets `neon.ts` resolve `MPP_SECRET_KEY` and `MPP_RECIPIENT` before deployment. `neon functions get` prints the function's public URL. Call the same routes there:

```bash
curl -i https://<function-url>/resource
```

## Data model

The first store use creates the replay-protection table:

```sql
CREATE TABLE IF NOT EXISTS mppx_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires DOUBLE PRECISION
);
```

`Store.postgres` records consumed credentials and settled receipts atomically, so the same Credential cannot be spent twice across instances. Expired rows can be swept with `DELETE FROM mppx_store WHERE expires <= <now in ms>`. Pass a different `table` or `keyPrefix` to `Store.postgres` if the default name collides with your schema.

## Notes

- A Neon Function URL is public. `/` is free, and only `/resource` requires payment.
- A retried `GET` with the same Credential recovers the stored receipt once, so a network retry doesn't charge twice. A third use of the same Credential is rejected with `402 credential_replayed`.
- Without `DATABASE_URL` the function falls back to in-process replay protection, which is fine for local development but not for multiple instances.
- `@modelcontextprotocol/sdk` is pinned because `mppx` lists it as an optional peer for its MCP transport. The Functions bundler resolves every import in the module graph, so the bundle fails without it even though this template only serves HTTP.
- Keep `MPP_SECRET_KEY` out of logs and transcripts. Rotating it invalidates unexpired Challenges, which is safe to do between requests.
