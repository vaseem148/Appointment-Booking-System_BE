import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { id } from '../lib/ids.js';
import { isoNow, dj, DATE_FMT, MINUTE_FMT, toMinutes } from '../lib/time.js';
import { asyncRoute, badRequest, forbidden, notFound } from '../lib/http.js';
import { requireAuth, currentProvider } from '../middleware/auth.js';
import { audit } from '../lib/notify.js';

const router = Router();

/** Resolves the provider record the request may administer. */
function ownProvider(req) {
  const provider = currentProvider(req);
  if (!provider) throw forbidden('You are not registered as a provider');
  return provider;
}

router.get('/me', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const availability = db
    .prepare(
      `SELECT id, weekday, start_time AS startTime, end_time AS endTime
       FROM availability WHERE provider_id = ? ORDER BY weekday, start_time`
    )
    .all(provider.id);
  const timeOff = db
    .prepare(
      `SELECT id, starts_at AS startsAt, ends_at AS endsAt, reason
       FROM time_off WHERE provider_id = ? AND ends_at >= ? ORDER BY starts_at`
    )
    .all(provider.id, dj().format(MINUTE_FMT));
  const serviceIds = db
    .prepare('SELECT service_id FROM provider_services WHERE provider_id = ?')
    .all(provider.id)
    .map((r) => r.service_id);

  res.json({
    provider: {
      id: provider.id,
      title: provider.title,
      bio: provider.bio,
      slotInterval: provider.slot_interval,
      bufferMinutes: provider.buffer_minutes,
      leadMinutes: provider.lead_minutes,
      horizonDays: provider.horizon_days,
      maxPerDay: provider.max_per_day,
      active: !!provider.active,
      rating: provider.rating_count ? +(provider.rating_sum / provider.rating_count).toFixed(2) : null,
      reviews: provider.rating_count,
    },
    availability,
    timeOff,
    serviceIds,
  });
}));

router.patch('/me', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const parsed = z.object({
    title: z.string().min(2).max(60).optional(),
    bio: z.string().max(600).optional(),
    slotInterval: z.number().int().min(5).max(120).optional(),
    bufferMinutes: z.number().int().min(0).max(120).optional(),
    leadMinutes: z.number().int().min(0).max(10080).optional(),
    horizonDays: z.number().int().min(1).max(365).optional(),
    maxPerDay: z.number().int().min(1).max(50).optional(),
    active: z.boolean().optional(),
  }).safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid settings', parsed.error.flatten().fieldErrors);
  const d = parsed.data;

  db.prepare(
    `UPDATE providers SET
       title = COALESCE(?, title), bio = COALESCE(?, bio),
       slot_interval = COALESCE(?, slot_interval), buffer_minutes = COALESCE(?, buffer_minutes),
       lead_minutes = COALESCE(?, lead_minutes), horizon_days = COALESCE(?, horizon_days),
       max_per_day = COALESCE(?, max_per_day), active = COALESCE(?, active)
     WHERE id = ?`
  ).run(
    d.title ?? null, d.bio ?? null, d.slotInterval ?? null, d.bufferMinutes ?? null,
    d.leadMinutes ?? null, d.horizonDays ?? null, d.maxPerDay ?? null,
    typeof d.active === 'boolean' ? (d.active ? 1 : 0) : null,
    provider.id
  );
  audit({ actorId: req.user.id, action: 'UPDATE', entity: 'provider', entityId: provider.id, meta: d });
  res.json({ ok: true });
}));

/* ----------------------------- weekly hours ----------------------------- */

const hoursSchema = z.object({
  blocks: z.array(
    z.object({
      weekday: z.number().int().min(0).max(6),
      startTime: z.string().regex(/^\d{2}:\d{2}$/),
      endTime: z.string().regex(/^\d{2}:\d{2}$/),
    })
  ).max(60),
});

/** Replaces the whole weekly schedule in one shot — simpler than diffing rows. */
router.put('/me/availability', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const parsed = hoursSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid schedule', parsed.error.flatten().fieldErrors);

  const blocks = parsed.data.blocks;
  for (const b of blocks) {
    if (toMinutes(b.endTime) <= toMinutes(b.startTime)) {
      throw badRequest(`End time must be after start time (${b.startTime}–${b.endTime})`);
    }
  }
  // Reject overlapping blocks on the same weekday, which would double-offer slots.
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      const a = blocks[i], b = blocks[j];
      if (a.weekday !== b.weekday) continue;
      if (toMinutes(a.startTime) < toMinutes(b.endTime) && toMinutes(b.startTime) < toMinutes(a.endTime)) {
        throw badRequest('Two blocks on the same day overlap');
      }
    }
  }

  const replace = db.transaction(() => {
    db.prepare('DELETE FROM availability WHERE provider_id = ?').run(provider.id);
    const insert = db.prepare(
      'INSERT INTO availability (id, provider_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)'
    );
    for (const b of blocks) insert.run(id(), provider.id, b.weekday, b.startTime, b.endTime);
  });
  replace();

  audit({ actorId: req.user.id, action: 'SET_HOURS', entity: 'provider', entityId: provider.id, meta: { blocks: blocks.length } });
  res.json({
    availability: db
      .prepare('SELECT id, weekday, start_time AS startTime, end_time AS endTime FROM availability WHERE provider_id = ? ORDER BY weekday, start_time')
      .all(provider.id),
  });
}));

/* ------------------------------- time off ------------------------------- */

router.post('/me/time-off', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const parsed = z.object({
    startsAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    endsAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    reason: z.string().max(200).default(''),
  }).safeParse(req.body);
  if (!parsed.success) throw badRequest('startsAt and endsAt are required');
  if (parsed.data.endsAt <= parsed.data.startsAt) throw badRequest('End must be after start');

  // Warn about — but do not silently destroy — appointments already inside the block.
  const affected = db
    .prepare(
      `SELECT id, code, starts_at FROM appointments
       WHERE provider_id = ? AND status = 'CONFIRMED' AND starts_at < ? AND blocked_until > ?`
    )
    .all(provider.id, parsed.data.endsAt, parsed.data.startsAt);

  const row = { id: id(), provider_id: provider.id, ...parsed.data, created_at: isoNow() };
  db.prepare(
    `INSERT INTO time_off (id, provider_id, starts_at, ends_at, reason, created_at)
     VALUES (@id, @provider_id, @startsAt, @endsAt, @reason, @created_at)`
  ).run(row);

  audit({ actorId: req.user.id, action: 'TIME_OFF', entity: 'provider', entityId: provider.id, meta: { affected: affected.length } });
  res.status(201).json({
    timeOff: { id: row.id, startsAt: row.startsAt, endsAt: row.endsAt, reason: row.reason },
    conflicts: affected.map((a) => ({ id: a.id, code: a.code, startsAt: a.starts_at })),
  });
}));

router.delete('/me/time-off/:id', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const row = db.prepare('SELECT * FROM time_off WHERE id = ?').get(req.params.id);
  if (!row) throw notFound('Time off not found');
  if (row.provider_id !== provider.id) throw forbidden('Not yours');
  db.prepare('DELETE FROM time_off WHERE id = ?').run(row.id);
  res.json({ ok: true });
}));

/* ----------------------------- offered services ------------------------- */

router.put('/me/services', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const parsed = z.object({ serviceIds: z.array(z.string()).max(50) }).safeParse(req.body);
  if (!parsed.success) throw badRequest('serviceIds array is required');

  const valid = parsed.data.serviceIds.filter(
    (sid) => db.prepare('SELECT 1 AS ok FROM services WHERE id = ?').get(sid)
  );

  const replace = db.transaction(() => {
    db.prepare('DELETE FROM provider_services WHERE provider_id = ?').run(provider.id);
    const insert = db.prepare('INSERT INTO provider_services (provider_id, service_id) VALUES (?, ?)');
    for (const sid of valid) insert.run(provider.id, sid);
  });
  replace();

  res.json({ serviceIds: valid });
}));

/* -------------------------------- agenda -------------------------------- */

/** Day agenda with the gaps between appointments already worked out. */
router.get('/me/agenda', requireAuth, asyncRoute(async (req, res) => {
  const provider = ownProvider(req);
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).catch(dj().format(DATE_FMT)).parse(req.query.date);

  const appointments = db
    .prepare(
      `SELECT a.id, a.code, a.starts_at AS startsAt, a.ends_at AS endsAt, a.status, a.notes, a.price,
              s.name AS serviceName, s.color AS serviceColor, s.duration,
              u.name AS customerName, u.phone AS customerPhone, u.avatar_hue AS customerHue
       FROM appointments a
       JOIN services s ON s.id = a.service_id
       JOIN users u ON u.id = a.customer_id
       WHERE a.provider_id = ? AND a.starts_at LIKE ? AND a.status != 'CANCELLED'
       ORDER BY a.starts_at`
    )
    .all(provider.id, `${date}%`);

  const windows = db
    .prepare('SELECT start_time AS startTime, end_time AS endTime FROM availability WHERE provider_id = ? AND weekday = ? ORDER BY start_time')
    .all(provider.id, dj(date, DATE_FMT).day());

  const booked = appointments.reduce((n, a) => n + a.duration, 0);
  const capacity = windows.reduce((n, w) => n + (toMinutes(w.endTime) - toMinutes(w.startTime)), 0);
  const revenue = appointments
    .filter((a) => a.status !== 'NO_SHOW')
    .reduce((n, a) => n + a.price, 0);

  res.json({
    date,
    windows,
    appointments,
    stats: {
      booked: appointments.length,
      minutesBooked: booked,
      minutesCapacity: capacity,
      utilisation: capacity ? Math.round((booked / capacity) * 100) : 0,
      revenue,
    },
  });
}));

/* ------------------------------ notifications --------------------------- */

export const notificationRouter = Router();

notificationRouter.get('/', requireAuth, asyncRoute(async (req, res) => {
  const rows = db
    .prepare(
      `SELECT id, type, title, body, link, read_at AS readAt, created_at AS createdAt
       FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`
    )
    .all(req.user.id);
  res.json({ notifications: rows, unread: rows.filter((r) => !r.readAt).length });
}));

notificationRouter.patch('/read', requireAuth, asyncRoute(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  if (ids?.length) {
    const stmt = db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?');
    for (const nid of ids) stmt.run(isoNow(), nid, req.user.id);
  } else {
    db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL')
      .run(isoNow(), req.user.id);
  }
  res.json({ ok: true });
}));

export default router;
