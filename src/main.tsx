import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './index.css';

// Recover automatically (at most once per 15s) if a freshly deployed build invalidated a lazy JS chunk
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  const key = 'fwga_chunk_reload_at';
  const last = Number(sessionStorage.getItem(key) || '0');
  if (Date.now() - last > 15_000) {
    sessionStorage.setItem(key, String(Date.now()));
    window.location.reload();
  }
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
