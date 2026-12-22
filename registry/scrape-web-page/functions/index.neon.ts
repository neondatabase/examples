import { defineConfig } from "@neon/config/v1";

export default defineConfig({
	auth: true,
	functions: {
		scrapewebpage: { name: "Get the main content of a web page as Markdown", source: "./index.ts" },
	},
});
