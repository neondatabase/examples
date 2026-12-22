/**
 * Paid API with the Master Payment Protocol (MPP) and Hono.
 *
 * GET /          Free API info.
 * GET /resource  0.01 OUSD on Tempo testnet; 402 until paid.
 *
 * Set MPP_SECRET_KEY to a random hex string (`openssl rand -hex 32`) and
 * MPP_RECIPIENT to a Tempo address you control. Buyers need Tempo testnet
 * OUSD and an MPP client: https://mpp.dev/quickstart/client Browsers get an
 * HTML payment page; API clients get the JSON 402 problem.
 *
 * Replay protection must survive restarts and be shared by every instance,
 * so it uses Store.postgres when Neon injects DATABASE_URL. Without it, one
 * process's memory has to do.
 */

import { attachDatabasePool } from "@neon/functions";
import { Hono } from "hono";
import { Store } from "mppx";
import { Mppx, tempo } from "mppx/hono";
import { Pool } from "pg";

// OUSD on Tempo. Drop `currencies` to also accept the chain's fallback token.
const CURRENCY = "0x20c0000000000000000000006a37DA5C996874BE" as const;
const PRICE = "0.01";
const PAID_PATH = "/resource";

const secretKey = process.env.MPP_SECRET_KEY;
if (!secretKey) {
	throw new Error(
		"Set MPP_SECRET_KEY to a random hex string. Generate one: openssl rand -hex 32",
	);
}

const recipient = process.env.MPP_RECIPIENT;
if (!recipient || !/^0x[a-fA-F0-9]{40}$/.test(recipient)) {
	throw new Error(
		"Set MPP_RECIPIENT to a 0x-prefixed address that receives payments on Tempo.",
	);
}
// The check above guarantees the 0x prefix the parameter type wants.
const payTo = recipient as `0x${string}`;

const pool = process.env.DATABASE_URL
	? new Pool({ connectionString: process.env.DATABASE_URL, max: 5 })
	: undefined;
if (pool) attachDatabasePool(pool);

const mppx = Mppx.create({
	methods: [
		tempo.charge({
			currencies: [CURRENCY],
			recipient: payTo,
			// Serve browsers an HTML payment page; API clients still get JSON.
			html: true,
			// Throws in production without a shared store. The pool creates the
			// backing mppx_store table on first use, so no migration step.
			store: pool ? Store.postgres(pool) : Store.memory(),
			testnet: true,
		}),
	],
	secretKey,
});

const app = new Hono();

app.get("/", (c) =>
	c.json({
		name: "Paid API with MPP and Hono",
		price: `${PRICE} OUSD`,
		routes: {
			"GET /": "This help.",
			[`GET ${PAID_PATH}`]: `Paid with MPP. Costs ${PRICE} OUSD on Tempo testnet.`,
		},
		payments: {
			testnet: true,
			buyerQuickstart: "https://mpp.dev/quickstart/client",
			note: "The buyer needs Tempo testnet OUSD. Replay protection uses Lakebase Postgres when DATABASE_URL is set.",
		},
	}),
);

// Returns the 402 Challenge until the request carries a valid Credential,
// then attaches the Payment-Receipt header and calls the handler.
app.get(PAID_PATH, mppx.charge({ amount: PRICE }), (c) =>
	c.json({
		message: "This response was paid for with MPP.",
		servedAt: new Date().toISOString(),
	}),
);

app.notFound((c) => c.json({ error: "Not found" }, 404));

export default app;
