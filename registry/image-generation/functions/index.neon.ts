import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		imagegeneration: { name: "AI image generation API", source: "./index.ts" },
	},
	buckets: {
		images: { access: "private" },
	},
});
