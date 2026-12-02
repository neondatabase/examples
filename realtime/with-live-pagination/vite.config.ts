import { defineConfig, loadEnv } from 'vite';
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    server: {
      host: '127.0.0.1',
      port: 3001,
      strictPort: true,
      proxy: {
        '/api': 'http://127.0.0.1:' + (env.PORT ?? '4101'),
        '/realtime': {
          target: env.NEON_REALTIME_URL,
          ws: true,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/realtime/, '/'),
        },
      },
    },
  };
});
