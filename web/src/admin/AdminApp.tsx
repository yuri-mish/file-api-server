import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError } from '../api';
import { errorText, useI18n } from '../i18n';
import { LangSwitch } from '../LangSwitch';
import { adminApi, clearPass, getPass, setPass, type AdminBucket, type AdminClient, type AdminKey } from './adminApi';
import { Clients } from './Clients';
import { Buckets } from './Buckets';
import { Keys } from './Keys';

type Tab = 'clients' | 'buckets' | 'keys';

export function AdminApp() {
  const { t } = useI18n();
  const [signedIn, setSignedIn] = useState(() => Boolean(getPass()));
  const [tab, setTab] = useState<Tab>('clients');
  const [clients, setClients] = useState<AdminClient[]>([]);
  const [buckets, setBuckets] = useState<AdminBucket[]>([]);
  const [keys, setKeys] = useState<AdminKey[]>([]);
  const [error, setError] = useState('');
  const [info, setInfo] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [busy, setBusy] = useState(false);

  const signOut = useCallback((reason = '') => {
    clearPass();
    setSignedIn(false);
    setError(reason);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [c, b, k] = await Promise.all([adminApi.clients(), adminApi.buckets(), adminApi.keys()]);
      setClients(c.items); setBuckets(b.items); setKeys(k.items);
      setError('');
    } catch (e) {
      // 401 — пароль не підійшов, 503 — ADMIN_PASS не заданий: і там, і там вводити нічого
      if (e instanceof ApiError && e.status === 401) signOut(t.admin.passRejected);
      else if (e instanceof ApiError && e.status === 503) signOut(errorText(t, e));
      else setError(errorText(t, e));
    }
  }, [signOut, t]);

  useEffect(() => { if (signedIn) void refresh(); }, [signedIn, refresh]);

  /** Спільна обгортка дій: показує помилку й не дає тиснути двічі */
  const run = async (fn: () => Promise<unknown>) => {
    setError(''); setBusy(true);
    try { await fn(); } catch (e) { setError(errorText(t, e)); } finally { setBusy(false); }
  };

  /** Результат дії: зникає сам, щоб не плутатися з наступною */
  const say = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setInfo({ text, kind });
    setTimeout(() => setInfo(null), 6000);
  };

  if (!signedIn) return <Gate error={error} onDone={() => { setError(''); setSignedIn(true); }} />;

  const pending = clients.filter((c) => c.status === 'pending').length;

  return (
    <>
      <header>
        <b>file-api</b>
        <span className="muted">{t.admin.title}</span>
        <div className="right">
          <LangSwitch />
          <button className="btn sec sm" onClick={() => run(refresh)}>{t.admin.refresh}</button>
          <button className="btn sec sm" onClick={() => signOut()}>{t.signOut}</button>
        </div>
      </header>

      <main>
        {error && <div className="msg err">{error}</div>}
        {info && <div className={`msg ${info.kind}`}>{info.text}</div>}

        <div className="tabs">
          <button className={tab === 'clients' ? 'on' : ''} onClick={() => setTab('clients')}>
            {t.admin.clients}
            {pending > 0 && <span className="tag warn" style={{ marginLeft: 6 }}>{pending}</span>}
          </button>
          <button className={tab === 'buckets' ? 'on' : ''} onClick={() => setTab('buckets')}>
            {t.buckets.title}
          </button>
          <button className={tab === 'keys' ? 'on' : ''} onClick={() => setTab('keys')}>
            {t.admin.keys}
          </button>
        </div>

        {tab === 'clients' && <Clients items={clients} busy={busy} run={run} say={say} refresh={refresh} />}
        {tab === 'buckets' && <Buckets items={buckets} busy={busy} run={run} say={say} refresh={refresh} />}
        {tab === 'keys' && <Keys items={keys} busy={busy} run={run} say={say} refresh={refresh} />}
      </main>
    </>
  );
}

function Gate({ error, onDone }: { error: string; onDone: () => void }) {
  const { t } = useI18n();
  const [pass, setPassValue] = useState('');

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!pass.trim()) return;
    setPass(pass.trim());
    onDone();
  }

  return (
    <div className="center">
      <form className="card auth" onSubmit={submit}>
        <div className="brand">
          <b>file-api</b>
          <span className="muted">{t.admin.title}</span>
          <span style={{ marginLeft: 'auto' }}><LangSwitch /></span>
        </div>

        {error && <div className="msg err">{error}</div>}

        <label>
          {t.admin.password}
          <input
            type="password"
            value={pass}
            onChange={(e) => setPassValue(e.target.value)}
            placeholder="ADMIN_PASS"
            autoComplete="current-password"
            autoFocus
          />
          <span className="hint">{t.admin.passwordHint}</span>
        </label>

        <button className="btn wide">{t.auth.submitLogin}</button>
      </form>
    </div>
  );
}
