import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		chatsdk: { name: "Chat SDK bot for Slack, Telegram, and the web", source: "./telegram.ts" },
	},
});
