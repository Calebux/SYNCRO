import { Router, Response } from 'express';
import { z } from 'zod';
import { adminAuth } from '../../middleware/admin';
import { AuthenticatedRequest } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { v3GatewayService } from '../v3-gateway';
import { MIN_PAYOUT_COOLING_OFF_MS } from '../../constants/payout';
import logger from '../../config/logger';

/**
 * Operator-only payout cooling-off override (#1971).
 *
 * The payout-change cooling-off window is a server-side setting callers can
 * never choose. When an operator needs to shorten an in-flight window they do
 * it here; the requested value is floored at `MIN_PAYOUT_COOLING_OFF_MS` and
 * every override lands in the hash-chained audit log as `operator.override`.
 */
const router = Router();

const paramsSchema = z.object({
  changeId: z.string().uuid(),
});

const shortenSchema = z.object({
  coolingOffMs: z.number().int().positive(),
  reason: z.string().min(3).max(500),
});

router.post(
  '/:changeId/cooling-off',
  adminAuth,
  validate(paramsSchema, 'params'),
  validate(shortenSchema),
  async (req: AuthenticatedRequest, res: Response) => {
    // Operators may shorten the window, never below the floor.
    const coolingOffMs = Math.max(req.body.coolingOffMs as number, MIN_PAYOUT_COOLING_OFF_MS);
    try {
      const change = await v3GatewayService.shortenPendingPayoutChangeCoolingOff({
        changeId: req.params.changeId,
        coolingOffMs,
        operatorId: req.user?.id ?? 'admin-api-key',
        reason: req.body.reason,
        ipAddress: req.ip,
        userAgent: req.get('user-agent') ?? undefined,
      });
      return res.json({ success: true, data: change, coolingOffMs });
    } catch (error) {
      logger.error('Payout cooling-off override failed', error);
      return res.status(400).json({
        success: false,
        error: error instanceof Error ? error.message : 'override failed',
      });
    }
  },
);

export default router;
