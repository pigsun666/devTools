import './tauri-bridge';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './themes.css';
import './styles.css';
import { initializeTheme } from './ThemeControl';

document.documentElement.dataset.platform =
  window.desktop?.platform ?? (navigator.platform.includes('Mac') ? 'darwin' : 'win32');

initializeTheme();

const mount = document.getElementById('root');
if (mount) createRoot(mount).render(<App />);
