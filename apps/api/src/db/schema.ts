import {
  sqliteTable,
  text,
  integer,
  uniqueIndex,
  primaryKey,
} from 'drizzle-orm/sqlite-core';

// ─── Users ─────────────────────────────────────────────────────────────────────

// Accounts. The first admin is bootstrapped from ADMIN_EMAIL / ADMIN_PASSWORD;
// everyone else joins through an invite link. Email is both the login and the
// address alerts are sent to.
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  passwordHash: text('password_hash'),
  isAdmin: integer('is_admin', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  updatedAt: text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// ─── Sessions ──────────────────────────────────────────────────────────────────

// Server-side sessions. Only a SHA-256 of the cookie token is stored.
export const sessions = sqliteTable('sessions', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  expiresAt: text('expires_at').notNull(),
});

// ─── Push Devices ──────────────────────────────────────────────────────────────

// Phones that get push alerts. Signing out, or being signed out by a password
// change, removes the phone; a session merely running out does not, so alerts
// keep arriving until the owner is back.
export const pushDevices = sqliteTable('push_devices', {
  token: text('token').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  sessionHash: text('session_hash').notNull(),
  environment: text('environment', { enum: ['production', 'sandbox'] }).notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// ─── Invites ───────────────────────────────────────────────────────────────────

// One-time links an admin hands out so someone can create their account.
export const invites = sqliteTable('invites', {
  tokenHash: text('token_hash').primaryKey(),
  email: text('email').notNull(),
  invitedBy: text('invited_by').references(() => users.id, {
    onDelete: 'set null',
  }),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  expiresAt: text('expires_at').notNull(),
  usedAt: text('used_at'),
});

// ─── Places ────────────────────────────────────────────────────────────────────

// Campgrounds someone has camped at, or means to. No dates: a mark is enough to
// suggest others by.
export const places = sqliteTable(
  'places',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    campgroundId: text('campground_id').notNull(),
    mark: text('mark', { enum: ['camped', 'bucket'] }).notNull(),
    name: text('name').notNull(),
    recAreaName: text('rec_area_name'),
    imageUrl: text('image_url'),
    latitude: text('latitude'),
    longitude: text('longitude'),
    updatedAt: text('updated_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.campgroundId] }),
  })
);

// ─── Watches ───────────────────────────────────────────────────────────────────

export const watches = sqliteTable('watches', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  campgroundName: text('campground_name').notNull(),
  recAreaName: text('rec_area_name'),
  imageUrl: text('image_url'),
  startDate: text('start_date').notNull(), // YYYY-MM-DD
  endDate: text('end_date').notNull(), // YYYY-MM-DD
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
});

// ─── Watch Sites (join table) ─────────────────────────────────────────────────

export const watchSites = sqliteTable('watch_sites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  watchId: integer('watch_id')
    .notNull()
    .references(() => watches.id, { onDelete: 'cascade' }),
  campsiteId: text('campsite_id').notNull(),
  campsiteName: text('campsite_name').notNull(),
  loop: text('loop'),
  latitude: text('latitude'),
  longitude: text('longitude'),
});

// ─── Availability Snapshots ────────────────────────────────────────────────────

export const availabilitySnapshots = sqliteTable(
  'availability_snapshots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    watchSiteId: integer('watch_site_id')
      .notNull()
      .references(() => watchSites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(), // YYYY-MM-DD
    status: text('status').notNull(),
    capturedAt: text('captured_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
  },
  (table) => ({
    siteDate: uniqueIndex('idx_availability_site_date').on(
      table.watchSiteId,
      table.date
    ),
  })
);

// ─── Notified Dates ────────────────────────────────────────────────────────────

// One row per (watch site, date) we have already emailed about. Availability
// snapshots record what recreation.gov last said; these record what the user has
// already been told, so a site that flickers out and back does not re-alert.
export const notifiedDates = sqliteTable(
  'notified_dates',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    watchSiteId: integer('watch_site_id')
      .notNull()
      .references(() => watchSites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(), // YYYY-MM-DD
    notifiedAt: text('notified_at')
      .notNull()
      .$defaultFn(() => new Date().toISOString()),
    // Consecutive checks that saw this date as explicitly unavailable. The mark
    // is dropped once this crosses the threshold, so a genuine reopening later
    // can alert again.
    missCount: integer('miss_count').notNull().default(0),
  },
  (table) => ({
    siteDate: uniqueIndex('idx_notified_dates_site_date').on(
      table.watchSiteId,
      table.date
    ),
  })
);

// ─── Scheduler Runs ────────────────────────────────────────────────────────────

export const schedulerRuns = sqliteTable('scheduler_runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  finishedAt: text('finished_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  status: text('status').notNull(), // 'success' | 'error'
  errorMessage: text('error_message'),
  groupsChecked: integer('groups_checked'),
});

// ─── Scheduler Events ──────────────────────────────────────────────────────────

export const schedulerEvents = sqliteTable('scheduler_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  occurredAt: text('occurred_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  eventType: text('event_type').notNull(),
  message: text('message').notNull(),
  metadata: text('metadata'),
});

// ─── Notification Log ──────────────────────────────────────────────────────────

export const notificationsLog = sqliteTable('notifications_log', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  watchId: integer('watch_id')
    .notNull()
    .references(() => watches.id, { onDelete: 'cascade' }),
  sentAt: text('sent_at')
    .notNull()
    .$defaultFn(() => new Date().toISOString()),
  channel: text('channel').notNull(), // 'email' | 'push'
  payload: text('payload').notNull(), // JSON string
});
