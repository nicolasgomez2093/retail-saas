import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import './style.css';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/inter/800.css';
import { installScannerSupport } from './shared/scanner';
import './app/redesign.css';

installScannerSupport();

createRoot(document.getElementById('root')!).render(<App />);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
    console.warn('No se pudo registrar el service worker', error);
  });
}
