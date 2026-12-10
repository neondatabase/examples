import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		screensignups: { name: "Screen sign-ups by email domain", source: "./index.ts" },
	},
});
