import { useI18n } from '../i18n';
import { IconTrash } from '../Icons';
import { adminApi, type AdminClient } from './adminApi';
import type { TabProps } from './types';

const STATUS_CLS = { pending: 'warn', active: 'ok', blocked: 'err' } as const;

export function Clients({ items, busy, run, say, refresh }: TabProps<AdminClient>) {
  const { t, dateShort } = useI18n();

  const approve = (c: AdminClient) => run(async () => {
    const r = await adminApi.approve(c.name);
    // Лист — частина підтвердження: якщо не пішов, адмін має це побачити
    say(`${t.admin.approved(c.name)} ${r.mailSent ? t.admin.mailSent(r.email) : t.admin.mailFailed}`,
      r.mailSent ? 'ok' : 'err');
    await refresh();
  });

  const block = (c: AdminClient) => run(async () => {
    if (!confirm(t.admin.confirmBlock(c.name))) return;
    await adminApi.block(c.name);
    say(t.admin.blocked);
    await refresh();
  });

  const unblock = (c: AdminClient) => run(async () => {
    await adminApi.unblock(c.name);
    say(t.admin.unblocked);
    await refresh();
  });

  const remove = (c: AdminClient) => run(async () => {
    if (!confirm(t.admin.confirmDeleteClient(c.name))) return;
    const r = await adminApi.deleteClient(c.name);
    say(t.admin.clientDeleted(c.name, r.keysRemoved));
    await refresh();
  });

  return (
    <>
      <section className="card">
        <h2>{t.admin.clients}</h2>
        <div className="body">
          {items.length === 0 ? <p className="muted">{t.admin.noClients}</p> : (
            <table>
              <thead>
                <tr>
                  <th>{t.admin.client}</th><th>{t.admin.email}</th><th>{t.admin.state}</th>
                  <th className="num">{t.admin.bucketsCount}</th><th className="num">{t.admin.liveKeys}</th>
                  <th>{t.admin.requested}</th><th>{t.admin.approvedAt}</th><th />
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.id}>
                    <td><b>{c.name}</b></td>
                    <td className="muted">{c.email}</td>
                    <td><span className={`tag ${STATUS_CLS[c.status]}`}>{t.status[c.status]}</span></td>
                    <td className="num">{c.buckets}</td>
                    <td className="num">{c.live_keys}</td>
                    <td>{dateShort(c.created_at)}</td>
                    <td>{dateShort(c.approved_at)}</td>
                    <td className="actions">
                      {c.status === 'pending' && (
                        <>
                          <button className="btn sm" disabled={busy} onClick={() => approve(c)}>
                            {t.admin.approve}
                          </button>
                          <button className="btn danger sm" disabled={busy} onClick={() => block(c)}>
                            {t.admin.reject}
                          </button>
                        </>
                      )}
                      {c.status === 'active' && (
                        <button className="btn danger sm" disabled={busy} onClick={() => block(c)}>
                          {t.admin.block}
                        </button>
                      )}
                      {c.status === 'blocked' && (
                        <button className="btn sm" disabled={busy} onClick={() => unblock(c)}>
                          {t.admin.unblock}
                        </button>
                      )}
                      {/* Бакети лишилися б без власника, тому спершу вони */}
                      <button
                        className="btn danger sm icon"
                        title={c.buckets ? t.admin.bucketsFirst : t.buckets.delete}
                        aria-label={c.buckets ? t.admin.bucketsFirst : t.buckets.delete}
                        disabled={busy || c.buckets > 0}
                        onClick={() => remove(c)}
                      >
                        <IconTrash />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <p className="hint">
        {t.admin.selfSignup} <a href="/v1/app" target="_blank" rel="noreferrer">/v1/app</a>.
        {' '}{t.admin.signupNote}
      </p>
    </>
  );
}
