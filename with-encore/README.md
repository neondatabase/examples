<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://neon.com/brand/neon-logo-dark-color.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://neon.com/brand/neon-logo-light-color.svg">
  <img width="250px" alt="Neon Logo fallback" src="https://neon.com/brand/neon-logo-dark-color.svg">
</picture>

# Getting started with Neon and Encore

This example runs a small Express API with the [Encore Cloud SDK v2](https://encore.dev/docs/quick-start). You'll write a message to local Postgres and read it back before connecting to Lakebase Postgres on Neon. You can try it locally without a cloud account or Docker.

## Run locally

Install [Node.js](https://nodejs.org/) 22.18 or later, Git, the [Encore CLI v2](https://encore.dev/docs/installation), OpenSSL and curl.

Start in the `with-encore` directory of this checkout. To work in a separate repository for deployment, copy just this directory, including `.gitignore`, before installing dependencies. Check that you have [the Express routes](./hello/hello.ts), [the gateway](./api/encore.gateway.json) and [the migration](./hello/migrations/1_create_table.up.sql).

```bash
npm install
npm test
```

`npm test` type-checks the service. Use the requests below to check it against Postgres.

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

In the first terminal, use the local gateway. Replace `4000` if Encore prints a different port.

```bash
BASE=http://api.localhost:4000
curl -i "$BASE/messages"
curl -i "$BASE/messages" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text":" "}'
curl -i "$BASE/messages" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text":"Hello from Encore!"}'
curl -fsS "$BASE/messages" -H "Authorization: Bearer $TOKEN"
curl -fsS "$BASE/version" -H "Authorization: Bearer $TOKEN"
```

Expect `401` without a token and `400` for blank text. A valid message returns `201` with an ID. Find that ID in the list and check that `/version` returns the Postgres version.

## Use Lakebase Postgres on Neon

Start in a standalone Git repository for this app. If you copied the example into a new directory, run `git init` there first. Review `git status` and confirm that `secrets.user.toml` is ignored. The following commands create a Platform app, add the `encore` Git remote and record the app ID in `encore.app.json`.

```bash
encore auth login
encore platform link --name neon-encore
git add .gitignore encore.app.json api hello package.json package-lock.json tsconfig.json
git commit -m "Add the messages API and its migration"
```

1. In the [Encore dashboard](https://app.encore.dev), open the app. Under **App Settings > Integrations > Neon**, select **Connect Account** and enter a [Neon API key](https://console.neon.tech/app/settings/api-keys). Keep the key out of your code.
2. In **Environments > Create Environment**, name the environment `neon-test` and select manual deployment. Choose a compute provider and region. To run the gateway and Express service in your own [AWS account](https://encore.dev/docs/platform/deploy/aws) or [Google Cloud project](https://encore.dev/docs/platform/deploy/gcp), connect it first. You can leave other infrastructure under Terraform management.
3. Select **Neon database**. For a fresh database, choose **New Neon project**. To test against a copy, choose **Branch from Neon project** and select the source project and branch. Use a source without a conflicting `messages` table. **Import Neon branch** would run migrations on the existing branch itself.
4. Create the environment. Check the deployment triggers before pushing. If the default `staging` environment deploys from the first branch you push, switch it to manual for this test to avoid a second deployment. Compute and Neon usage can incur charges.

Generate a separate token for the new environment. If the dashboard shows a draft under **Config > Pending changes**, commit it before deploying.

```bash
NEON_TOKEN=$(openssl rand -hex 32)
printf %s "$NEON_TOKEN" | encore secret set --env neon-test hello.ApiToken
```

Push the commit, deploy it to `neon-test` and wait for the rollout. Encore applies the migration to the selected Neon database. Local rows stay on your machine.

```bash
git push encore HEAD:refs/heads/main
encore deploy new --env neon-test --commit HEAD --wait
encore env list
```

### Verify the deployed write

Copy the HTTPS URL of the `api` gateway for `neon-test` into `DEPLOYED` without a trailing slash. Use the same terminal where you set `NEON_TOKEN`. Send a unique value so a row copied from the parent branch can't be mistaken for this write.

```bash
DEPLOYED='https://your-gateway.example.com'
MARKER="neon-test-$(openssl rand -hex 8)"
curl -i "$DEPLOYED/messages" \
  -H "Authorization: Bearer $NEON_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"text\":\"$MARKER\"}"
curl -fsS "$DEPLOYED/messages" -H "Authorization: Bearer $NEON_TOKEN"
curl -fsS "$DEPLOYED/version" -H "Authorization: Bearer $NEON_TOKEN"
```

Copy the `id` and `text` from the `201` response. In the [Neon Console](https://console.neon.tech), open the SQL Editor for the **new branch** used by `neon-test` and select the `hello` database. Verify the branch under **Environments > neon-test > Infrastructure** if needed. Replace both sample values below with the returned values.

```sql
SELECT id, text, created_at
FROM messages
WHERE id = 42 AND text = 'neon-test-0123456789abcdef';
```

Expect exactly one row. If there are none, compare the gateway URL, branch and database before retrying. Each successful POST creates a new row.

This sample uses a shared token. Add per-user authentication and authorization before serving real user data.

Delete test environments and branches you no longer need. Check for shared data first.

For an existing application, you can [use your current framework](https://encore.dev/docs/frameworks) and keep an existing Neon client. The [Neon integration settings](https://encore.dev/docs/platform/infrastructure/neon) apply to databases declared with the SDK. Choose one migration tool per schema.
