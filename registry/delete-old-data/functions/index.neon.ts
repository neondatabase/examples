import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		deleteolddata: { name: "Delete old rows on a schedule", source: "./index.ts" },
	},
	triggers: {
		"purge-sessions": {
			type: "schedule",
			function: "deleteolddata",
			cron: "0 3 * * *",
			functionPath: "/purge",
		},
	},
	buckets: {
		archives: { access: "private" },
	},
});
