<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://neon.com/brand/neon-logo-dark-color.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://neon.com/brand/neon-logo-light-color.svg">
  <img width="250px" alt="Neon Logo fallback" src="https://neon.com/brand/neon-logo-dark-color.svg">
</picture>

# Getting started with Neon and Encore

This example runs a small Express API with the [Encore Cloud SDK v2](https://encore.dev/docs/quick-start). You'll write a message to local Postgres and read it back before connecting to Lakebase Postgres on Neon. You can try it locally without a cloud account or Docker.

## Run locally

Install [Node.js](https://nodejs.org/) 22.18 or later, Git, the [Encore CLI](https://encore.dev/docs/installation), OpenSSL and curl. Download the example into a new directory.

```bash
npx degit neondatabase/examples/with-encore ./with-encore
cd with-encore
npm install
npm test
```

Generate a local bearer token for the sample API. Keep this terminal open for the test requests.

```bash
TOKEN=$(openssl rand -hex 32)
printf %s "$TOKEN" | encore secret set hello.ApiToken
```

In a second terminal, open the same `with-encore` directory and run:

```bash
encore run
```

Encore starts Postgres locally, creates the `hello` database and applies the migration in `hello/migrations`. The service in `hello/hello.ts` uses Express for routing and the database declared in `hello/db.ts`. The gateway exposes only `/messages` and `/version`.

## Check the API

In the first terminal, use the local gateway. If Encore prints a different port, use it here.

```bash
BASE=http://localhost:4000/api
curl -i "$BASE/messages"
curl -i "$BASE/messages" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text":"Hello from Encore!"}'
curl -fsS "$BASE/messages" -H "Authorization: Bearer $TOKEN"
curl -fsS "$BASE/version" -H "Authorization: Bearer $TOKEN"
```

The first request returns `401`. The next one returns `201` with the new message. Find the same ID in the list and check the Postgres version.

## Use Lakebase Postgres on Neon

1. Put the app in its own Git repository. If you used `degit`, run `git init` first. Keep `secrets.user.toml` out of Git. Run `encore auth login` and `encore platform link`, then follow the prompts to link your repository. Commit the app, including the migration and manifests.
2. Create a [Neon API key](https://console.neon.tech/app/settings/api-keys). In the [Encore dashboard](https://app.encore.dev), open your app, go to **App Settings > Integrations > Neon**, and connect your account. Paste the key only in the dashboard.
3. In **Environments > Create Environment**, select your compute provider and region. To run in your own [AWS account](https://encore.dev/docs/platform/deploy/aws) or [Google Cloud project](https://encore.dev/docs/platform/deploy/gcp), connect it first. Select **Neon database** for the database. Pick **New Neon project** or **Branch from Neon project** for an isolated test. Importing an existing branch runs migrations against its data.
4. Choose manual deployment and create an environment named `neon-test`. Generate a separate token for this environment in the first terminal.

```bash
TOKEN=$(openssl rand -hex 32)
printf %s "$TOKEN" | encore secret set --env neon-test hello.ApiToken
```

Push the commit to the linked remote and deploy it to `neon-test`. Set `BASE` to the deployed gateway URL without the local `/api` prefix. Repeat the three authenticated requests with the new token and verify the inserted row on the selected Neon branch. Your local rows stay on your machine.

This sample uses one shared token. Add per-user authentication and authorization before serving real user data. Delete test resources you no longer need to avoid ongoing charges.

For a project with an existing router or Neon client, follow the [integration guide](https://neon.com/docs/guides/encore) to keep them in place.
