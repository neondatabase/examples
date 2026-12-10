import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		uploaduseravatar: { name: "Upload profile photos as square avatars", source: "./index.ts" },
	},
	buckets: {
		avatars: { access: "private" },
	},
	triggers: {
		"crop-avatars": { type: "storage_object_created", function: "uploaduseravatar", bucket: "avatars", prefix: "avatars/", functionPath: "/object" },
	},
});
