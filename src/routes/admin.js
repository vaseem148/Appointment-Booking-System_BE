import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { id } from '../lib/ids.js';
import { dj, DATE_FMT } from '../lib/time.js';
import { asyncRoute, badRequest, notFound } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { audit } from '../lib/notify.js';

const router = Router();
router.use(requireAuth, requireRole('ADMIN'));

/** Headline numbers plus the series the dashboard charts. */
router.get('/stats', asyncRoute(async (req, res) => {
  const days = z.coerce.number().int().min(7).max(180).catch(30).parse(req.query.days);
  const since = dj().subtract(days - 1, 'day').format(DATE_FMT);
  const until = dj().format(DATE_FMT);

  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'CONFIRMED' THEN 1 ELSE 0 END) AS confirmed,
         SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled,
         SUM(CASE WHEN status = 'NO_SHOW'   THEN 1 ELSE 0 END) AS noShow,
         SUM(CASE WHEN status IN ('COMPLETED','CONFIRMED') THEN price ELSE 0 END) AS revenue
       FROM appointments WHERE starts_at >= ? AND starts_at <= ?`
    )
    .get(`${since}T00:00`, `${until}T23:59`);

  const daily = db
    .prepare(
      `SELECT substr(starts_at, 1, 10) AS date,
              COUNT(*) AS bookings,
              SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled,
              SUM(CASE WHEN status IN ('COMPLETED','CONFIRMED') THEN price ELSE 0 END) AS revenue
       FROM appointments WHERE starts_at >= ? AND starts_at <= ?
       GROUP BY date ORDER BY date`
    )
    .all(`${since}T00:00`, `${until}T23:59`);

  // Fill missing days so the chart has no gaps.
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const series = Array.from({ length: days }, (_, i) => {
    const date = dj().subtract(days - 1 - i, 'day').format(DATE_FMT);
    const row = byDate.get(date);
    return {
      date,
      label: dj(date, DATE_FMT).format('D MMM'),
      bookings: row?.bookings ?? 0,
      cancelled: row?.cancelled ?? 0,
      revenue: row?.revenue ?? 0,
    };
  });

  const topServices = db
    .prepare(
      `SELECT s.name, s.color, COUNT(a.id) AS bookings,
              SUM(CASE WHEN a.status IN ('COMPLETED','CONFIRMED') THEN a.price ELSE 0 END) AS revenue
       FROM appointments a JOIN services s ON s.id = a.service_id
       WHERE a.starts_at >= ? GROUP BY s.id ORDER BY bookings DESC LIMIT 6`
    )
    .all(`${since}T00:00`);

  const providers = db
    .prepare(
      `SELECT u.name, u.avatar_hue AS avatarHue, p.title,
              COUNT(a.id) AS bookings,
              SUM(CASE WHEN a.status IN ('COMPLETED','CONFIRMED') THEN a.price ELSE 0 END) AS revenue,
              CASE WHEN p.rating_count > 0 THEN ROUND(p.rating_sum * 1.0 / p.rating_count, 2) END AS rating
       FROM providers p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN appointments a ON a.provider_id = p.id AND a.starts_at >= ?
       GROUP BY p.id ORDER BY bookings DESC`
    )
    .all(`${since}T00:00`);

  // Busiest hours, so an admin can see where demand actually sits.
  const peak = db
    .prepare(
      `SELECT CAST(substr(starts_at, 12, 2) AS INTEGER) AS hour, COUNT(*) AS bookings
       FROM appointments WHERE starts_at >= ? AND status != 'CANCELLED'
       GROUP BY hour ORDER BY hour`
    )
    .all(`${since}T00:00`);

  const counts = {
    users: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'CUSTOMER'").get().n,
    providers: db.prepare('SELECT COUNT(*) AS n FROM providers WHERE active = 1').get().n,
    services: db.prepare('SELECT COUNT(*) AS n FROM services WHERE active = 1').get().n,
    waitlist: db.prepare("SELECT COUNT(*) AS n FROM waitlist WHERE status = 'WAITING'").get().n,
  };

  const upcoming = db
    .prepare(
      `SELECT COUNT(*) AS n FROM appointments WHERE status = 'CONFIRMED' AND starts_at >= ?`
    )
    .get(dj().format('YYYY-MM-DDTHH:mm')).n;

  const totalDecided = (totals.completed ?? 0) + (totals.cancelled ?? 0) + (totals.noShow ?? 0);
  res.json({
    range: { days, since, until },
    totals: {
      ...totals,
      revenue: totals.revenue ?? 0,
      upcoming,
      cancellationRate: totalDecided ? Math.round(((totals.cancelled ?? 0) / totalDecided) * 100) : 0,
    },
    counts,
    series,
    topServices,
    providers,
    peak,
  });
}));

router.get('/users', asyncRoute(async (req, res) => {
  const q = String(req.query.q || '').trim();
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.phone, u.role, u.avatar_hue AS avatarHue, u.created_at AS createdAt,
              (SELECT COUNT(*) FROM appointments a WHERE a.customer_id = u.id) AS bookings
       FROM users u
       WHERE (? = '' OR u.name LIKE ? OR u.email LIKE ?)
       ORDER BY u.created_at DESC LIMIT 200`
    )
    .all(q, `%${q}%`, `%${q}%`);
  res.json({ users: rows });
}));

router.patch('/users/:id/role', asyncRoute(async (req, res) => {
  const parsed = z.object({ role: z.enum(['CUSTOMER', 'PROVIDER', 'ADMIN']) }).safeParse(req.body);
  if (!parsed.success) throw badRequest('role must be CUSTOMER, PROVIDER or ADMIN');

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!user) throw notFound('User not found');
  if (user.id === req.user.id) throw badRequest('You cannot change your own role');

  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(parsed.data.role, user.id);

  // Promoting to PROVIDER creates the provider record if it is missing.
  if (parsed.data.role === 'PROVIDER') {
    const existing = db.prepare('SELECT id FROM providers WHERE user_id = ?').get(user.id);
    if (!existing) {
      db.prepare('INSERT INTO providers (id, user_id, title, bio) VALUES (?, ?, ?, ?)')
        .run(id(), user.id, 'Specialist', '');
    }
  }

  audit({ actorId: req.user.id, action: 'ROLE', entity: 'user', entityId: user.id, meta: { role: parsed.data.role } });
  res.json({ ok: true });
}));

router.get('/audit', asyncRoute(async (_req, res) => {
  const rows = db
    .prepare(
      `SELECT l.id, l.action, l.entity, l.entity_id AS entityId, l.meta, l.created_at AS createdAt,
              u.name AS actor
       FROM audit_log l LEFT JOIN users u ON u.id = l.actor_id
       ORDER BY l.created_at DESC LIMIT 100`
    )
    .all();
  res.json({ log: rows.map((r) => ({ ...r, meta: r.meta ? JSON.parse(r.meta) : null })) });
}));

export default router;
