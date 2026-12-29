import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  functions: {
    todos: {
      name: 'Todos API',
      source: 'src/index.ts',
      dev: {
        port: 8787,
      },
    },
  },
});
