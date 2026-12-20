import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { id } from '../lib/ids.js';
import { isoNow, dj, DATE_FMT } from '../lib/time.js';
import { asyncRoute, badRequest, notFound } from '../lib/http.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { availableSlots, monthOverview } from '../lib/slots.js';
import { audit } from '../lib/notify.js';

const router = Router();

const mapService = (s) => ({
  id: s.id, name: s.name, description: s.description, category: s.category,
  duration: s.duration, price: s.price, color: s.color, icon: s.icon, active: !!s.active,
});

const mapProvider = (p) => ({
  id: p.id, name: p.name, title: p.title, bio: p.bio, avatarHue: p.avatar_hue,
  rating: p.rating_count ? +(p.rating_sum / p.rating_count).toFixed(2) : null,
  reviews: p.rating_count, slotInterval: p.slot_interval, bufferMinutes: p.buffer_minutes,
  leadMinutes: p.lead_minutes, horizonDays: p.horizon_days, maxPerDay: p.max_per_day,
  active: !!p.active,
});

/* ------------------------------- services ------------------------------- */

router.get('/services', asyncRoute(async (req, res) => {
  const all = req.query.all === 'true';
  const rows = db
    .prepare(`SELECT * FROM services ${all ? '' : 'WHERE active = 1'} ORDER BY category, name`)
    .all();
  res.json({ services: rows.map(mapService) });
}));

router.get('/services/:id', asyncRoute(async (req, res) => {
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(req.params.id);
  if (!service) throw notFound('Service not found');
  const providers = db
    .prepare(
      `SELECT p.*, u.name, u.avatar_hue FROM providers p
       JOIN users u ON u.id = p.user_id
       JOIN provider_services ps ON ps.provider_id = p.id
       WHERE ps.service_id = ? AND p.active = 1
       ORDER BY (CASE WHEN p.rating_count > 0 THEN p.rating_sum * 1.0 / p.rating_count ELSE 0 END) DESC`
    )
    .all(req.params.id);
  res.json({ service: mapService(service), providers: providers.map(mapProvider) });
}));

const serviceSchema = z.object({
  name: z.string().min(2).max(80),
  description: z.string().max(400).default(''),
  category: z.string().min(2).max(40).default('General'),
  duration: z.number().int().min(5).max(480),
  price: z.number().int().min(0),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#6366f1'),
  icon: z.string().max(30).default('sparkles'),
  active: z.boolean().default(true),
});

router.post('/services', requireAuth, requireRole('ADMIN'), asyncRoute(async (req, res) => {
  const parsed = serviceSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid service', parsed.error.flatten().fieldErrors);
  const row = { id: id(), ...parsed.data, active: parsed.data.active ? 1 : 0, created_at: isoNow() };
  db.prepare(
    `INSERT INTO services (id, name, description, category, duration, price, color, icon, active, created_at)
     VALUES (@id, @name, @description, @category, @duration, @price, @color, @icon, @active, @created_at)`
  ).run(row);
  audit({ actorId: req.user.id, action: 'CREATE', entity: 'service', entityId: row.id });
  res.status(201).json({ service: mapService(row) });
}));

router.patch('/services/:id', requireAuth, requireRole('ADMIN'), asyncRoute(async (req, res) => {
  const existing = db.prepare('SELECT * FROM services WHERE id = ?').get(req.params.id);
  if (!existing) throw notFound('Service not found');
  const parsed = serviceSchema.partial().safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid service', parsed.error.flatten().fieldErrors);
  const next = { ...existing, ...parsed.data };
  if (typeof parsed.data.active === 'boolean') next.active = parsed.data.active ? 1 : 0;
  db.prepare(
    `UPDATE services SET name=@name, description=@description, category=@category,
     duration=@duration, price=@price, color=@color, icon=@icon, active=@active WHERE id=@id`
  ).run(next);
  audit({ actorId: req.user.id, action: 'UPDATE', entity: 'service', entityId: next.id });
  res.json({ service: mapService(next) });
}));

/* ------------------------------- providers ------------------------------ */

router.get('/providers', asyncRoute(async (_req, res) => {
  const rows = db
    .prepare(
      `SELECT p.*, u.name, u.avatar_hue FROM providers p
       JOIN users u ON u.id = p.user_id WHERE p.active = 1 ORDER BY u.name`
    )
    .all();
  const links = db.prepare('SELECT * FROM provider_services').all();
  res.json({
    providers: rows.map((p) => ({
      ...mapProvider(p),
      serviceIds: links.filter((s) => s.provider_id === p.id).map((s) => s.service_id),
    })),
  });
}));

router.get('/providers/:id', asyncRoute(async (req, res) => {
  const p = db
    .prepare(
      `SELECT p.*, u.name, u.avatar_hue FROM providers p
       JOIN users u ON u.id = p.user_id WHERE p.id = ?`
    )
    .get(req.params.id);
  if (!p) throw notFound('Provider not found');

  const services = db
    .prepare(
      `SELECT s.* FROM services s JOIN provider_services ps ON ps.service_id = s.id
       WHERE ps.provider_id = ? AND s.active = 1`
    )
    .all(p.id);
  const availability = db
    .prepare(
      `SELECT id, weekday, start_time AS startTime, end_time AS endTime
       FROM availability WHERE provider_id = ? ORDER BY weekday, start_time`
    )
    .all(p.id);
  const reviews = db
    .prepare(
      `SELECT r.rating, r.comment, r.created_at AS createdAt, u.name AS customer, u.avatar_hue AS avatarHue
       FROM reviews r JOIN users u ON u.id = r.customer_id
       WHERE r.provider_id = ? ORDER BY r.created_at DESC LIMIT 10`
    )
    .all(p.id);

  res.json({ provider: mapProvider(p), services: services.map(mapService), availability, reviews });
}));

/* ----------------------------- availability ----------------------------- */

/** Bookable start times for one provider + service + date. */
router.get('/availability', asyncRoute(async (req, res) => {
  const parsed = z.object({
    providerId: z.string().min(1),
    serviceId: z.string().min(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).safeParse(req.query);
  if (!parsed.success) throw badRequest('providerId, serviceId and date are required');

  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(parsed.data.providerId);
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(parsed.data.serviceId);
  if (!provider || !service) throw notFound('Provider or service not found');

  const offered = db
    .prepare('SELECT 1 AS ok FROM provider_services WHERE provider_id = ? AND service_id = ?')
    .get(provider.id, service.id);
  if (!offered) throw badRequest('This provider does not offer that service');

  const { slots, reason } = availableSlots({ provider, service, date: parsed.data.date });
  res.json({ date: parsed.data.date, duration: service.duration, reason, slots });
}));

/** Per-day counts for a whole month, used to paint the calendar heat strip. */
router.get('/availability/month', asyncRoute(async (req, res) => {
  const parsed = z.object({
    providerId: z.string().min(1),
    serviceId: z.string().min(1),
    month: z.string().regex(/^\d{4}-\d{2}$/),
  }).safeParse(req.query);
  if (!parsed.success) throw badRequest('providerId, serviceId and month (YYYY-MM) are required');

  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(parsed.data.providerId);
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(parsed.data.serviceId);
  if (!provider || !service) throw notFound('Provider or service not found');

  res.json({
    month: parsed.data.month,
    days: monthOverview({ provider, service, month: parsed.data.month }),
  });
}));

/** Earliest bookable slot across every provider offering the service. */
router.get('/availability/soonest', asyncRoute(async (req, res) => {
  const parsed = z.object({ serviceId: z.string().min(1) }).safeParse(req.query);
  if (!parsed.success) throw badRequest('serviceId is required');
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(parsed.data.serviceId);
  if (!service) throw notFound('Service not found');

  const providers = db
    .prepare(
      `SELECT p.*, u.name, u.avatar_hue FROM providers p
       JOIN users u ON u.id = p.user_id
       JOIN provider_services ps ON ps.provider_id = p.id
       WHERE ps.service_id = ? AND p.active = 1`
    )
    .all(service.id);

  let best = null;
  for (const provider of providers) {
    const horizon = Math.min(provider.horizon_days, 21);
    for (let i = 0; i < horizon; i++) {
      const date = dj().add(i, 'day').format(DATE_FMT);
      const { slots } = availableSlots({ provider, service, date });
      if (slots.length) {
        const candidate = { provider: mapProvider(provider), date, slot: slots[0] };
        if (!best || candidate.slot.start < best.slot.start) best = candidate;
        break;
      }
    }
  }
  res.json({ soonest: best });
}));

export { mapService, mapProvider };
export default router;
