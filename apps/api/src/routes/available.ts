import { Router, Request, Response } from 'express';
import axios from 'axios';
import * as path from 'path';
import { log } from '../lib/logger';
import { getClientIp } from '../middleware/auth';
import {
  Bounds,
  CatalogKeeper,
  gather,
  regions,
  SEARCH_LIMIT,
} from '../services/catalog';
import { Keep } from '../services/keep';
import { findSpots, Point, spotOf, toPoint } from '../services/spots';

const router = Router();

const RECREATION_GOV_SEARCH = 'https://www.recreation.gov/api/search';
const IP_API_BASE = 'http://ip-api.com/json';
const DEFAULT_COORDS = { lat: 42.3297, lng: -83.0425 };
// Region used when the client IP cannot be geolocated. On a LAN that is every
// request, so this is effectively the home region for the "near you" strip.
const HOME_REGION = (process.env.HOME_REGION || 'Michigan').trim();

function isLocalIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^::ffff:/, '');
  return (
    !ip ||
    ip === '::1' ||
    ip.startsWith('127.') ||
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    // 172.16.0.0/12, which includes Docker's bridge networks
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
  );
}

interface GeoResult {
  lat: number;
  lng: number;
  regionName: string;
  source: string;
}

const DEFAULT_GEO: Omit<GeoResult, 'source'> = {
  lat: DEFAULT_COORDS.lat,
  lng: DEFAULT_COORDS.lng,
  regionName: HOME_REGION,
};

async function geoFromIp(ip: string): Promise<GeoResult> {
  if (isLocalIp(ip)) {
    log.available.debug({ ip }, 'Local IP detected, using default coords');
    return { ...DEFAULT_GEO, source: 'default:local-ip' };
  }
  const cleanIp = ip.replace(/^::ffff:/, '');
  try {
    const response = await axios.get<{
      status: 'success' | 'fail';
      message?: string;
      lat?: number;
      lon?: number;
      regionName?: string;
    }>(`${IP_API_BASE}/${cleanIp}`, { timeout: 3000 });

    const { data } = response;

    if (data.status === 'fail') {
      log.available.warn(
        { ip: cleanIp, message: data.message },
        'ip-api.com returned a failure response',
      );
      return { ...DEFAULT_GEO, source: 'default:ip-api-error' };
    }

    if (data.lat && data.lon && data.regionName) {
      log.available.debug(
        {
          ip: cleanIp,
          lat: data.lat,
          lng: data.lon,
          regionName: data.regionName,
        },
        'IP geolocation resolved',
      );
      return {
        lat: data.lat,
        lng: data.lon,
        regionName: data.regionName,
        source: 'ip-api',
      };
    }

    log.available.warn(
      { ip: cleanIp, data },
      'ip-api.com returned incomplete data',
    );
  } catch (err) {
    if (axios.isAxiosError(err)) {
      const status = err.response?.status;
      if (status === 429) {
        log.available.error(
          { ip: cleanIp, status },
          'ip-api.com rate limit hit (429) — falling back to default coords',
        );
      } else if (err.code === 'ECONNABORTED') {
        log.available.warn(
          { ip: cleanIp },
          'ip-api.com request timed out — falling back to default coords',
        );
      } else {
        log.available.warn(
          { ip: cleanIp, status, code: err.code, message: err.message },
          'ip-api.com request failed — falling back to default coords',
        );
      }
    } else {
      log.available.warn(
        { ip: cleanIp, err },
        'Unexpected error during IP geolocation — falling back to default coords',
      );
    }
  }
  return { ...DEFAULT_GEO, source: 'default:fallback' };
}

function toDateString(year: number, month: number, day: number): string {
  const m = String(month + 1).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}T00:00:00.000Z`;
}

function getUpcomingMonthDates(): { start_date: string; end_date: string } {
  const now = new Date();

  const end = new Date(now);
  end.setDate(now.getDate() + 30);

  return {
    start_date: toDateString(now.getFullYear(), now.getMonth(), now.getDate()),
    end_date: toDateString(end.getFullYear(), end.getMonth(), end.getDate()),
  };
}

/**
 * GET /api/available
 *
 * Returns available campgrounds near the requester's location (resolved
 * from their IP address) for the upcoming month via Recreation.gov.
 */
router.get('/', async (req: Request, res: Response) => {
  // Prevent ETags / 304s — each request is IP-specific and must never be served from cache
  res.set('Cache-Control', 'no-store');

  const ip = getClientIp(req);
  log.available.debug(
    { ip, forwardedFor: req.headers['x-forwarded-for'] },
    'Available request received',
  );

  try {
    const { lat, lng, regionName, source: geoSource } = await geoFromIp(ip);
    const { start_date, end_date } = getUpcomingMonthDates();

    const params = new URLSearchParams({
      start_date,
      end_date,
      sort: 'available',
      size: '9',
      start: '0',
      include_partially_available: 'true',
      include_notreservable: 'false',
      include_unavailable: 'false',
      location: regionName,
    });
    params.append('fq', 'campsite_type_of_use:Overnight');
    params.append('fq', 'campsite_type_of_use:na');
    params.append('fq', 'entity_type:campground');

    log.available.debug(
      { url: `${RECREATION_GOV_SEARCH}?${params.toString()}` },
      'Recreation.gov search URL',
    );

    const { data } = await axios.get<{ results?: unknown[]; total?: number }>(
      `${RECREATION_GOV_SEARCH}?${params.toString()}`,
      { timeout: 8000 },
    );

    log.available.info(
      { ip, lat, lng, regionName, geoSource, total: data.total },
      'Available campgrounds fetched',
    );
    res.json({ data: data.results ?? [] });
  } catch (error) {
    log.available.error(
      { err: error, ip },
      'Failed to fetch available campgrounds',
    );
    res
      .status(502)
      .json({ error: { message: 'Failed to fetch available campgrounds' } });
  }
});

interface FoundCampground {
  entity_id: string;
  name: string;
  parent_name?: string;
  preview_image_url?: string;
  city?: string;
  state_code?: string;
  latitude?: string;
  longitude?: string;
  availability?: string | null;
  number_of_ratings?: number;
}

const MINUTE = 60 * 1000;
/** Openings change; where the campgrounds are hardly does. */
const searches = new Keep<FoundCampground[]>(
  30 * MINUTE,
  7 * 24 * 60 * MINUTE,
  150,
);

/**
 * Every campground that takes reservations around a point, full ones too, each
 * with its availability over the next 30 days. The radius is in kilometres;
 * Recreation.gov stops at 500 results, and at about 450 km.
 */
async function campgroundsAround(
  { lat, lng }: Point,
  radius: number,
  size: number,
  nearestFirst: boolean,
): Promise<FoundCampground[]> {
  const params = new URLSearchParams({
    ...getUpcomingMonthDates(),
    lat: String(lat),
    lng: String(lng),
    radius: String(Math.ceil(radius)),
    size: String(size),
    start: '0',
    include_unavailable: 'true',
    include_partially_available: 'true',
    include_notreservable: 'false',
  });
  if (nearestFirst) params.set('sort', 'distance');
  params.append('fq', 'entity_type:campground');
  params.append('fq', 'campsite_type_of_use:Overnight');
  params.append('fq', 'campsite_type_of_use:na');
  const { data } = await axios.get<{ results?: FoundCampground[] }>(
    `${RECREATION_GOV_SEARCH}?${params.toString()}`,
    { timeout: 12000 },
  );
  return (data.results ?? []).filter((c) => position(c)).map(slim);
}

/** The same, from what's kept if it's recent, and where their sites are. */
async function keptAround(
  middle: Point,
  radius: number,
  size: number,
  nearestFirst: boolean,
): Promise<FoundCampground[]> {
  const place = `${middle.lat}:${middle.lng}:${Math.ceil(radius)}:${size}`;
  const found = await searches.get(place, () =>
    campgroundsAround(middle, radius, size, nearestFirst),
  );
  return trueSpots(found, 2500);
}

/** Only what's used of it: the whole answer can be 4 MB. */
function slim(c: FoundCampground): FoundCampground {
  return {
    entity_id: c.entity_id,
    name: c.name,
    parent_name: c.parent_name,
    preview_image_url: c.preview_image_url,
    city: c.city,
    state_code: c.state_code,
    latitude: c.latitude,
    longitude: c.longitude,
    availability: c.availability,
    number_of_ratings: c.number_of_ratings,
  };
}

function position(c: FoundCampground): Point | null {
  return toPoint(c.latitude, c.longitude);
}

/**
 * Campgrounds listed at one spot are put where their sites are: the listed one
 * is often just the nearest town.
 */
async function trueSpots(
  all: FoundCampground[],
  patience: number,
): Promise<FoundCampground[]> {
  // (A thousandth of a degree: some 100 metres.)
  const key = (c: FoundCampground) => {
    const p = position(c) as Point;
    return `${p.lat.toFixed(3)}:${p.lng.toFixed(3)}`;
  };
  const count = new Map<string, number>();
  for (const c of all) count.set(key(c), (count.get(key(c)) ?? 0) + 1);
  const shared = new Set(
    all.filter((c) => (count.get(key(c)) ?? 0) > 1).map((c) => c.entity_id),
  );
  await findSpots([...shared], patience);
  return all.map((c) => {
    const spot = shared.has(c.entity_id) ? spotOf(c.entity_id) : null;
    return spot
      ? { ...c, latitude: String(spot.lat), longitude: String(spot.lng) }
      : c;
  });
}

function kmBetween(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Only what a list or a map needs. */
function brief(c: FoundCampground) {
  return {
    entity_id: c.entity_id,
    name: c.name,
    parent_name: c.parent_name,
    preview_image_url: c.preview_image_url,
    city: c.city,
    state_code: c.state_code,
    latitude: c.latitude,
    longitude: c.longitude,
    number_of_ratings: c.number_of_ratings,
    has_openings:
      c.availability === 'available' ||
      c.availability === 'partially available',
  };
}

const NEARBY_COUNT = 9;
const AREA_COUNT = 40;
/** How far (km) a campground's sites can be from where it's listed. */
const STRAY = 70;
/** Search circles (km), used again as the map moves a little. */
const CIRCLES = [110, 160, 240];

/**
 * A circle that covers `radius` around a point. Up to a size it's one of a
 * fixed few, set on a grid, so that looking around nearby finds it kept.
 * (Larger ones would run into the 500 limit and leave some out.)
 */
export function circleOver(middle: Point, radius: number) {
  for (const circle of CIRCLES) {
    const step = (circle * 0.2) / 111;
    const lat = Math.round(middle.lat / step) * step;
    const across = step / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
    const lng = Math.round(middle.lng / across) * across;
    const center = { lat: Number(lat.toFixed(3)), lng: Number(lng.toFixed(3)) };
    if (kmBetween(center, middle) + radius <= circle) {
      return { center, radius: circle };
    }
  }
  return { center: middle, radius };
}

/**
 * At most AREA_COUNT, spread over the whole area rather than bunched where
 * campgrounds are dense: the best of each cell of a grid, then the second best.
 * The grid is fixed to the ground, so moving the map keeps the same ones.
 * Ones with openings come first, then the most reviewed.
 */
function spread(found: FoundCampground[], b: Bounds): FoundCampground[] {
  if (found.length <= AREA_COUNT) return found;
  const open = (c: FoundCampground) => (brief(c).has_openings ? 1 : 0);
  const ranked = [...found].sort(
    (x, y) =>
      open(y) - open(x) ||
      (y.number_of_ratings ?? 0) - (x.number_of_ratings ?? 0),
  );
  const size = (span: number) => 2 ** Math.round(Math.log2(span / 6));
  const tall = size(b.north - b.south);
  const wide = size(b.east - b.west);
  const taken = new Map<string, number>();
  const rounds = ranked.map((c) => {
    const p = position(c) as Point;
    const row = Math.floor(p.lat / tall);
    const column = Math.floor(p.lng / wide);
    const cell = `${row}:${column}`;
    const round = taken.get(cell) ?? 0;
    taken.set(cell, round + 1);
    return { c, round };
  });
  return rounds
    .sort((x, y) => x.round - y.round)
    .slice(0, AREA_COUNT)
    .map(({ c }) => c);
}

const catalog = new CatalogKeeper(
  path.join(
    path.dirname(process.env.DATABASE_PATH || 'data/campsight.db'),
    'campgrounds.json',
  ),
  async () => {
    const all = await gather(
      regions(),
      (b) => {
        const middle = {
          lat: (b.south + b.north) / 2,
          lng: (b.west + b.east) / 2,
        };
        const corner = Math.max(
          kmBetween(middle, { lat: b.south, lng: b.west }),
          kmBetween(middle, { lat: b.north, lng: b.west }),
        );
        return campgroundsAround(middle, corner, SEARCH_LIMIT, false);
      },
      500,
    );
    return (await trueSpots(all, 15 * MINUTE)).map(brief);
  },
);
export const startCatalog = () => catalog.start();

/**
 * GET /api/available/all
 * Every campground, as { at, campgrounds }: for the app to keep, so its map
 * needn't wait. `at` is when they were gathered, in ms.
 */
router.get('/all', (_req: Request, res: Response) => {
  if (!catalog.current) {
    return res
      .status(503)
      .json({ error: { message: 'Still gathering campgrounds' } });
  }
  return res.json({ data: catalog.current });
});

const within = (n: unknown, limit: number): n is number =>
  typeof n === 'number' && Math.abs(n) <= limit;
/** To about a mile. */
const rough = (n: number) => Number(n.toFixed(2));

/**
 * POST /api/available
 * Campgrounds to watch, full or not, each with `has_openings`:
 * - { lat, lng }: the nearest few, nearest first.
 * - { south, west, north, east }: those in that area, as { campgrounds, total }.
 *
 * A body rather than a query, so positions stay out of access logs; they are
 * rounded to about a mile, and never logged. Answers are kept in memory for a
 * while, by place alone: not who asked.
 */
router.post('/', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { lat, lng, south, west, north, east } = body;

  try {
    if (within(lat, 90) && within(lng, 180)) {
      const found = await keptAround(
        { lat: rough(lat), lng: rough(lng) },
        450,
        NEARBY_COUNT,
        true,
      );
      log.available.info({ total: found.length }, 'Nearest campgrounds');
      return res.json({ data: found.map(brief) });
    }

    if (
      within(south, 90) &&
      within(north, 90) &&
      within(west, 180) &&
      within(east, 180) &&
      south < north &&
      west < east
    ) {
      const area: Bounds = {
        south: rough(south) - 0.01,
        west: rough(west) - 0.01,
        north: rough(north) + 0.01,
        east: rough(east) + 0.01,
      };
      const middle = {
        lat: (area.south + area.north) / 2,
        lng: (area.west + area.east) / 2,
      };
      const corner = Math.max(
        kmBetween(middle, { lat: area.south, lng: area.west }),
        kmBetween(middle, { lat: area.north, lng: area.west }),
      );
      const { center, radius } = circleOver(
        middle,
        // (Zoomed far out, the edges matter less than the 500 limit.)
        corner < 150 ? corner + STRAY : corner,
      );
      const found = (
        await keptAround(center, radius, SEARCH_LIMIT, false)
      ).filter((c) => {
        const p = position(c) as Point;
        return (
          p.lat >= area.south &&
          p.lat <= area.north &&
          p.lng >= area.west &&
          p.lng <= area.east
        );
      });
      log.available.info({ total: found.length }, 'Campgrounds in an area');
      return res.json({
        data: {
          campgrounds: spread(found, area).map(brief),
          total: found.length,
        },
      });
    }

    return res.status(400).json({
      error: { message: 'Send lat and lng, or south, west, north and east' },
    });
  } catch (error) {
    // (Not the error itself: it carries the request's URL.)
    const { code, response } = axios.isAxiosError(error)
      ? error
      : { code: undefined, response: undefined };
    log.available.error(
      { code, status: response?.status },
      'Failed to fetch campgrounds for a place',
    );
    return res
      .status(502)
      .json({ error: { message: 'Recreation.gov did not answer' } });
  }
});

export default router;
