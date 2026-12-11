import './load-env';
import { createServer } from 'vite';
await import('./server');
const vite = await createServer();
await vite.listen();
vite.printUrls();

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void vite.close());
