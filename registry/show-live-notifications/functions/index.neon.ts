import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	preview: { realtime: true },
	functions: {
		showlivenotification: { name: "Show live notifications with Realtime", source: "./index.ts" },
	},
});
