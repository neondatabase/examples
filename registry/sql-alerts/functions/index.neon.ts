import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		sqlalerts: { name: "Alert on SQL thresholds", source: "./index.ts" },
	},
	triggers: {
		"alert-checks": { type: "schedule", function: "sqlalerts", cron: "0 * * * *", functionPath: "/run" },
	},
});
