import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type Me } from './api';
import { Auth } from './Auth';
import { Dashboard } from './Dashboard';
import { useI18n } from './i18n';

export function App() {
  const { t, lang, setLang } = useI18n();
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    try {
      const account = await api.me();
      setMe(account);
      // мова з облікового запису перемагає лише тоді, коли в браузері ще нічого не обирали
      if (!localStorage.getItem('fileApiLang') && account.lang && account.lang !== lang) {
        setLang(account.lang as typeof lang);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setMe(null);
      else throw e;
    } finally {
      setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  if (loading) return <div className="center muted">{t.loading}</div>;
  return me
    ? <Dashboard me={me} reload={reload} onSignOut={() => setMe(null)} />
    : <Auth onDone={reload} />;
}
