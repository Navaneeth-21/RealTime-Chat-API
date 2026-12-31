import { createRoot } from 'react-dom/client';
import '@fontsource-variable/anybody/standard.css';
import '@fontsource-variable/atkinson-hyperlegible-next/index.css';
import './styles.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(<App />);
