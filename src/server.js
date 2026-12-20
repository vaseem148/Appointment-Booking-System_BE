import 'dotenv/config';
import express from 'express';
import cors from 'cors';

import { ApiError } from './lib/http.js';
import { optionalAuth } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import catalogRoutes from './routes/catalog.js';
import appointmentRoutes from './routes/appointments.js';
import providerRoutes, { notificationRouter } from './routes/provider.js';
import adminRoutes from './routes/admin.js';

const app = express();
const PORT = Number(process.env.PORT) || 4000;

app.use(cors({ origin: process.env.CLIENT_ORIGIN?.split(',') ?? true }));
app.use(express.json({ limit: '256kb' }));
app.use(optionalAuth);

// Small in-memory throttle. Enough to stop a runaway client hammering the slot engine.
const hits = new Map();
app.use((req, res, next) => {
  const key = req.ip;
  const now = Date.now();
  const entry = hits.get(key) ?? { count: 0, resetAt: now + 60_000 };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + 60_000; }
  entry.count += 1;
  hits.set(key, entry);
  if (entry.count > 600) return res.status(429).json({ error: 'Too many requests, slow down a moment' });
  next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'abs-backend', time: new Date().toISOString() }));

app.use('/api/auth', authRoutes);
app.use('/api', catalogRoutes);
app.use('/api/appointments', appointmentRoutes);
app.use('/api/provider', providerRoutes);
app.use('/api/notifications', notificationRouter);
app.use('/api/admin', adminRoutes);

app.use((req, res) => res.status(404).json({ error: `No route for ${req.method} ${req.path}` }));

// eslint-disable-next-line no-unused-vars -- Express identifies error handlers by arity.
app.use((err, _req, res, _next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: err.message, details: err.details ?? undefined });
  }
  console.error('[unhandled]', err);
  res.status(500).json({ error: 'Something went wrong on our side' });
});

app.listen(PORT, () => {
  console.log(`\n  ABS backend listening on http://localhost:${PORT}`);
  console.log(`  Health check: http://localhost:${PORT}/api/health\n`);
});
