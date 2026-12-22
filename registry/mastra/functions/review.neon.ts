import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		mastra: { name: "Mastra agent with Postgres memory", source: "./review.ts" },
	},
});
