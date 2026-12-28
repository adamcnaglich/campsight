import { Router, Request, Response } from 'express';
import { AuthenticatedRequest } from '../middleware/auth';
import {
  getApnsConfig,
  pushToUser,
  registerDevice,
  removeDevice,
  type PushEnvironment,
} from '../services/push';
import { log } from '../lib/logger';

const router = Router();

/** An APNs device token: hex, 32 bytes today, and Apple says it may grow. */
const TOKEN = /^[0-9a-f]{64,200}$/;

/**
 * PUT /api/push/device — alert this phone too. `enabled` is false when the
 * server has no Apple key, so the app can say alerts come by email only.
 */
router.put('/device', (req: Request, res: Response) => {
  const { userId, sessionToken } = req as AuthenticatedRequest;
  const token = String(req.body?.token ?? '').toLowerCase();
  const environment = req.body?.environment as PushEnvironment;

  if (!TOKEN.test(token) || !['production', 'sandbox'].includes(environment)) {
    return res.status(400).json({
      error: { message: 'Validation failed', code: 'VALIDATION_ERROR' },
    });
  }
  registerDevice(userId, sessionToken, token, environment);
  log.notify.info({ userId, environment }, 'Phone registered for push');
  res.json({ data: { enabled: getApnsConfig() !== null } });
});

/**
 * DELETE /api/push/device/:token — stop alerting this phone
 */
router.delete('/device/:token', (req: Request, res: Response) => {
  removeDevice((req as AuthenticatedRequest).userId, req.params.token.toLowerCase());
  res.json({ data: { success: true } });
});

/**
 * POST /api/push/test — send yourself one
 */
router.post('/test', async (req: Request, res: Response) => {
  const { userId } = req as AuthenticatedRequest;
  if (!getApnsConfig()) {
    return res.status(503).json({ error: { message: 'Push is not set up on this server' } });
  }
  const delivered = await pushToUser(userId, {
    title: 'CampSight',
    body: 'Openings will arrive like this.',
  });
  if (delivered === 0) {
    return res.status(502).json({ error: { message: 'Apple did not accept the notification' } });
  }
  res.json({ data: { delivered } });
});

export default router;
