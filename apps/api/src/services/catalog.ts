import * as fs from 'fs';
import * as path from 'path';
import { log } from '../lib/logger';

/**
 * Every campground there is, so the map can be moved anywhere without waiting.
 * Gathered from Recreation.gov about once a day, slowly, and kept in a file
 * next to the database: there at once after a restart.
 */
export interface Bounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface Catalog<T> {
  at: number;
  campgrounds: T[];
}

/** One search gives this many at most: then its area is split in four. */
export const SEARCH_LIMIT = 500;
const HOUR = 60 * 60 * 1000;
const FRESH = 24 * HOUR;

/** The states, Alaska, Hawaii and the Caribbean, each small enough to search. */
export function regions(): Bounds[] {
  const all: Bounds[] = [
    { south: 18, west: -161, north: 23, east: -154 },
    { south: 17, west: -68, north: 19, east: -64 },
  ];
  const grid = (b: Bounds, tall: number, wide: number) => {
    for (let south = b.south; south < b.north; south += tall) {
      for (let west = b.west; west < b.east; west += wide) {
        all.push({ south, west, north: south + tall, east: west + wide });
      }
    }
  };
  grid({ south: 24, west: -125, north: 49, east: -65 }, 5, 6);
  grid({ south: 54, west: -170, north: 70, east: -130 }, 4, 8);
  return all;
}

const quarters = ({ south, west, north, east }: Bounds): Bounds[] => {
  const lat = (south + north) / 2;
  const lng = (west + east) / 2;
  return [
    { south, west, north: lat, east: lng },
    { south, west: lng, north: lat, east },
    { south: lat, west, north, east: lng },
    { south: lat, west: lng, north, east },
  ];
};

/**
 * Everything in these areas, each once. One search at a time, with a pause
 * between: the watches' own checks come first. If one fails twice, so does
 * this: a list with a hole in it is worse than yesterday's.
 */
export async function gather<T extends { entity_id: string }>(
  areas: Bounds[],
  search: (area: Bounds) => Promise<T[]>,
  pause: number,
): Promise<T[]> {
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const found = new Map<string, T>();
  const todo = areas.map((area) => ({ area, depth: 0 }));
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { area, depth } = next;
    const some = await search(area).catch(async () => {
      await wait(pause * 20);
      return search(area);
    });
    for (const c of some) found.set(c.entity_id, c);
    if (some.length >= SEARCH_LIMIT && depth < 5) {
      todo.push(...quarters(area).map((area) => ({ area, depth: depth + 1 })));
    }
    await wait(pause);
  }
  return [...found.values()];
}

export class CatalogKeeper<T> {
  private kept: Catalog<T> | null = null;
  private busy = false;

  constructor(
    private readonly file: string,
    private readonly make: () => Promise<T[]>,
  ) {}

  get current(): Catalog<T> | null {
    return this.kept;
  }

  start(): void {
    try {
      this.kept = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      // The first time, there is none.
    }
    setTimeout(() => void this.refresh(), 20 * 1000).unref();
    setInterval(() => void this.refresh(), HOUR).unref();
  }

  async refresh(): Promise<void> {
    if (this.busy || (this.kept && Date.now() - this.kept.at < FRESH)) return;
    this.busy = true;
    const at = Date.now();
    try {
      const campgrounds = await this.make();
      // (Far fewer than before: something is wrong over there, not here.)
      if (campgrounds.length < (this.kept?.campgrounds.length ?? 1) / 2) {
        throw new Error(`Only ${campgrounds.length} campgrounds`);
      }
      this.kept = { at, campgrounds };
      const half = `${this.file}.new`;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(half, JSON.stringify(this.kept));
      fs.renameSync(half, this.file);
      log.available.info(
        { total: campgrounds.length, seconds: (Date.now() - at) / 1000 },
        'Every campground gathered',
      );
    } catch (error) {
      log.available.warn(
        { message: (error as Error).message },
        'Could not gather every campground; trying again in an hour',
      );
    } finally {
      this.busy = false;
    }
  }
}
