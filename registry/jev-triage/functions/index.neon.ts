import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		jevtriage: { name: "Support triage with Jev", source: "./index.ts" },
	},
});
