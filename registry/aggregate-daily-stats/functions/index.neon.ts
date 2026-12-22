import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		aggregatedailystats: { name: "Roll up daily stats in Postgres", source: "./index.ts" },
	},
	triggers: {
		"rollup-day": {
			type: "schedule",
			function: "aggregatedailystats",
			cron: "10 0 * * *",
			functionPath: "/rollup",
		},
	},
});
