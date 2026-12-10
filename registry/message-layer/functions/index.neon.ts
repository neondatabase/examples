import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	preview: { realtime: true },
	functions: {
		messagelayer: { name: "message-layer with Durable Streams", source: "./index.ts" },
	},
	buckets: {
		"message-layer-streams": { access: "private" },
		"message-layer-artifacts": { access: "private" },
	},
	triggers: {
		"message-layer-maintenance": {
			type: "schedule",
			function: "messagelayer",
			cron: "* * * * *",
			functionPath: "/_maintenance",
		},
	},
});
