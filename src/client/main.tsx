import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker
    .register('/sw.js')
    .then((registration) => {
      if (registration.waiting)
        window.dispatchEvent(new CustomEvent('app-update', { detail: registration }));
      registration.addEventListener('updatefound', () => {
        registration.installing?.addEventListener('statechange', (event) => {
          if (
            (event.target as ServiceWorker).state === 'installed' &&
            navigator.serviceWorker.controller
          )
            window.dispatchEvent(new CustomEvent('app-update', { detail: registration }));
        });
      });
    })
    .catch(() => {
      /* Offline data remains available without installation support. */
    });
}
