import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		refreshembeddings: { name: "Refresh embeddings on a schedule", source: "./index.ts" },
	},
	triggers: {
		"refresh-embeddings": {
			type: "schedule",
			function: "refreshembeddings",
			cron: "*/15 * * * *",
			functionPath: "/refresh",
		},
	},
});
