import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		softwarefactory: { name: "Software factory", source: "./index.ts" },
	},
	triggers: {
		tick: { type: "schedule", function: "softwarefactory", cron: "* * * * *", functionPath: "/tick" },
	},
});
