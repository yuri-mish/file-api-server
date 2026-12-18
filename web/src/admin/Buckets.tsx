import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api';
import { useI18n } from '../i18n';
import { IconTrash, IconTrashAlert } from '../Icons';
import { adminApi, type AdminBucket, type BucketSettings } from './adminApi';
import type { TabProps } from './types';

const MB = 1024 * 1024;
const toMb = (v: string | null) => (v ? String(Math.round(Number(v) / MB)) : '');

export function Buckets({ items, busy, run, say, refresh }: TabProps<AdminBucket>) {
  const { t, bytes } = useI18n();
  const [editing, setEditing] = useState<AdminBucket | null>(null);

  /**
   * Спершу звичайне видалення. Якщо сервер каже, що бакет не порожній, питаємо вдруге
   * і вимагаємо ввести назву: файли зникають назавжди, разом із байтами на диску.
   */
  const remove = (b: AdminBucket) => run(async () => {
    if (!confirm(t.buckets.confirmDelete(b.name))) return;
    try {
      await adminApi.deleteBucket(b.name);
      say(t.admin.bucketKept);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;

      const count = Number(/(\d+) file/.exec(e.message)?.[1] ?? b.files);
      if (prompt(t.buckets.confirmForce(b.name, count)) !== b.name) {
        say(t.buckets.cancelled);
        return;
      }
      const r = await adminApi.deleteBucket(b.name, true);
      say(t.buckets.destroyed(b.name, r.files, r.versions, bytes(r.bytes)));
    }
    await refresh();
  });

  return (
    <>
      <section className="card">
        <h2>{t.buckets.title}</h2>
        <div className="body">
          {items.length === 0 ? <p className="muted">{t.admin.noBuckets}</p> : (
            <table>
              <thead>
                <tr>
                  <th>{t.buckets.colName}</th><th>{t.admin.owner}</th>
                  <th className="num">{t.buckets.colFiles}</th><th className="num">{t.buckets.colVersions}</th>
                  <th className="num">{t.buckets.colUsed}</th><th className="num">{t.admin.maxFile}</th>
                  <th className="num">{t.admin.keepVersions}</th><th>{t.buckets.colTtl}</th>
                  <th>{t.admin.archive}</th><th />
                </tr>
              </thead>
              <tbody>
                {items.map((b) => <Row key={b.id} b={b} busy={busy} onEdit={setEditing} onRemove={remove} />)}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="card">
        <h2>{t.admin.newBucket}</h2>
        <div className="body">
          <NewBucket busy={busy} onCreate={(body) => run(async () => {
            await adminApi.createBucket(body);
            say(t.admin.bucketCreated(String(body.name)));
            await refresh();
          })} />
          <p className="hint">{t.admin.nameHint}</p>
        </div>
      </section>

      {editing && (
        <EditDialog
          bucket={editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={(body) => run(async () => {
            await adminApi.patchBucket(editing.name, body);
            say(t.admin.settingsSaved(editing.name));
            setEditing(null);
            await refresh();
          })}
        />
      )}
    </>
  );
}

function Row({ b, busy, onEdit, onRemove }: {
  b: AdminBucket;
  busy: boolean;
  onEdit: (b: AdminBucket) => void;
  onRemove: (b: AdminBucket) => void;
}) {
  const { t, bytes, interval } = useI18n();
  const pct = b.quota_bytes
    ? Math.min(100, Math.round((Number(b.used_bytes) / Number(b.quota_bytes)) * 100))
    : null;

  return (
    <tr>
      <td>
        <b>{b.name}</b>
        <div className="muted mono sub">{b.root_path}</div>
      </td>
      <td>{b.client ?? <span className="tag err">{t.admin.nobody}</span>}</td>
      <td className="num">{b.files}</td>
      <td className="num">{b.versions}</td>
      <td className="num">
        {bytes(b.used_bytes)}
        {pct === null ? <div className="muted sub">{t.admin.noQuotaShort}</div> : (
          <>
            <div className="muted sub">{t.admin.usedOf(bytes(b.quota_bytes), pct)}</div>
            <div className="bar"><i className={pct > 85 ? 'hot' : ''} style={{ width: `${pct}%` }} /></div>
          </>
        )}
      </td>
      <td className="num">{bytes(b.max_object_bytes)}</td>
      <td className="num">{b.keep_versions}</td>
      <td>{interval(b.default_ttl) || <span className="muted">{t.buckets.forever}</span>}</td>
      <td>{interval(b.archive_after)}</td>
      <td className="actions">
        <button className="btn sec sm" disabled={busy} onClick={() => onEdit(b)}>{t.admin.edit}</button>
        <button
          className="btn danger sm icon"
          title={b.files ? t.buckets.deleteWithFiles : t.buckets.delete}
          aria-label={b.files ? t.buckets.deleteWithFiles : t.buckets.delete}
          disabled={busy}
          onClick={() => onRemove(b)}
        >
          {b.files ? <IconTrashAlert /> : <IconTrash />}
        </button>
      </td>
    </tr>
  );
}

function NewBucket({ busy, onCreate }: { busy: boolean; onCreate: (body: BucketSettings) => void }) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [client, setClient] = useState('');
  const [ttl, setTtl] = useState('');
  const [quota, setQuota] = useState('');
  const [max, setMax] = useState('20');
  const [keep, setKeep] = useState('3');

  function submit(e: FormEvent) {
    e.preventDefault();
    const body: BucketSettings = { name: name.trim() };
    if (client.trim()) body.client = client.trim();
    if (ttl.trim()) body.defaultTtl = ttl.trim();
    if (quota) body.quotaBytes = Number(quota) * MB;
    if (max) body.maxObjectBytes = Number(max) * MB;
    if (keep) body.keepVersions = Number(keep);
    onCreate(body);
    setName(''); setClient(''); setTtl(''); setQuota('');
  }

  return (
    <form className="grid" onSubmit={submit}>
      <label>
        {t.buckets.colName}
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t.buckets.namePlaceholder} />
      </label>
      <label>
        {t.admin.owner}
        <input value={client} onChange={(e) => setClient(e.target.value)} placeholder="erp" />
      </label>
      <label>
        {t.buckets.store}
        <input value={ttl} onChange={(e) => setTtl(e.target.value)} placeholder="5 years" />
      </label>
      <label>
        {t.admin.quotaMb}
        <input type="number" min="1" value={quota}
          onChange={(e) => setQuota(e.target.value)} placeholder={t.noQuota} />
      </label>
      <label>
        {t.admin.maxFileMb}
        <input type="number" min="1" value={max} onChange={(e) => setMax(e.target.value)} />
      </label>
      <label>
        {t.buckets.keep}
        <input type="number" min="1" value={keep} onChange={(e) => setKeep(e.target.value)} />
      </label>
      <button className="btn" disabled={busy || !name.trim()}>{t.admin.create}</button>
    </form>
  );
}

/** Налаштування бакета: вікно браузера, тож Esc і клік поза ним працюють самі */
function EditDialog({ bucket, busy, onClose, onSave }: {
  bucket: AdminBucket;
  busy: boolean;
  onClose: () => void;
  onSave: (body: BucketSettings) => void;
}) {
  const { t, interval } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const [client, setClient] = useState(bucket.client ?? '');
  const [ttl, setTtl] = useState(interval(bucket.default_ttl));
  const [quota, setQuota] = useState(toMb(bucket.quota_bytes));
  const [max, setMax] = useState(toMb(bucket.max_object_bytes));
  const [keep, setKeep] = useState(String(bucket.keep_versions));
  const [arch, setArch] = useState(interval(bucket.archive_after));

  useEffect(() => { ref.current?.showModal(); }, []);

  function submit(e: FormEvent) {
    e.preventDefault();
    const body: BucketSettings = {
      client: client.trim() || null,
      defaultTtl: ttl.trim() || null,
      quotaBytes: quota ? Number(quota) * MB : null,
      maxObjectBytes: Number(max) * MB,
      keepVersions: Number(keep),
    };
    if (arch.trim()) body.archiveAfter = arch.trim();
    onSave(body);
  }

  return (
    <dialog ref={ref} onClose={onClose}>
      <form onSubmit={submit}>
        <h3>{t.admin.settings} <span className="mono">{bucket.name}</span></h3>
        <div className="body">
          <label>{t.admin.ownerHint}<input value={client} onChange={(e) => setClient(e.target.value)} /></label>
          <label>{t.admin.ttlHint}<input value={ttl} onChange={(e) => setTtl(e.target.value)} /></label>
          <label>
            {t.admin.quotaHint}
            <input type="number" min="1" value={quota} onChange={(e) => setQuota(e.target.value)} />
          </label>
          <label>
            {t.admin.maxHint}
            <input type="number" min="1" value={max} onChange={(e) => setMax(e.target.value)} />
          </label>
          <label>
            {t.admin.keepHint}
            <input type="number" min="1" value={keep} onChange={(e) => setKeep(e.target.value)} />
          </label>
          <label>
            {t.admin.archiveHint}
            <input value={arch} onChange={(e) => setArch(e.target.value)} placeholder="12 months" />
          </label>
        </div>
        <div className="foot">
          <button type="button" className="btn sec" onClick={() => ref.current?.close()}>{t.admin.cancel}</button>
          <button className="btn" disabled={busy}>{t.admin.save}</button>
        </div>
      </form>
    </dialog>
  );
}
