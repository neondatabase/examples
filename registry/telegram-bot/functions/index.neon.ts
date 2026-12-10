import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		telegrambot: { name: "Telegram AI chat bot", source: "./index.ts" },
	},
});
