import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		sendwelcomeemail: { name: "Send a welcome email with Resend", source: "./index.ts" },
	},
});
