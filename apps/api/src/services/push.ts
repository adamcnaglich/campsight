import { createHash, createPrivateKey, sign, type KeyObject } from 'crypto';
import * as fs from 'fs';
import * as http2 from 'http2';
import * as path from 'path';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { log } from '../lib/logger';

/**
 * Apple push notifications for the iPhone app, sent straight to APNs.
 *
 *   APNS_KEY_ID    the key's 10-character id; push is off while it is unset
 *   APNS_TEAM_ID   the Apple developer team
 *   APNS_TOPIC     the app's bundle id
 *   APNS_KEY_FILE  the .p8, default AuthKey.p8 beside the database
 *   APNS_HOST      overrides Apple's address, for tests
 */
export type PushEnvironment = 'production' | 'sandbox';

interface ApnsConfig {
  keyId: string;
  teamId: string;
  topic: string;
  key: KeyObject;
}

const HOSTS: Record<PushEnvironment, string> = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com',
};
// An opening is usually gone within hours: a phone that was off longer than
// this should not light up about it.
const EXPIRES_AFTER_S = 6 * 60 * 60;
const TIMEOUT_MS = 10_000;

let config: ApnsConfig | null | undefined;

export function getApnsConfig(): ApnsConfig | null {
  if (config !== undefined) return config;
  config = null;

  const keyId = process.env.APNS_KEY_ID?.trim();
  if (!keyId) return config;

  const teamId = process.env.APNS_TEAM_ID?.trim();
  const topic = process.env.APNS_TOPIC?.trim();
  const file =
    process.env.APNS_KEY_FILE?.trim() ||
    path.join(path.dirname(process.env.DATABASE_PATH || 'data/campsight.db'), 'AuthKey.p8');
  if (!teamId || !topic) {
    log.notify.error('APNS_KEY_ID is set but APNS_TEAM_ID or APNS_TOPIC is not; push is off');
    return config;
  }
  try {
    config = { keyId, teamId, topic, key: createPrivateKey(fs.readFileSync(file)) };
  } catch (error) {
    // Email still works, so a missing key must not take the server down.
    log.notify.error({ err: error, file }, 'Cannot read the APNs key; push is off');
  }
  return config;
}

// Apple wants the token renewed at least hourly, and no more than every 20 min.
const TOKEN_TTL_MS = 40 * 60 * 1000;
let providerToken = { value: '', at: 0 };

function getProviderToken(cfg: ApnsConfig): string {
  if (!providerToken.value || Date.now() - providerToken.at > TOKEN_TTL_MS) {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'ES256', kid: cfg.keyId })}.${part({
      iss: cfg.teamId,
      iat: Math.floor(Date.now() / 1000),
    })}`;
    const signature = sign('sha256', Buffer.from(unsigned), {
      key: cfg.key,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    providerToken = { value: `${unsigned}.${signature}`, at: Date.now() };
  }
  return providerToken.value;
}

// ─── Devices ───────────────────────────────────────────────────────────────────

function hashSession(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Remember a phone. It belongs to whoever registered it last. */
export function registerDevice(
  userId: string,
  sessionToken: string,
  token: string,
  environment: PushEnvironment,
) {
  const row = {
    userId,
    sessionHash: hashSession(sessionToken),
    environment,
    updatedAt: new Date().toISOString(),
  };
  db.insert(schema.pushDevices)
    .values({ token, ...row })
    .onConflictDoUpdate({ target: schema.pushDevices.token, set: row })
    .run();
}

export function removeDevice(userId: string, token: string) {
  db.delete(schema.pushDevices)
    .where(and(eq(schema.pushDevices.token, token), eq(schema.pushDevices.userId, userId)))
    .run();
}

// ─── Sending ───────────────────────────────────────────────────────────────────

export interface PushMessage {
  title: string;
  body: string;
  /** Groups a watch's alerts together on the phone. */
  threadId?: string;
  watchId?: number;
  /** Where the notification's Book button goes. */
  url?: string;
}

interface ApnsReply {
  status: number;
  reason: string;
}

function post(
  session: http2.ClientHttp2Session,
  cfg: ApnsConfig,
  token: string,
  payload: string,
): Promise<ApnsReply> {
  return new Promise((resolve, reject) => {
    const request = session.request({
      ':method': 'POST',
      ':path': `/3/device/${token}`,
      authorization: `bearer ${getProviderToken(cfg)}`,
      'apns-topic': cfg.topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + EXPIRES_AFTER_S),
      'content-type': 'application/json',
    });
    let status = 0;
    let body = '';
    request.setEncoding('utf8');
    request.setTimeout(TIMEOUT_MS, () => {
      request.close(http2.constants.NGHTTP2_CANCEL);
      reject(new Error('APNs timed out'));
    });
    request.on('response', (headers) => {
      status = Number(headers[':status']);
    });
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('error', reject);
    request.on('end', () => {
      let reason = '';
      try {
        reason = body ? String(JSON.parse(body).reason ?? '') : '';
      } catch {
        reason = body.slice(0, 100);
      }
      resolve({ status, reason });
    });
    request.end(payload);
  });
}

/**
 * Send to every phone a user has registered. Returns how many Apple accepted.
 * Never throws: push is one channel of two, and must not stop the other.
 */
export async function pushToUser(userId: string, message: PushMessage): Promise<number> {
  const cfg = getApnsConfig();
  if (!cfg) return 0;

  const devices = db
    .select()
    .from(schema.pushDevices)
    .where(eq(schema.pushDevices.userId, userId))
    .all();
  if (devices.length === 0) return 0;

  const payload = JSON.stringify({
    aps: {
      alert: { title: message.title, body: message.body },
      sound: 'default',
      ...(message.threadId ? { 'thread-id': message.threadId } : {}),
      ...(message.url ? { category: 'opening' } : {}),
    },
    ...(message.watchId ? { watchId: message.watchId } : {}),
    ...(message.url ? { url: message.url } : {}),
  });

  let delivered = 0;
  for (const environment of ['production', 'sandbox'] as const) {
    const group = devices.filter((device) => device.environment === environment);
    if (group.length === 0) continue;

    const session = http2.connect(process.env.APNS_HOST || HOSTS[environment]);
    // Each request reports its own failure; this only keeps a dropped
    // connection from being an uncaught error.
    session.on('error', (err) => log.notify.warn({ err, environment }, 'APNs connection error'));
    try {
      await Promise.all(
        group.map(async (device) => {
          try {
            const { status, reason } = await post(session, cfg, device.token, payload);
            if (status === 200) {
              delivered += 1;
              return;
            }
            // The app was deleted, or the token was never this app's.
            if (status === 410 || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic') {
              db.delete(schema.pushDevices).where(eq(schema.pushDevices.token, device.token)).run();
            }
            log.notify.warn({ userId, environment, status, reason }, 'APNs refused a notification');
          } catch (error) {
            log.notify.error({ err: error, userId, environment }, 'Failed to push');
          }
        }),
      );
    } finally {
      session.close();
    }
  }
  return delivered;
}

// ─── Wording ───────────────────────────────────────────────────────────────────

/** Recreation.gov shouts its names (UPPER PINES); mixed case is left alone. */
export function placeCased(name: string): string {
  if (name !== name.toUpperCase()) return name;
  return name.toLowerCase().replace(/(^|[\s(/-])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase());
}

/** Runs of nights named for one site before the rest are counted. */
const RANGES = 3;

/** "May 12–14, May 20" from the nights themselves (YYYY-MM-DD, or as
 * Recreation.gov sends them, with a midnight on the end). */
export function nightRanges(dates: string[]): string {
  const DAY = 24 * 60 * 60 * 1000;
  const at = (date: string) => Date.parse(`${date}T00:00:00Z`);
  const label = (date: string, withMonth: boolean) =>
    new Date(at(date)).toLocaleDateString('en-US', {
      timeZone: 'UTC',
      day: 'numeric',
      ...(withMonth ? { month: 'short' } : {}),
    });

  const runs: [string, string][] = [];
  for (const date of [...new Set(dates.map((date) => date.slice(0, 10)))].sort()) {
    const run = runs[runs.length - 1];
    if (run && at(date) - at(run[1]) === DAY) run[1] = date;
    else runs.push([date, date]);
  }
  const more = runs.length > RANGES + 1 ? runs.splice(RANGES).length : 0;
  const labels = runs.map(([first, last]) =>
    first === last
      ? label(first, true)
      : `${label(first, true)}–${label(last, first.slice(0, 7) !== last.slice(0, 7))}`,
  );
  return labels.join(', ') + (more ? ` and ${more} more` : '');
}

const LINES = 3;

/** One line a site, soonest first. */
export function openingMessage(
  watchId: number,
  campgroundName: string,
  sites: { campsiteId: string; campsiteName: string; newlyAvailableDates: string[] }[],
): PushMessage {
  const first = (dates: string[]) => [...dates].sort()[0] ?? '';
  const sorted = [...sites].sort((a, b) =>
    first(a.newlyAvailableDates).localeCompare(first(b.newlyAvailableDates)),
  );
  // One spare line is a site, not "1 more site".
  const shown = sorted.length <= LINES + 1 ? sorted : sorted.slice(0, LINES);
  const lines = shown.map((site) => `Site ${site.campsiteName}: ${nightRanges(site.newlyAvailableDates)}`);
  if (sorted.length > shown.length) lines.push(`${sorted.length - shown.length} more sites`);

  return {
    title: placeCased(campgroundName),
    body: lines.join('\n'),
    threadId: `watch-${watchId}`,
    watchId,
    url: `https://www.recreation.gov/camping/campsites/${sorted[0].campsiteId}`,
  };
}
