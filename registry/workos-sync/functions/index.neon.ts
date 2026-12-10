import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		workossync: { name: "Mirror WorkOS data into Postgres", source: "./index.ts" },
	},
	triggers: {
		"workos-tick": { type: "schedule", function: "workossync", cron: "* * * * *", functionPath: "/tick" },
		"workos-backfill": { type: "schedule", function: "workossync", cron: "*/5 * * * *", functionPath: "/backfill" },
		"workos-reconcile": { type: "schedule", function: "workossync", cron: "30 * * * *", functionPath: "/reconcile" },
		"workos-reconcile-fresh": { type: "schedule", function: "workossync", cron: "0 3 * * 0", functionPath: "/reconcile/fresh" },
	},
});
