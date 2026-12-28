import { Router, Request, Response } from 'express';
import axios from 'axios';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { AuthenticatedRequest } from '../middleware/auth';
import { log } from '../lib/logger';

const router = Router();

const RECREATION_GOV_SEARCH = 'https://www.recreation.gov/api/search';

const mine = (userId: string, campgroundId: string) =>
  and(
    eq(schema.places.userId, userId),
    eq(schema.places.campgroundId, campgroundId),
  );

/** What Recreation.gov calls a campground, and the park it's in. */
async function lookUp(campgroundId: string) {
  const params = new URLSearchParams({ size: '1' });
  params.append('fq', 'entity_type:campground');
  params.append('fq', `entity_id:${campgroundId}`);
  const { data } = await axios.get<{ results?: Record<string, unknown>[] }>(
    `${RECREATION_GOV_SEARCH}?${params}`,
    { timeout: 10_000 },
  );
  const found = data.results?.[0];
  if (!found || String(found.entity_id) !== campgroundId) return null;
  const text = (key: string) => (found[key] ? String(found[key]) : null);
  return {
    name: text('name') ?? '',
    recAreaName: text('parent_name'),
    imageUrl: text('preview_image_url'),
    latitude: text('latitude'),
    longitude: text('longitude'),
  };
}

/**
 * GET /api/places — campgrounds you've camped at or want to
 */
router.get('/', (req: Request, res: Response) => {
  const { userId } = req as AuthenticatedRequest;
  const data = db
    .select()
    .from(schema.places)
    .where(eq(schema.places.userId, userId))
    .orderBy(schema.places.name)
    .all()
    .map(({ userId: _userId, updatedAt: _updatedAt, ...place }) => place);
  res.json({ data });
});

/**
 * PUT /api/places/:campgroundId — mark one as camped or on the bucket list
 */
router.put('/:campgroundId', async (req: Request, res: Response) => {
  const { userId } = req as AuthenticatedRequest;
  const { campgroundId } = req.params;
  const mark = req.body?.mark as 'camped' | 'bucket';

  if (
    !/^\d{1,12}$/.test(campgroundId) ||
    !['camped', 'bucket'].includes(mark)
  ) {
    return res.status(400).json({
      error: { message: 'Validation failed', code: 'VALIDATION_ERROR' },
    });
  }

  try {
    const updatedAt = new Date().toISOString();
    const changed = db
      .update(schema.places)
      .set({ mark, updatedAt })
      .where(mine(userId, campgroundId))
      .run();

    if (changed.changes === 0) {
      const details = await lookUp(campgroundId);
      if (!details) {
        return res
          .status(404)
          .json({ error: { message: 'Campground not found' } });
      }
      db.insert(schema.places)
        .values({ userId, campgroundId, mark, updatedAt, ...details })
        .onConflictDoUpdate({
          target: [schema.places.userId, schema.places.campgroundId],
          set: { mark, updatedAt },
        })
        .run();
    }

    const row = db
      .select()
      .from(schema.places)
      .where(mine(userId, campgroundId))
      .get();
    if (!row) {
      return res
        .status(404)
        .json({ error: { message: 'Campground not found' } });
    }
    const { userId: _userId, updatedAt: _updatedAt, ...data } = row;
    res.json({ data });
  } catch (error) {
    log.api.error({ err: error, campgroundId }, 'Failed to mark a campground');
    res
      .status(502)
      .json({ error: { message: 'Failed to save that campground' } });
  }
});

/**
 * DELETE /api/places/:campgroundId — unmark it
 */
router.delete('/:campgroundId', (req: Request, res: Response) => {
  const { userId } = req as AuthenticatedRequest;
  db.delete(schema.places).where(mine(userId, req.params.campgroundId)).run();
  res.json({ data: { success: true } });
});

export default router;
