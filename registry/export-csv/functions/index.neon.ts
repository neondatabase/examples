import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		exportcsv: { name: "Export a user's rows as CSV", source: "./index.ts" },
	},
	buckets: {
		exports: { access: "private" },
	},
});
