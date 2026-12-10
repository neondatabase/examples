import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		resizeimages: { name: "Resize images to fit your layout", source: "./index.ts" },
	},
	buckets: {
		images: {},
	},
});
