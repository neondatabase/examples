import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		uploadalttext: { name: "Alt text for uploaded images", source: "./index.ts" },
	},
	buckets: {
		uploads: {},
	},
	triggers: {
		"describe-uploads": { type: "storage_object_created", function: "uploadalttext", bucket: "uploads", functionPath: "/object" },
	},
});
