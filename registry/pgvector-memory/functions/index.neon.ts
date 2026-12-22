import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	aiGateway: true,
	functions: {
		pgvectormemory: { name: "Semantic memory with pgvector", source: "./index.ts" },
	},
});
