import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		lakebasevectormemory: { name: "Semantic memory with lakebase_vector", source: "./index.ts" },
	},
});
