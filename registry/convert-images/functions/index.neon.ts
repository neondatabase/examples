import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		convertimages: { name: "Convert uploads to WebP for faster pages", source: "./index.ts" },
	},
	buckets: {
		images: {},
	},
	triggers: {
		"convert-uploads": { type: "storage_object_created", function: "convertimages", bucket: "images", functionPath: "/object" },
	},
});
