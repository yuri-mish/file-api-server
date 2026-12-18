import { useState, type FormEvent } from 'react';
import { api } from './api';
import { errorText, useI18n } from './i18n';
import { LangSwitch } from './LangSwitch';

type Tab = 'login' | 'register';

export function Auth({ onDone }: { onDone: () => Promise<void> }) {
  const { t, lang } = useI18n();
  const [tab, setTab] = useState<Tab>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      // мова інтерфейсу стає мовою листів для нового клієнта
      if (tab === 'login') await api.login(email, password);
      else await api.register(name, email, password, lang);
      await onDone();
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="center">
      <div className="card auth">
        <div className="brand">
          <b>file-api</b>
          <span className="muted">{t.brand}</span>
          <span style={{ marginLeft: 'auto' }}><LangSwitch /></span>
        </div>

        <div className="tabs">
          <button className={tab === 'login' ? 'on' : ''} onClick={() => { setTab('login'); setError(''); }}>
            {t.auth.login}
          </button>
          <button className={tab === 'register' ? 'on' : ''} onClick={() => { setTab('register'); setError(''); }}>
            {t.auth.register}
          </button>
        </div>

        <form onSubmit={submit}>
          {tab === 'register' && (
            <label>
              {t.auth.name}
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="erp"
                autoComplete="organization"
              />
              <span className="hint">{t.auth.nameHint}</span>
            </label>
          )}

          <label>
            {t.auth.email}
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="boss@example.com"
              autoComplete="email"
            />
          </label>

          <label>
            {t.auth.password}
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={tab === 'login' ? 'current-password' : 'new-password'}
            />
            {tab === 'register' && <span className="hint">{t.auth.passwordHint}</span>}
          </label>

          {error && <div className="msg err">{error}</div>}

          <button className="btn wide" disabled={busy}>
            {busy ? t.auth.busy : tab === 'login' ? t.auth.submitLogin : t.auth.submitRegister}
          </button>

          {tab === 'register' && <p className="hint center-text">{t.auth.afterRegister}</p>}
        </form>
      </div>
    </div>
  );
}
