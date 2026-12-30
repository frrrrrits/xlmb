import { getDecryptedTokens, getSentrySampleCount, insertSentrySample, listSentrySamples } from './db.ts';
import { fetchLivePackages } from './liveClient.ts';
import type { SentryStatus } from './types.ts';
import { getUpstreamMode, pollQuotaDetails, refreshTokenSingleFlight } from './upstream.ts';

class SentryWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private intervalSec = 5;
  private rowCap = 120;
  private startedAt: string | null = null;
  private lastCapturedAt: string | null = null;
  private lastError: string | null = null;
  private autoStopped = false;
  private pollingInFlight = false;

  getStatus(): SentryStatus & { last_error?: string | null } {
    return {
      running: this.running,
      interval_sec: this.intervalSec,
      row_cap: this.rowCap,
      sample_count: getSentrySampleCount(),
      last_captured_at: this.lastCapturedAt,
      auto_stopped: this.autoStopped,
      started_at: this.startedAt,
      last_error: this.lastError,
    };
  }

  start(intervalSec?: number, rowCap?: number): { started: boolean; status: SentryStatus } {
    // Single-instance lock: cannot double-start (Spec §8)
    if (this.running) {
      return { started: false, status: this.getStatus() };
    }

    const nextInterval = Math.max(1, Math.min(300, Math.floor(intervalSec ?? this.intervalSec)));
    const nextCap = Math.max(10, Math.min(2000, Math.floor(rowCap ?? this.rowCap)));

    this.intervalSec = nextInterval;
    this.rowCap = nextCap;
    this.running = true;
    this.autoStopped = false;
    this.lastError = null;
    this.startedAt = new Date().toISOString();

    void this.captureTick();
    this.timer = setInterval(() => void this.captureTick(), this.intervalSec * 1000);

    return { started: true, status: this.getStatus() };
  }

  stop(auto = false): SentryStatus {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
    this.autoStopped = auto;
    return this.getStatus();
  }

  private async captureTick(): Promise<void> {
    if (!this.running || this.pollingInFlight) return;
    const count = getSentrySampleCount();
    if (count >= this.rowCap) {
      this.stop(true);
      return;
    }

    this.pollingInFlight = true;
    try {
      let quotas;
      if (getUpstreamMode() === 'live') {
        await refreshTokenSingleFlight(false);
        const tokens = getDecryptedTokens();
        if (!tokens) {
          throw new Error('Token tidak tersedia untuk Sentry live.');
        }
        const live = await fetchLivePackages(tokens.idToken);
        quotas = live.quotas;
      } else {
        quotas = pollQuotaDetails();
      }
      const sample = insertSentrySample(quotas);
      this.lastCapturedAt = sample.captured_at;
      this.lastError = null;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : 'Polling kuota gagal.';
    } finally {
      this.pollingInFlight = false;
    }

    if (getSentrySampleCount() >= this.rowCap) {
      this.stop(true);
    }
  }

  exportJsonl(): string {
    const samples = listSentrySamples(2000);
    return samples
      .map((s) =>
        JSON.stringify({
          id: s.id,
          captured_at: s.captured_at,
          total_remaining_mb: s.total_remaining_mb,
          total_used_mb: s.total_used_mb,
          quotas: s.quotas,
        })
      )
      .join('\n');
  }
}

export const sentryWorker = new SentryWorker();
