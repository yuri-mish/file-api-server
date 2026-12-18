import { useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import { adminApi, type AdminKey } from './adminApi';
import type { TabProps } from './types';

export function Keys({ items, busy, run, say, refresh }: TabProps<AdminKey>) {
  const { t, dateShort } = useI18n();
  const [client, setClient] = useState('');
  // Ключ показується один раз: тримаємо його лише в пам'яті сторінки
  const [fresh, setFresh] = useState('');

  function create(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const r = await adminApi.createKey(client.trim());
      setFresh(r.key);
      setClient('');
      await refresh();
    });
  }

  const revoke = (k: AdminKey) => run(async () => {
    if (!confirm(t.admin.confirmRevoke)) return;
    await adminApi.revokeKey(k.id);
    say(t.admin.keyRevoked);
    await refresh();
  });

  return (
    <>
      <section className="card">
        <h2>{t.admin.keys}</h2>
        <div className="body">
          {items.length === 0 ? <p className="muted">{t.admin.noKeys}</p> : (
            <table>
              <thead>
                <tr>
                  <th>{t.admin.client}</th><th className="num">{t.admin.bucketsCount}</th>
                  <th>{t.admin.keyPrefix}</th><th>{t.admin.issued}</th><th>{t.admin.state}</th><th />
                </tr>
              </thead>
              <tbody>
                {items.map((k) => (
                  <tr key={k.id}>
                    <td><b>{k.client}</b></td>
                    <td className="num">{k.buckets}</td>
                    <td className="mono">{k.key_prefix}…</td>
                    <td>{dateShort(k.created_at)}</td>
                    <td>
                      {k.revoked_at
                        ? <span className="tag err">{t.admin.revokedAt(dateShort(k.revoked_at))}</span>
                        : <span className="tag ok">{t.admin.valid}</span>}
                    </td>
                    <td className="actions">
                      {!k.revoked_at && (
                        <button className="btn danger sm" disabled={busy} onClick={() => revoke(k)}>
                          {t.admin.revoke}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="card">
        <h2>{t.admin.newKey}</h2>
        <div className="body">
          <form className="row" onSubmit={create}>
            <label>
              {t.admin.client}
              <input value={client} onChange={(e) => setClient(e.target.value)} placeholder="erp" />
            </label>
            <button className="btn" disabled={busy || !client.trim()}>{t.admin.issue}</button>
          </form>

          {fresh && (
            <div className="keybox">
              <div>
                <p>{t.admin.keyOnce}</p>
                <code>{fresh}</code>
              </div>
              <button
                className="btn sec sm"
                onClick={() => { navigator.clipboard?.writeText(fresh); say(t.admin.copied); }}
              >
                {t.key.copy}
              </button>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
