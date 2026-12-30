// In-memory runtime configuration overlay backed by encrypted SQLite overrides.
// Resolution priority: Cardamom SQLite override (when applied) -> process.env[key].
// Secret values are never serialized or returned to the client.

export interface RuntimeOverrideEntry {
  envKey: string;
  value: string;
  sourceExtractionId: string;
  sourceFile: string;
  sourceGetter: string;
  updatedAt: string;
}

export interface RuntimeOverrideStatus {
  active: boolean;
  source_extraction_id: string | null;
  source_file: string | null;
  applied_at: string | null;
  applied_keys: string[];
  upstream_mode: 'sandbox' | 'live';
  live_ready: boolean;
}

const overrides = new Map<string, RuntimeOverrideEntry>();
let upstreamModePref: 'sandbox' | 'live' | null = null;

export function getRuntimeConfig(envKey: string): string | undefined {
  const hit = overrides.get(envKey);
  if (hit && hit.value.trim().length > 0) {
    return hit.value;
  }
  if (envKey === 'XDATA_KEY') {
    const aesFallback = overrides.get('AES_KEY_ASCII');
    if (aesFallback && aesFallback.value.trim().length > 0) {
      return aesFallback.value;
    }
  }
  const raw = process.env[envKey];
  if (raw && raw.trim().length > 0) {
    return raw;
  }
  if (envKey === 'XDATA_KEY') {
    const aesEnv = process.env.AES_KEY_ASCII;
    if (aesEnv && aesEnv.trim().length > 0) {
      return aesEnv;
    }
  }
  return undefined;
}

export function isLiveUpstreamReady(): boolean {
  const baseApi = (getRuntimeConfig('BASE_API_URL') || '').trim();
  const baseCiam = (getRuntimeConfig('BASE_CIAM_URL') || '').trim();
  return Boolean(baseApi && baseCiam);
}

export function setRuntimeUpstreamMode(mode: 'sandbox' | 'live' | null): void {
  upstreamModePref = mode;
}

export function getRuntimeUpstreamMode(): 'sandbox' | 'live' {
  const ready = isLiveUpstreamReady();
  if (upstreamModePref === 'live') {
    return ready ? 'live' : 'sandbox';
  }
  if (upstreamModePref === 'sandbox') {
    return 'sandbox';
  }
  if (
    process.env.ENABLE_LIVE_UPSTREAM === '1' &&
    process.env.UPSTREAM_MODE === 'live' &&
    ready
  ) {
    return 'live';
  }
  return 'sandbox';
}

export function replaceRuntimeOverrides(entries: RuntimeOverrideEntry[]): void {
  overrides.clear();
  for (const e of entries) {
    if (e.envKey && e.value.trim().length > 0) {
      overrides.set(e.envKey, e);
    }
  }
}

export function clearRuntimeOverridesMemory(): void {
  overrides.clear();
}

export function getRuntimeOverrideStatus(): RuntimeOverrideStatus {
  const upstream_mode = getRuntimeUpstreamMode();
  const live_ready = isLiveUpstreamReady();
  if (overrides.size === 0) {
    return {
      active: false,
      source_extraction_id: null,
      source_file: null,
      applied_at: null,
      applied_keys: [],
      upstream_mode,
      live_ready,
    };
  }
  const entries = [...overrides.values()];
  const latest = entries[0];
  return {
    active: true,
    source_extraction_id: latest.sourceExtractionId,
    source_file: latest.sourceFile,
    applied_at: latest.updatedAt,
    applied_keys: entries.map((e) => e.envKey).sort(),
    upstream_mode,
    live_ready,
  };
}
