import fs from 'node:fs';
import path from 'node:path';
import type { EndpointRow } from './types.ts';

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export interface EndpointCatalogStats {
  total_rows: number;
  unique_non_empty_urls: number;
  unique_urls_incl_empty: number;
  duplicate_url_count: number;
  module_count: number;
  v9_on_v8_count: number;
  empty_base_url_count: number;
  wildcard_count: number;
  top_modules: Array<{ name: string; count: number }>;
}

let cachedRows: EndpointRow[] | null = null;
let cachedStats: EndpointCatalogStats | null = null;

function loadCatalog(): { rows: EndpointRow[]; stats: EndpointCatalogStats } {
  if (cachedRows && cachedStats) {
    return { rows: cachedRows, stats: cachedStats };
  }

  const csvPath = path.resolve(process.cwd(), 'public/assets/aistudio/api_endpoints_ebcfd840.csv');
  const raw = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  const dataLines = lines.slice(1);

  const urlFreq = new Map<string, number>();
  const rawParsed = dataLines.map((line, idx) => {
    const cols = parseCsvLine(line);
    const url = (cols[2] ?? '').trim();
    if (url) {
      urlFreq.set(url, (urlFreq.get(url) ?? 0) + 1);
    }
    return { idx, cols, url };
  });

  const moduleCounts = new Map<string, number>();
  const uniqueUrlsInclEmpty = new Set<string>();
  let v9OnV8 = 0;
  let emptyBase = 0;
  let wildcards = 0;

  const rows: EndpointRow[] = rawParsed.map(({ idx, cols, url }) => {
    const verb = (cols[0] ?? '').trim();
    const p = (cols[1] ?? '').trim();
    const urlKind = (cols[3] ?? '').trim();
    const baseUrl = (cols[4] ?? '').trim();
    const modul = (cols[5] ?? '').trim() || '(modul kosong)';
    const repo = (cols[6] ?? '').trim();
    const iface = (cols[7] ?? '').trim();
    const method = (cols[8] ?? '').trim();
    const dex = (cols[9] ?? '').trim();
    const params = (cols[10] ?? '').trim();
    const headers = (cols[11] ?? '').trim();

    uniqueUrlsInclEmpty.add(url);
    moduleCounts.set(modul, (moduleCounts.get(modul) ?? 0) + 1);

    const isV9OnV8 = p.includes('/v9/') && baseUrl.includes('v8/');
    const isEmptyBase = baseUrl.length === 0;
    const isWildcard = p.includes('{url}');
    const isDuplicate = url.length > 0 && (urlFreq.get(url) ?? 0) > 1;

    if (isV9OnV8) v9OnV8++;
    if (isEmptyBase) emptyBase++;
    if (isWildcard) wildcards++;

    return {
      row_number: idx + 1,
      verb,
      path: p,
      url,
      url_kind: urlKind,
      base_url: baseUrl,
      modul,
      repo,
      iface,
      method,
      dex,
      params,
      headers,
      is_v9_on_v8: isV9OnV8,
      is_empty_base: isEmptyBase,
      is_wildcard: isWildcard,
      is_duplicate: isDuplicate,
    };
  });

  let duplicateUrlCount = 0;
  for (const [, count] of urlFreq) {
    if (count > 1) duplicateUrlCount++;
  }

  const topModules = Array.from(moduleCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  const stats: EndpointCatalogStats = {
    total_rows: rows.length,
    unique_non_empty_urls: urlFreq.size,
    unique_urls_incl_empty: uniqueUrlsInclEmpty.size,
    duplicate_url_count: duplicateUrlCount,
    module_count: moduleCounts.size,
    v9_on_v8_count: v9OnV8,
    empty_base_url_count: emptyBase,
    wildcard_count: wildcards,
    top_modules: topModules,
  };

  cachedRows = rows;
  cachedStats = stats;
  return { rows, stats };
}

export function queryEndpoints(params: {
  q?: string;
  modul?: string;
  filter?: 'all' | 'v9_on_v8' | 'empty_base' | 'wildcard' | 'duplicate';
  limit?: number;
  offset?: number;
}) {
  const { rows, stats } = loadCatalog();
  const q = (params.q ?? '').trim().toLowerCase();
  const modul = (params.modul ?? '').trim();
  const filter = params.filter ?? 'all';
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
  const offset = Math.max(params.offset ?? 0, 0);

  const filtered = rows.filter((row) => {
    if (modul && modul !== 'all' && row.modul !== modul) return false;
    if (filter === 'v9_on_v8' && !row.is_v9_on_v8) return false;
    if (filter === 'empty_base' && !row.is_empty_base) return false;
    if (filter === 'wildcard' && !row.is_wildcard) return false;
    if (filter === 'duplicate' && !row.is_duplicate) return false;
    if (q) {
      const hay = `${row.verb} ${row.path} ${row.url} ${row.modul} ${row.repo} ${row.iface} ${row.method} ${row.dex}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return {
    stats,
    total_matched: filtered.length,
    limit,
    offset,
    rows: filtered.slice(offset, offset + limit),
  };
}
