import './style.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

const container = document.getElementById('root');
if (!container) throw new Error('Missing root element');
const root = createRoot(container);
root.render(
  <main>
    <h1>Shared todos</h1>
    <p role="status">Connecting…</p>
  </main>,
);

void import('./app')
  .then(({ App }) => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  })
  .catch((reason: unknown) => {
    root.render(
      <main>
        <h1>Shared todos</h1>
        <p role="alert">{reason instanceof Error ? reason.message : String(reason)}</p>
        <button type="button" onClick={() => window.location.reload()}>
          Try again
        </button>
      </main>,
    );
  });
