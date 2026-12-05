import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	aiGateway: true,
	functions: {
		supportanswers: { name: "Support chatbot that answers from your docs", source: "./index.ts" },
	},
	buckets: {
		"support-docs": { access: "private" },
	},
});
