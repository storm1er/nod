import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { initializeFocusVisibility } from '../lib/focus';
import '../lib/fonts';
import '../ui/dialog.css';
import '../styles.css';
import '../ui/tabs.css';
import '../theme.css';
import '../components/connect-row.css';
import '../ui/search-picker.css';
import '../ui/action-menu.css';
import '../ui/tooltip.css';
import { StyleGuide } from './page';

initializeFocusVisibility();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StyleGuide />
  </StrictMode>,
);
