/**
 * Root-disk usage samples kept on the phone (one an hour, 30 days) from the
 * regular metrics poll, and a fill-up forecast from them.
 */
import { useEffect, useState } from 'react';

import { loadItem, saveItem } from './storage';

/** [timestamp ms, used bytes, total bytes] */
export type DiskSample = [number, number, number];

const KEY = (id: string) => `disk_history_${id}`;
const EVERY_MS = 60 * 60_000;
const KEEP_MS = 30 * 86_400_000;

const cache = new Map<string, DiskSample[]>();
const loading = new Map<string, Promise<DiskSample[]>>();

async function load(id: string): Promise<DiskSample[]> {
  const c = cache.get(id);
  if (c) return c;
  let p = loading.get(id);
  if (!p) {
    p = loadItem(KEY(id))
      .then((raw) => {
        const v = raw ? (JSON.parse(raw) as DiskSample[]) : [];
        return Array.isArray(v) ? v : [];
      })
      .catch(() => [] as DiskSample[])
      .then((v) => {
        cache.set(id, v);
        loading.delete(id);
        return v;
      });
    loading.set(id, p);
  }
  return p;
}

/** Called on every metrics poll; stores at most one sample an hour. */
export async function recordDisk(id: string, used: number, total: number, now = Date.now()) {
  if (!total) return;
  const list = await load(id);
  const last = list[list.length - 1];
  if (last && now - last[0] < EVERY_MS) return;
  const next = [...list.filter((s) => now - s[0] < KEEP_MS), [now, used, total] as DiskSample];
  cache.set(id, next);
  await saveItem(KEY(id), JSON.stringify(next)).catch(() => {});
}

export type DiskForecast =
  | { kind: 'collecting'; hours: number }
  | { kind: 'stable'; perDay: number }
  | { kind: 'filling'; perDay: number; days: number };

/**
 * Linear trend over the last 14 days. Needs a day of data; growth under
 * 0.05% of the disk a day counts as stable. `avail`: what programs can really still take
 * (ext4 keeps 5% for root).
 */
export function forecast(samples: DiskSample[], now: number, avail?: number): DiskForecast | null {
  const last = samples[samples.length - 1];
  // Samples from before the disk was resized don't count.
  let recent = samples.filter((s) => now - s[0] < 14 * 86_400_000 && s[2] === last[2]);
  if (!recent.length) return null;
  // A cleanup would hide the growth: look only at what came after the last big one, once
  // there is a day of it.
  for (let i = recent.length - 1; i > 0; i--)
    if (recent[i - 1][1] - recent[i][1] > recent[i][2] * 0.03) {
      if (recent[recent.length - 1][0] - recent[i][0] >= 86_400_000) recent = recent.slice(i);
      break;
    }
  const span = recent[recent.length - 1][0] - recent[0][0];
  if (recent.length < 4 || span < 86_400_000)
    return { kind: 'collecting', hours: Math.max(0, Math.round(span / 3_600_000)) };
  const n = recent.length;
  const xs = recent.map((s) => (s[0] - recent[0][0]) / 86_400_000);
  const ys = recent.map((s) => s[1]);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  const perDay = den > 0 ? num / den : 0;
  const [, used, total] = recent[n - 1];
  if (perDay <= total * 0.0005) return { kind: 'stable', perDay };
  return { kind: 'filling', perDay, days: Math.max(0, (avail ?? total - used) / perDay) };
}

export function useDiskHistory(id: string | undefined) {
  const [samples, setSamples] = useState<DiskSample[] | null>(null);
  useEffect(() => {
    if (!id) return;
    let alive = true;
    load(id).then((v) => alive && setSamples(v));
    return () => {
      alive = false;
    };
  }, [id]);
  return samples;
}
