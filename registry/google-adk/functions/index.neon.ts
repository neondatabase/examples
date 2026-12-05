import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		googleadk: { name: "Fact-checking agent with Google ADK", source: "./index.ts" },
	},
});
