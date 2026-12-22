import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	aiGateway: true,
	functions: {
		improvetext: { name: "Rewrite, proofread, and translate text with AI", source: "./index.ts" },
	},
});
