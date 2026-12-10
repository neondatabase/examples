import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		jalcodrop: { name: "Self-hosted file transfer with jalco-drop", source: "./index.ts" },
	},
	buckets: {
		drops: {},
	},
	triggers: {
		cleanup: { type: "schedule", function: "jalcodrop", cron: "0 * * * *", functionPath: "/__scheduled" },
	},
});
