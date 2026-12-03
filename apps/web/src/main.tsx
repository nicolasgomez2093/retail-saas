import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import './style.css';
import { installScannerSupport } from './shared/scanner';

installScannerSupport();

createRoot(document.getElementById('root')!).render(<App />);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
    console.warn('No se pudo registrar el service worker', error);
  });
}
