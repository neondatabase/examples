import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		openaiagents: { name: "OpenAI Agents SDK starter", source: "./extract.ts" },
	},
});
