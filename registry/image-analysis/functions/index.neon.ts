import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		imageanalysis: { name: "Image analysis with AI Gateway", source: "./index.ts" },
	},
});
