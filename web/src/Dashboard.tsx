import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, type Bucket, type Me } from './api';
import { errorText, useI18n } from './i18n';
import { LangSwitch } from './LangSwitch';
import { Files } from './Files';
import { IconTrash, IconTrashAlert } from './Icons';

const COUNTS = [1, 2, 3, 6, 12, 24, 36];
const UNITS = ['weeks', 'months', 'years'] as const;

export function Dashboard({ me, reload, onSignOut }: {
  me: Me; reload: () => Promise<void>; onSignOut: () => void;
}) {
  const { t, bytes, interval, date } = useI18n();
  const [buckets, setBuckets] = useState<Bucket[]>([]);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [freshKey, setFreshKey] = useState<{ key: string; grace: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const active = me.status === 'active';

  const loadBuckets = useCallback(async () => {
    if (!active) return;
    try {
      setBuckets((await api.buckets()).items);
    } catch (e) {
      setError(errorText(t, e));
    }
  }, [active, t]);

  useEffect(() => { void loadBuckets(); }, [loadBuckets]);

  const run = async (fn: () => Promise<unknown>) => {
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Спершу звичайне видалення. Якщо сервер каже, що бакет не порожній, питаємо вдруге
   * і вимагаємо ввести назву: файли зникають назавжди, разом із байтами на диску.
   * Так само ловиться випадок, коли в списку «0 файлів», а в кошику ще щось лежить.
   */
  async function removeBucket(b: Bucket) {
    if (!confirm(t.buckets.confirmDelete(b.name))) return;
    try {
      await api.deleteBucket(b.name);
      setInfo(t.buckets.deleted(b.name));
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;

      const count = Number(/(\d+) file/.exec(e.message)?.[1] ?? b.files);
      if (prompt(t.buckets.confirmForce(b.name, count)) !== b.name) {
        setInfo(t.buckets.cancelled);
        return;
      }
      const r = await api.deleteBucket(b.name, true);
      setInfo(t.buckets.destroyed(b.name, r.files, r.versions, bytes(r.bytes)));
    }
    await loadBuckets();
    await reload();
  }

  const statusNote = me.status === 'pending' ? t.status.pendingNote
    : me.status === 'blocked' ? t.status.blockedNote : '';
  const statusCls = me.status === 'pending' ? 'warn' : me.status === 'blocked' ? 'err' : 'ok';

  return (
    <>
      <header>
        <b>file-api</b>
        <span className="muted">{me.name}</span>
        <span className={`tag ${statusCls}`}>{t.status[me.status]}</span>
        <div className="right">
          <span className="muted">{me.email}</span>
          <LangSwitch syncToAccount />
          <button className="btn sec sm" onClick={() => run(async () => { await api.logout(); onSignOut(); })}>
            {t.signOut}
          </button>
        </div>
      </header>

      <main>
        {error && <div className="msg err">{error}</div>}
        {info && <div className="msg ok">{info}</div>}
        {statusNote && <div className={`msg ${statusCls}`}>{statusNote}</div>}

        <div className="split">
        <div className="col">
        <section className="card">
          <h2>{t.key.title}</h2>
          <div className="body">
            {me.keys.length === 0 ? (
              <p className="muted">{t.key.none}</p>
            ) : (
              <table>
                <thead>
                  <tr><th>{t.key.colStart}</th><th>{t.key.colIssued}</th><th>{t.key.colState}</th></tr>
                </thead>
                <tbody>
                  {me.keys.map((k) => (
                    <tr key={k.id}>
                      <td className="mono">{k.key_prefix}…</td>
                      <td>{date(k.created_at)}</td>
                      <td>
                        {!k.works ? <span className="tag err">{t.key.dead}</span>
                          : k.revoked_at ? <span className="tag warn">{t.key.until(date(k.revoked_at))}</span>
                          : <span className="tag ok">{t.key.live}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {freshKey && (
              <div className="keybox">
                <div>
                  <p>
                    {t.key.once}
                    {freshKey.grace > 0 && t.key.grace(freshKey.grace)}
                  </p>
                  <code>{freshKey.key}</code>
                </div>
                <button className="btn sec sm" onClick={() => navigator.clipboard?.writeText(freshKey.key)}>
                  {t.key.copy}
                </button>
              </div>
            )}

            <button
              className="btn"
              disabled={!active || busy}
              onClick={() => run(async () => {
                if (me.keys.length && !confirm(t.key.confirm)) return;
                const r = await api.newKey();
                setFreshKey({ key: r.key, grace: r.graceHours });
                await reload();
              })}
            >
              {me.keys.length ? t.key.regenerate : t.key.generate}
            </button>
          </div>
        </section>

        <section className="card">
          <h2>{t.buckets.title} <span className="muted">{t.buckets.of(buckets.length, me.bucketLimit)}</span></h2>
          <div className="body">
            {buckets.length > 0 && (
              <table>
                <thead>
                  <tr>
                    <th>{t.buckets.colName}</th><th>{t.buckets.colFiles}</th><th>{t.buckets.colUsed}</th>
                    <th>{t.buckets.colVersions}</th><th>{t.buckets.colTtl}</th><th />
                  </tr>
                </thead>
                <tbody>
                  {buckets.map((b) => (
                    <tr key={b.id}>
                      <td><b>{b.name}</b></td>
                      <td className="num">{b.files}</td>
                      <td className="num">{t.buckets.of2(bytes(b.used_bytes), bytes(b.quota_bytes))}</td>
                      <td className="num">{b.keep_versions}</td>
                      <td>{interval(b.default_ttl) || <span className="muted">{t.buckets.forever}</span>}</td>
                      <td className="actions">
                        <button
                          className="btn danger sm icon"
                          title={b.files ? t.buckets.deleteWithFiles : t.buckets.delete}
                          aria-label={b.files ? t.buckets.deleteWithFiles : t.buckets.delete}
                          disabled={busy}
                          onClick={() => run(() => removeBucket(b))}
                        >
                          {b.files ? <IconTrashAlert /> : <IconTrash />}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {active && buckets.length < me.bucketLimit && (
              <NewBucket busy={busy} onCreate={(body) => run(async () => {
                await api.createBucket(body);
                await loadBuckets();
                await reload();
              })} />
            )}
            {buckets.length >= me.bucketLimit && <p className="hint">{t.buckets.limitReached}</p>}
          </div>
        </section>
        </div>

        <div className="col">
          {active && (
            <section className="card">
              <h2>{t.files.title}</h2>
              <div className="body">
                <Files buckets={buckets} onChanged={loadBuckets} />
              </div>
            </section>
          )}
        </div>
        </div>
      </main>
    </>
  );
}

/** Термін збирається з двох списків: сервер чекає інтервал виду «12 months» */
function NewBucket({ onCreate, busy }: {
  onCreate: (body: { name: string; defaultTtl?: string; keepVersions?: number }) => void;
  busy: boolean;
}) {
  const { t, plural } = useI18n();
  const [name, setName] = useState('');
  const [count, setCount] = useState(1);
  const [unit, setUnit] = useState<string>('');        // порожнє = безстроково
  const [keep, setKeep] = useState('3');

  function submit(e: FormEvent) {
    e.preventDefault();
    const body: { name: string; defaultTtl?: string; keepVersions?: number } = { name: name.trim() };
    if (unit) body.defaultTtl = `${count} ${unit}`;
    if (keep) body.keepVersions = Number(keep);
    onCreate(body);
    setName('');
  }

  return (
    <form className="row" onSubmit={submit}>
      <label>
        {t.buckets.colName}
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t.buckets.namePlaceholder} />
      </label>

      <label>
        {t.buckets.store}
        <div className="pair">
          <select value={count} onChange={(e) => setCount(Number(e.target.value))} disabled={!unit}>
            {COUNTS.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <select value={unit} onChange={(e) => setUnit(e.target.value)}>
            <option value="">{t.buckets.forever}</option>
            {UNITS.map((u) => (
              <option key={u} value={u}>{plural(count, t.buckets.units[u])}</option>
            ))}
          </select>
        </div>
      </label>

      <label>
        {t.buckets.keep}
        <select value={keep} onChange={(e) => setKeep(e.target.value)}>
          {[1, 2, 3, 5, 10].map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>

      <button className="btn" disabled={busy || !name.trim()}>{t.buckets.create}</button>
    </form>
  );
}
