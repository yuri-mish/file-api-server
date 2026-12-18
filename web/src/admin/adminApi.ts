import { ApiError } from '../api';

const BASE = '/v1/admin';
const KEY = 'fileApiAdminPass';

/** Пароль живе лише у вкладці браузера: закрили — треба вводити знову */
export const getPass = () => sessionStorage.getItem(KEY) ?? '';
export const setPass = (v: string) => sessionStorage.setItem(KEY, v);
export const clearPass = () => sessionStorage.removeItem(KEY);

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(BASE + path, {
    ...init,
    headers: {
      authorization: `Bearer ${getPass()}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const text = await r.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* не JSON */ }
  if (!r.ok) throw new ApiError(data?.error ?? `${r.status} ${r.statusText}`, r.status, data?.code);
  return data as T;
}

const post = <T>(path: string, body?: unknown) =>
  call<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export interface AdminClient {
  id: number;
  name: string;
  email: string;
  status: 'pending' | 'active' | 'blocked';
  lang: string;
  created_at: string;
  approved_at: string | null;
  buckets: number;
  live_keys: number;
}

export interface AdminBucket {
  id: number;
  name: string;
  client: string | null;
  root_path: string;
  default_ttl: Record<string, number> | null;
  keep_versions: number;
  archive_after: Record<string, number> | null;
  quota_bytes: string | null;
  used_bytes: string;
  max_object_bytes: string;
  allowed_mime: string[] | null;
  files: number;
  versions: number;
}

export interface AdminKey {
  id: number;
  client: string;
  key_prefix: string;
  created_at: string;
  revoked_at: string | null;
  buckets: number;
}

export interface BucketSettings {
  name?: string;
  client?: string | null;
  defaultTtl?: string | null;
  keepVersions?: number;
  archiveAfter?: string;
  quotaBytes?: number | null;
  maxObjectBytes?: number;
}

export const adminApi = {
  clients: () => call<{ items: AdminClient[] }>('/clients'),
  approve: (name: string) =>
    post<AdminClient & { mailSent: boolean }>(`/clients/${encodeURIComponent(name)}/approve`),
  block: (name: string) => post<AdminClient>(`/clients/${encodeURIComponent(name)}/block`),
  unblock: (name: string) => post<AdminClient>(`/clients/${encodeURIComponent(name)}/unblock`),
  deleteClient: (name: string) =>
    call<{ deleted: true; keysRemoved: number }>(
      `/clients/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  buckets: () => call<{ items: AdminBucket[] }>('/buckets'),
  createBucket: (body: BucketSettings) => post<AdminBucket>('/buckets', body),
  patchBucket: (name: string, body: BucketSettings) =>
    call<AdminBucket>(`/buckets/${encodeURIComponent(name)}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }),
  deleteBucket: (name: string, force = false) =>
    call<{ deleted: true; files: number; versions: number; bytes: number }>(
      `/buckets/${encodeURIComponent(name)}${force ? '?force=1' : ''}`, { method: 'DELETE' }),

  keys: () => call<{ items: AdminKey[] }>('/keys'),
  createKey: (client: string) => post<AdminKey & { key: string }>('/keys', { client }),
  revokeKey: (id: number) => post<AdminKey>(`/keys/${id}/revoke`),
};
