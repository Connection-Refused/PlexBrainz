import { Router } from 'express';
import type { LogBuffer } from '../services/logBuffer.js';

export function createLogsRouter(deps: { logBuffer: LogBuffer }): Router {
  const router = Router();

  router.get('/', (req, res) => {
    const limitRaw = Number(req.query.limit ?? 200);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.floor(limitRaw)), 500) : 200;
    res.json({ logs: deps.logBuffer.getEntries(limit) });
  });

  router.delete('/', (_req, res) => {
    deps.logBuffer.clear();
    res.json({ cleared: true });
  });

  return router;
}
