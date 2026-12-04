import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  aiGateway: true,
  functions: {
    factory: {
      name: 'software factory',
      source: 'src/index.ts',
      env: {
        GITHUB_REPO: { value: process.env.GITHUB_REPO, required: true },
        GITHUB_TOKEN: { value: process.env.GITHUB_TOKEN, required: true },
        SENTRY_ORG: { value: process.env.SENTRY_ORG, required: true },
        SENTRY_PROJECT: { value: process.env.SENTRY_PROJECT, required: true },
        SENTRY_TOKEN: { value: process.env.SENTRY_TOKEN, required: true },
        FREESTYLE_API_KEY: { value: process.env.FREESTYLE_API_KEY, required: true },
        FACTORY_TOKEN: { value: process.env.FACTORY_TOKEN, required: true },
      },
    },
  },
  triggers: {
    tick: {
      type: 'schedule',
      function: 'factory',
      cron: '* * * * *',
      functionPath: '/tick',
    },
  },
});
