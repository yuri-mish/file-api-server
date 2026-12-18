const BASE = '/v1/account';
const V1 = '/v1';

export interface Account {
  name: string;
  email: string;
  status: 'pending' | 'active' | 'blocked';
  lang: string;
  createdAt: string;
  approvedAt: string | null;
}

export interface ApiKey {
  id: number;
  key_prefix: string;
  created_at: string;
  revoked_at: string | null;
  works: boolean;
}

export interface Me extends Account {
  keys: ApiKey[];
  buckets: number;
  bucketLimit: number;
}

export interface FileItem {
  id: string;
  key: string;
  original_name: string;
  comment: string | null;
  tags: string[];
  owner_ref: string | null;
  created_at: string;
  expires_at: string | null;
  size_bytes: string | null;
  detected_mime: string | null;
  tier: string | null;
  /** скільки діючих постійних посилань на цей файл */
  shares: number;
}

export interface ShareLink {
  id: string;
  url: string;
  version: number | null;
  inline: boolean;
  comment: string | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  hits: string;
  works: boolean;
}

export interface Bucket {
  id: number;
  name: string;
  client: string | null;
  default_ttl: Record<string, number> | null;
  keep_versions: number;
  quota_bytes: string | null;
  used_bytes: string;
  max_object_bytes: string;
  files: number;
  versions: number;
}

/** Помилка від сервера: code перекладається в інтерфейсі, message — запасний варіант */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit = {}, base = BASE): Promise<T> {
  const r = await fetch(base + path, {
    ...init,
    credentials: 'same-origin',
    headers: init.body ? { 'content-type': 'application/json' } : undefined,
  });
  const text = await r.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* не JSON — лишаємо null */ }
  if (!r.ok) throw new ApiError(data?.error ?? `${r.status} ${r.statusText}`, r.status, data?.code);
  return data as T;
}

const post = <T>(path: string, body?: unknown) =>
  call<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export const api = {
  me: () => call<Me>('/me'),
  /** Мова листів; інтерфейс перемикається в браузері окремо */
  setLang: (lang: string) => call<Account>('/me', { method: 'PATCH', body: JSON.stringify({ lang }) }),
  register: (name: string, email: string, password: string, lang: string) =>
    post<Account>('/register', { name, email, password, lang }),
  login: (email: string, password: string) => post<Account>('/login', { email, password }),
  logout: () => post<{ ok: true }>('/logout'),
  newKey: () => post<ApiKey & { key: string; retiredKeys: number; graceHours: number }>('/key'),
  buckets: () => call<{ items: Bucket[]; limit: number }>('/buckets'),
  createBucket: (body: { name: string; defaultTtl?: string; keepVersions?: number }) =>
    post<Bucket>('/buckets', body),
  patchBucket: (name: string, body: { defaultTtl?: string | null; keepVersions?: number }) =>
    call<Bucket>(`/buckets/${encodeURIComponent(name)}`, { method: 'PATCH', body: JSON.stringify(body) }),
  /** force: знести разом з файлами й байтами на диску — незворотно */
  deleteBucket: (name: string, force = false) =>
    call<{ deleted: true; files: number; versions: number; bytes: number }>(
      `/buckets/${encodeURIComponent(name)}${force ? '?force=1' : ''}`, { method: 'DELETE' }),

  // --- файли: ті самі /v1/files*, що й для інтеграцій, але на сесії-cookie
  files: (bucket: string, q = '', limit = 50) =>
    call<{ items: FileItem[] }>(
      `/files?bucket=${encodeURIComponent(bucket)}&q=${encodeURIComponent(q)}&limit=${limit}`, {}, V1),

  createFile: (bucket: string, originalName: string) =>
    call<{ id: string; uploadUrl: string; maxBytes: number }>(
      '/files', { method: 'POST', body: JSON.stringify({ bucket, originalName }) }, V1),

  signFile: (id: string, ttlSeconds = 900) =>
    call<{ url: string; expiresAt: string }>(
      `/files/${id}/sign`, { method: 'POST', body: JSON.stringify({ ttlSeconds }) }, V1),

  deleteFile: (id: string) =>
    call<{ deleted: true }>(`/files/${id}`, { method: 'DELETE' }, V1),

  shares: (id: string) => call<{ items: ShareLink[] }>(`/files/${id}/shares`, {}, V1),

  createShare: (id: string, body: { inline?: boolean; ttlSeconds?: number | null } = {}) =>
    call<ShareLink>(`/files/${id}/shares`, { method: 'POST', body: JSON.stringify(body) }, V1),

  revokeShare: (id: string, shareId: string) =>
    call<{ revoked: true }>(`/files/${id}/shares/${shareId}/revoke`, { method: 'POST' }, V1),
};

/**
 * Завантаження через XHR, а не fetch: лише так видно поступ.
 * Посилання вже підписане, тож ключ чи cookie тут не потрібні.
 */
export function uploadTo(
  url: string, file: File, onProgress: (percent: number) => void,
): Promise<{ id: string; version: number; size: number; mime: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let data: any = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* не JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(data?.error ?? `${xhr.status}`, xhr.status, data?.code));
    };
    xhr.onerror = () => reject(new ApiError('network error', 0));
    xhr.send(file);
  });
}

// Форматування (байти, інтервали, дати) живе в i18n.tsx: воно залежить від мови
