import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		authenticatedapi: { name: "Authenticated API with Hono and Managed Better Auth", source: "./index.ts" },
	},
});
