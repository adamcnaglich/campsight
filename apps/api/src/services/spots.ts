import axios from 'axios';
import { log } from '../lib/logger';

const RECREATION_GOV_SITES = 'https://www.recreation.gov/api/search/campsites';

export interface Point {
  lat: number;
  lng: number;
}

/**
 * Where campgrounds' sites really are. Recreation.gov gives some campgrounds
 * the same listed position (a town, a ranger station), which can be 30 miles
 * from the sites. Null: its sites have no positions either.
 */
const known = new Map<string, { at: Point | null; until: number }>();
const asking = new Map<string, Promise<void>>();
const DAY = 24 * 60 * 60 * 1000;
const AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];

export function toPoint(lat: unknown, lng: unknown): Point | null {
  const p = { lat: parseFloat(String(lat)), lng: parseFloat(String(lng)) };
  return Number.isFinite(p.lat) && Number.isFinite(p.lng) && (p.lat || p.lng)
    ? p
    : null;
}

/** The site nearest the middle of them all: along a river, still on it. */
export function middleSite(sites: Point[]): Point | null {
  if (!sites.length) return null;
  const median = (values: number[]) =>
    values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const lat = median(sites.map((s) => s.lat));
  const lng = median(sites.map((s) => s.lng));
  const narrow = Math.cos((lat * Math.PI) / 180);
  const away = (s: Point) => (s.lat - lat) ** 2 + ((s.lng - lng) * narrow) ** 2;
  return sites.reduce((best, s) => (away(s) < away(best) ? s : best));
}

async function ask(id: string): Promise<void> {
  if (running >= AT_ONCE) {
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    const params = new URLSearchParams({ size: '100', start: '0' });
    params.append('fq', `asset_id:${id}`);
    const { data } = await axios.get<{
      campsites?: { latitude?: string; longitude?: string }[];
    }>(`${RECREATION_GOV_SITES}?${params}`, { timeout: 10_000 });
    const sites = (data.campsites ?? [])
      .map((s) => toPoint(s.latitude, s.longitude))
      .filter((p) => p !== null);
    known.set(id, { at: middleSite(sites), until: Date.now() + 7 * DAY });
  } catch (error) {
    // Its listed position will do for now.
    known.set(id, { at: null, until: Date.now() + 10 * 60 * 1000 });
    const { code, response } = axios.isAxiosError(error)
      ? error
      : { code: undefined, response: undefined };
    log.available.warn(
      { campgroundId: id, code, status: response?.status },
      "Failed to find a campground's sites",
    );
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/**
 * Finds these campgrounds' sites, for as long as `patience` (ms) lasts. The
 * rest carry on, and are known the next time.
 */
export async function findSpots(
  ids: string[],
  patience: number,
): Promise<void> {
  const now = Date.now();
  const pending = ids
    .filter((id) => (known.get(id)?.until ?? 0) < now)
    .map((id) => {
      const current =
        asking.get(id) ?? ask(id).finally(() => asking.delete(id));
      asking.set(id, current);
      return current;
    });
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(pending),
    new Promise((resolve) => (timer = setTimeout(resolve, patience))),
  ]);
  clearTimeout(timer);
}

export const spotOf = (id: string): Point | null => known.get(id)?.at ?? null;
