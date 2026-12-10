import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		tanstackai: { name: "TanStack AI on AI Gateway", source: "./summarize.ts" },
	},
});
