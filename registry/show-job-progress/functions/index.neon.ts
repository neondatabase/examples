import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	preview: { realtime: true },
	functions: {
		showjobprogress: { name: "Show job progress with Realtime", source: "./index.ts" },
	},
});
