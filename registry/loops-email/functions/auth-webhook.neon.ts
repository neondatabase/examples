import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		loopsemail: { name: "Send email with Loops", source: "./auth-webhook.ts" },
	},
});
