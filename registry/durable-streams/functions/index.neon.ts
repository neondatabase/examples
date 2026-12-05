import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	preview: { realtime: true },
	functions: {
		durablestreams: { name: "Durable Streams server", source: "./index.ts" },
	},
	buckets: {
		"durable-streams": { access: "private" },
	},
	triggers: {
		"durable-streams-maintenance": { type: "schedule", function: "durablestreams", cron: "* * * * *", functionPath: "/_maintenance" },
	},
});
