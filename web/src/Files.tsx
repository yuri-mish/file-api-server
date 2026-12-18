import { useCallback, useEffect, useRef, useState } from 'react';
import { api, uploadTo, type Bucket, type FileItem, type ShareLink } from './api';
import { errorText, useI18n } from './i18n';
import { IconDownload, IconLink, IconTrash } from './Icons';

/** Робота з файлами бакета: список, завантаження, скачування, постійні посилання, видалення */
export function Files({ buckets, onChanged }: { buckets: Bucket[]; onChanged: () => Promise<void> }) {
  const { t, bytes, dateShort } = useI18n();
  const [bucket, setBucket] = useState('');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<FileItem[]>([]);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const [percent, setPercent] = useState<number | null>(null);
  const [shareFor, setShareFor] = useState<FileItem | null>(null);
  // технічний ключ потрібен рідко — за замовчуванням колонка прихована, вибір запам'ятовується
  const [showKey, setShowKey] = useState(() => localStorage.getItem('fileApiShowKey') === '1');
  const fileInput = useRef<HTMLInputElement>(null);

  // перший бакет обираємо самі, щоб таблиця не була порожньою без причини
  useEffect(() => {
    if (!bucket && buckets.length) setBucket(buckets[0].name);
  }, [buckets, bucket]);

  const load = useCallback(async () => {
    if (!bucket) { setItems([]); return; }
    try {
      setItems((await api.files(bucket, query)).items);
    } catch (e) {
      setError(errorText(t, e));
    }
  }, [bucket, query, t]);

  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(''); setBusy(true);
    try { await fn(); } catch (e) { setError(errorText(t, e)); } finally { setBusy(false); }
  };

  /** Створення картки й завантаження байтів — два кроки, другий із показом поступу */
  async function upload(file: File) {
    setInfo('');
    await run(async () => {
      const created = await api.createFile(bucket, file.name);
      setPercent(0);
      try {
        await uploadTo(created.uploadUrl, file, setPercent);
        setInfo(t.files.uploaded(file.name));
      } finally {
        setPercent(null);
      }
      await load();
      await onChanged();
    });
    if (fileInput.current) fileInput.current.value = '';
  }

  if (!buckets.length) return <p className="muted">{t.files.noBuckets}</p>;

  return (
    <>
      {error && <div className="msg err">{error}</div>}
      {info && <div className="msg ok">{info}</div>}

      <div className="row" style={{ marginBottom: 14 }}>
        <label>
          {t.files.bucket}
          <select value={bucket} onChange={(e) => setBucket(e.target.value)}>
            {buckets.map((b) => <option key={b.id} value={b.name}>{b.name}</option>)}
          </select>
        </label>
        <label style={{ flex: 1 }}>
          {t.files.search}
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t.files.searchHint} />
        </label>
        <label>
          {t.files.upload}
          <input
            ref={fileInput}
            type="file"
            disabled={busy}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }}
          />
        </label>
      </div>

      {percent !== null && (
        <div className="bar" style={{ marginBottom: 14 }}>
          <i style={{ width: `${percent}%` }} />
        </div>
      )}

      {items.length > 0 && (
        <label className="inline">
          <input
            type="checkbox"
            checked={showKey}
            onChange={(e) => {
              setShowKey(e.target.checked);
              localStorage.setItem('fileApiShowKey', e.target.checked ? '1' : '0');
            }}
          />
          {t.files.showKey}
        </label>
      )}

      {items.length === 0 ? (
        <p className="muted">{query ? t.files.nothingFound : t.files.empty}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>{t.files.colName}</th>
              {showKey && <th>{t.files.colKey}</th>}
              <th className="num">{t.files.colSize}</th>
              {showKey && <th>{t.files.colType}</th>}
              <th>{t.files.colDate}</th><th />
            </tr>
          </thead>
          <tbody>
            {items.map((f) => (
              <tr key={f.id}>
                <td>
                  {/* саме та назва, з якою файл завантажили */}
                  <b title={f.original_name}>{f.original_name}</b>
                  {f.shares > 0 && <> <span className="tag link">{t.files.shared}</span></>}
                  {f.size_bytes === null && <> <span className="tag warn">{t.files.notUploaded}</span></>}
                  {f.comment && <div className="muted" style={{ fontSize: 11.5 }}>{f.comment}</div>}
                </td>
                {showKey && <td className="muted mono" style={{ fontSize: 11 }}>{f.key}</td>}
                <td className="num">{f.size_bytes === null ? '—' : bytes(f.size_bytes)}</td>
                {showKey && <td className="muted">{f.detected_mime ?? '—'}</td>}
                <td className="num">{dateShort(f.created_at)}</td>
                <td className="actions">
                  {/* підписи показує браузер при наведенні — title; для доступності дублюємо в aria-label */}
                  <button
                    className="btn sec sm icon"
                    title={t.files.download}
                    aria-label={t.files.download}
                    disabled={busy || f.size_bytes === null}
                    onClick={() => run(async () => {
                      const { url } = await api.signFile(f.id);
                      window.open(url, '_blank', 'noopener');
                    })}
                  >
                    <IconDownload />
                  </button>
                  {' '}
                  {/* залита кнопка = на файл є діюче постійне посилання */}
                  <button
                    className={`btn sm icon ${f.shares > 0 ? 'linked' : 'sec'}`}
                    title={f.shares > 0 ? t.files.linksCount(f.shares) : t.files.links}
                    aria-label={f.shares > 0 ? t.files.linksCount(f.shares) : t.files.links}
                    disabled={f.size_bytes === null}
                    onClick={() => setShareFor(shareFor?.id === f.id ? null : f)}
                  >
                    <IconLink />
                    {f.shares > 1 && <span className="count">{f.shares}</span>}
                  </button>
                  {' '}
                  <button
                    className="btn danger sm icon"
                    title={t.files.delete}
                    aria-label={t.files.delete}
                    disabled={busy}
                    onClick={() => run(async () => {
                      if (!confirm(t.files.confirmDelete(f.original_name))) return;
                      await api.deleteFile(f.id);
                      setInfo(t.files.deleted(f.original_name));
                      await load();
                      await onChanged();
                    })}
                  >
                    <IconTrash />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {/* після зміни посилань оновлюємо список, щоб ознака в рядку була актуальна */}
      {shareFor && <Shares file={shareFor} onClose={() => setShareFor(null)} onChanged={load} />}
    </>
  );
}

/** Постійні посилання на файл: створити, скопіювати, відкликати */
function Shares({ file, onClose, onChanged }: {
  file: FileItem; onClose: () => void; onChanged: () => Promise<void>;
}) {
  const { t, date } = useI18n();
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setLinks((await api.shares(file.id)).items); } catch (e) { setError(errorText(t, e)); }
  }, [file.id, t]);

  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(''); setBusy(true);
    try { await fn(); } catch (e) { setError(errorText(t, e)); } finally { setBusy(false); }
  };

  return (
    <div className="card" style={{ marginTop: 14 }}>
      <h2>
        {t.files.linksFor} <span className="mono">{file.original_name}</span>
        <button className="btn sec sm" style={{ marginLeft: 'auto' }} onClick={onClose}>{t.files.close}</button>
      </h2>
      <div className="body">
        {error && <div className="msg err">{error}</div>}
        <p className="hint">{t.files.linksNote}</p>

        {links.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>{t.files.colLink}</th><th>{t.files.colOpened}</th>
                <th>{t.files.colState}</th><th />
              </tr>
            </thead>
            <tbody>
              {links.map((s) => (
                <tr key={s.id}>
                  <td className="mono" style={{ wordBreak: 'break-all' }}>{s.url}</td>
                  <td className="num">{s.hits}</td>
                  <td>
                    {!s.works ? <span className="tag err">{t.files.linkDead}</span>
                      : s.expires_at ? <span className="tag warn">{t.key.until(date(s.expires_at))}</span>
                      : <span className="tag ok">{t.files.linkForever}</span>}
                  </td>
                  <td className="num">
                    <button className="btn sec sm" onClick={() => navigator.clipboard?.writeText(s.url)}>
                      {t.key.copy}
                    </button>
                    {' '}
                    {s.works && (
                      <button className="btn danger sm" disabled={busy}
                              onClick={() => run(async () => {
                                if (!confirm(t.files.confirmRevoke)) return;
                                await api.revokeShare(file.id, s.id);
                                await load();
                                await onChanged();
                              })}>
                        {t.files.revoke}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <button className="btn" disabled={busy}
                onClick={() => run(async () => {
                  await api.createShare(file.id, { inline: true });
                  await load();
                  await onChanged();
                })}>
          {t.files.newLink}
        </button>
      </div>
    </div>
  );
}
