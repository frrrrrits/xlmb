const STORAGE_KEY_SESSION = 'meweb_session_token';
const STORAGE_KEY_CSRF = 'meweb_csrf_token';

let sessionToken: string | null =
  typeof window !== 'undefined' ? localStorage.getItem(STORAGE_KEY_SESSION) : null;
let csrfToken: string | null =
  typeof window !== 'undefined' ? localStorage.getItem(STORAGE_KEY_CSRF) : null;

export function setSessionCredentials(token: string | null, csrf: string | null) {
  sessionToken = token;
  csrfToken = csrf;
  if (typeof window !== 'undefined') {
    if (token) {
      localStorage.setItem(STORAGE_KEY_SESSION, token);
    } else {
      localStorage.removeItem(STORAGE_KEY_SESSION);
    }
    if (csrf) {
      localStorage.setItem(STORAGE_KEY_CSRF, csrf);
    } else {
      localStorage.removeItem(STORAGE_KEY_CSRF);
    }
  }
}

export function clearSessionCredentials() {
  sessionToken = null;
  csrfToken = null;
  if (typeof window !== 'undefined') {
    localStorage.removeItem(STORAGE_KEY_SESSION);
    localStorage.removeItem(STORAGE_KEY_CSRF);
  }
}

export function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (sessionToken) {
    headers.Authorization = `Bearer ${sessionToken}`;
  }
  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }
  return headers;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...getAuthHeaders(),
    ...(init.headers as Record<string, string> | undefined),
  };

  const res = await fetch(path, {
    ...init,
    headers,
  });

  if (!res.ok) {
    let msg = `Permintaan gagal (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) msg = data.error;
    } catch {
      // ignore json parse error
    }
    throw new ApiError(msg, res.status);
  }

  return res.json() as Promise<T>;
}

export async function downloadSentryJsonl(): Promise<string> {
  const res = await fetch('/api/sentry/export', {
    headers: getAuthHeaders(),
  });
  if (!res.ok) {
    throw new ApiError('Gagal mengekspor JSONL.', res.status);
  }
  return res.text();
}

export function downloadJsonFile(filename: string, data: unknown) {
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function formatRupiah(amount: number): string {
  return `Rp${amount.toLocaleString('id-ID')}`;
}

export function formatMbToGb(mb: number): string {
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function uploadCardamomArchive<T>(
  file: File,
  abi: string,
  onProgress: (percent: number) => void
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/cardamom/extract', true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Abi', abi);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T);
        } catch {
          reject(new ApiError('Respons server tidak valid.', xhr.status));
        }
        return;
      }
      let msg = `Ekstraksi gagal (${xhr.status})`;
      try {
        const parsed = JSON.parse(xhr.responseText) as { error?: string };
        if (parsed?.error) msg = parsed.error;
      } catch {
        // ignore parse error
      }
      reject(new ApiError(msg, xhr.status));
    };

    xhr.onerror = () => {
      reject(new ApiError('Koneksi jaringan terputus saat mengunggah berkas.', 0));
    };

    xhr.send(file);
  });
}

