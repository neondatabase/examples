import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		makethumbnails: { name: "Make thumbnails for uploaded images", source: "./index.ts" },
	},
	buckets: {
		images: {},
	},
	triggers: {
		"make-thumbnails": { type: "storage_object_created", function: "makethumbnails", bucket: "images", functionPath: "/object" },
	},
});
