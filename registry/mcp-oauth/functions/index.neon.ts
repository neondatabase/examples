import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		mcpoauth: { name: "MCP server with OAuth sign-in", source: "./index.ts" },
	},
});
