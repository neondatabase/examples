import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	functions: {
		presigneduploads: { name: "Presigned uploads with Object Storage", source: "./index.ts" },
	},
	buckets: {
		uploads: { access: "private" },
	},
});
