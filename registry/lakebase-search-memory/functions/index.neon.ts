import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		lakebasesearchmemory: { name: "Hybrid memory with Lakebase Search", source: "./index.ts" },
	},
});
