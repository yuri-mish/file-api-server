import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { AdminApp } from './admin/AdminApp';
import { I18nProvider } from './i18n';
import './styles.css';

// Друга сторінка тієї самої збірки: словники, стилі й піктограми спільні з кабінетом
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <AdminApp />
    </I18nProvider>
  </StrictMode>,
);
