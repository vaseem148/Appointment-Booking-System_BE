import { Router } from 'express';
import { z } from 'zod';
import { db, tx } from '../db/index.js';
import { id, bookingCode } from '../lib/ids.js';
import { dj, DATE_FMT, MINUTE_FMT, isoNow, addMinutes } from '../lib/time.js';
import { asyncRoute, badRequest, forbidden, notFound, conflict } from '../lib/http.js';
import { requireAuth, currentProvider } from '../middleware/auth.js';
import { isSlotFree } from '../lib/slots.js';
import { notify, audit } from '../lib/notify.js';

const router = Router();

const DETAIL_SELECT = `
  SELECT a.*, s.name AS service_name, s.color AS service_color, s.icon AS service_icon,
         s.duration AS service_duration, s.category AS service_category,
         pu.name AS provider_name, pu.avatar_hue AS provider_hue, p.title AS provider_title,
         cu.name AS customer_name, cu.email AS customer_email, cu.phone AS customer_phone,
         cu.avatar_hue AS customer_hue,
         r.rating AS review_rating, r.comment AS review_comment
  FROM appointments a
  JOIN services s   ON s.id  = a.service_id
  JOIN providers p  ON p.id  = a.provider_id
  JOIN users pu     ON pu.id = p.user_id
  JOIN users cu     ON cu.id = a.customer_id
  LEFT JOIN reviews r ON r.appointment_id = a.id
`;

const mapAppointment = (a) => ({
  id: a.id,
  code: a.code,
  status: a.status,
  startsAt: a.starts_at,
  endsAt: a.ends_at,
  price: a.price,
  notes: a.notes,
  seriesId: a.series_id,
  cancelReason: a.cancel_reason,
  createdAt: a.created_at,
  service: {
    id: a.service_id, name: a.service_name, color: a.service_color,
    icon: a.service_icon, duration: a.service_duration, category: a.service_category,
  },
  provider: { id: a.provider_id, name: a.provider_name, title: a.provider_title, avatarHue: a.provider_hue },
  customer: {
    id: a.customer_id, name: a.customer_name, email: a.customer_email,
    phone: a.customer_phone, avatarHue: a.customer_hue,
  },
  review: a.review_rating ? { rating: a.review_rating, comment: a.review_comment } : null,
});

/** A user may touch an appointment if they booked it, deliver it, or are an admin. */
function assertCanAccess(req, appt) {
  if (req.user.role === 'ADMIN') return;
  if (appt.customer_id === req.user.id) return;
  const provider = currentProvider(req);
  if (provider && provider.id === appt.provider_id) return;
  throw forbidden('This appointment is not yours');
}

/* -------------------------------- listing ------------------------------- */

router.get('/', requireAuth, asyncRoute(async (req, res) => {
  const { scope = 'mine', status, from, to } = req.query;
  const where = [];
  const args = [];

  if (req.user.role === 'ADMIN' && scope === 'all') {
    // no owner filter
  } else if (scope === 'provider') {
    const provider = currentProvider(req);
    if (!provider) throw forbidden('You are not a provider');
    where.push('a.provider_id = ?');
    args.push(provider.id);
  } else {
    where.push('a.customer_id = ?');
    args.push(req.user.id);
  }

  if (status) {
    const list = String(status).split(',').filter(Boolean);
    where.push(`a.status IN (${list.map(() => '?').join(',')})`);
    args.push(...list);
  }
  if (from) { where.push('a.starts_at >= ?'); args.push(`${from}T00:00`); }
  if (to) { where.push('a.starts_at <= ?'); args.push(`${to}T23:59`); }

  const sql = `${DETAIL_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.starts_at DESC LIMIT 300`;
  res.json({ appointments: db.prepare(sql).all(...args).map(mapAppointment) });
}));

router.get('/:id', requireAuth, asyncRoute(async (req, res) => {
  const appt = db.prepare(`${DETAIL_SELECT} WHERE a.id = ?`).get(req.params.id);
  if (!appt) throw notFound('Appointment not found');
  assertCanAccess(req, appt);
  res.json({ appointment: mapAppointment(appt) });
}));

/* -------------------------------- booking ------------------------------- */

const bookSchema = z.object({
  providerId: z.string().min(1),
  serviceId: z.string().min(1),
  startsAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'startsAt must be YYYY-MM-DDTHH:MM'),
  notes: z.string().max(500).default(''),
  repeatWeekly: z.number().int().min(1).max(12).default(1),
});

/**
 * Books one appointment, or a weekly series. The overlap check and the inserts run
 * inside a single IMMEDIATE transaction, so two people racing for the last slot
 * cannot both win — the loser gets a 409.
 */
router.post('/', requireAuth, asyncRoute(async (req, res) => {
  const parsed = bookSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid booking', parsed.error.flatten().fieldErrors);
  const { providerId, serviceId, startsAt, notes, repeatWeekly } = parsed.data;

  const provider = db.prepare('SELECT * FROM providers WHERE id = ? AND active = 1').get(providerId);
  if (!provider) throw notFound('Provider not found');
  const service = db.prepare('SELECT * FROM services WHERE id = ? AND active = 1').get(serviceId);
  if (!service) throw notFound('Service not found');

  const offered = db
    .prepare('SELECT 1 AS ok FROM provider_services WHERE provider_id = ? AND service_id = ?')
    .get(providerId, serviceId);
  if (!offered) throw badRequest('This provider does not offer that service');

  const start = dj(startsAt, MINUTE_FMT, true);
  if (!start.isValid()) throw badRequest('startsAt is not a valid date and time');
  if (start.isBefore(dj().add(provider.lead_minutes, 'minute'))) {
    throw badRequest(`Bookings need at least ${provider.lead_minutes} minutes of notice`);
  }
  if (start.isAfter(dj().add(provider.horizon_days, 'day'))) {
    throw badRequest(`Bookings open only ${provider.horizon_days} days ahead`);
  }

  const seriesId = repeatWeekly > 1 ? id() : null;
  const occurrences = Array.from({ length: repeatWeekly }, (_, i) =>
    start.add(i * 7, 'day').format(MINUTE_FMT)
  );

  const created = tx(() => {
    const rows = [];
    for (const occStart of occurrences) {
      const occEnd = addMinutes(occStart, service.duration);
      const blockedUntil = addMinutes(occEnd, provider.buffer_minutes);

      const { free, reason } = isSlotFree({ providerId, startsAt: occStart, blockedUntil });
      if (!free) {
        throw conflict(reason, { conflictAt: occStart, ofSeries: occurrences.length > 1 });
      }

      const dayCount = db
        .prepare(`SELECT COUNT(*) AS n FROM appointments WHERE provider_id = ? AND status = 'CONFIRMED' AND starts_at LIKE ?`)
        .get(providerId, `${occStart.slice(0, 10)}%`).n;
      if (dayCount >= provider.max_per_day) {
        throw conflict('That day is fully booked for this provider', { conflictAt: occStart });
      }

      const row = {
        id: id(),
        code: bookingCode(),
        customer_id: req.user.id,
        provider_id: providerId,
        service_id: serviceId,
        starts_at: occStart,
        ends_at: occEnd,
        blocked_until: blockedUntil,
        status: 'CONFIRMED',
        price: service.price,
        notes,
        series_id: seriesId,
        cancelled_by: null,
        cancel_reason: null,
        created_at: isoNow(),
        updated_at: isoNow(),
      };
      db.prepare(
        `INSERT INTO appointments (id, code, customer_id, provider_id, service_id, starts_at, ends_at,
          blocked_until, status, price, notes, series_id, cancelled_by, cancel_reason, created_at, updated_at)
         VALUES (@id, @code, @customer_id, @provider_id, @service_id, @starts_at, @ends_at,
          @blocked_until, @status, @price, @notes, @series_id, @cancelled_by, @cancel_reason, @created_at, @updated_at)`
      ).run(row);
      rows.push(row);
    }
    return rows;
  });

  const providerUser = db.prepare('SELECT user_id FROM providers WHERE id = ?').get(providerId);
  const first = created[0];
  const when = dj(first.starts_at, MINUTE_FMT).format('ddd D MMM, h:mm A');

  notify({
    userId: req.user.id,
    type: 'BOOKING_CONFIRMED',
    title: `${service.name} confirmed`,
    body: `${when}${created.length > 1 ? ` and ${created.length - 1} more weekly sessions` : ''} · ref ${first.code}`,
    link: `/appointments/${first.id}`,
  });
  notify({
    userId: providerUser.user_id,
    type: 'NEW_BOOKING',
    title: `New booking: ${service.name}`,
    body: `${req.user.name} · ${when}`,
    link: `/provider`,
  });
  audit({ actorId: req.user.id, action: 'BOOK', entity: 'appointment', entityId: first.id, meta: { count: created.length } });

  const detailed = created.map((r) => mapAppointment(db.prepare(`${DETAIL_SELECT} WHERE a.id = ?`).get(r.id)));
  res.status(201).json({ appointments: detailed, appointment: detailed[0] });
}));

/* ------------------------------ reschedule ------------------------------ */

router.patch('/:id/reschedule', requireAuth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    startsAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  }).safeParse(req.body);
  if (!parsed.success) throw badRequest('A new startsAt is required');

  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
  if (!appt) throw notFound('Appointment not found');
  assertCanAccess(req, appt);
  if (appt.status !== 'CONFIRMED') throw badRequest(`A ${appt.status.toLowerCase()} appointment cannot be moved`);

  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(appt.provider_id);
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(appt.service_id);
  const newStart = parsed.data.startsAt;
  const newEnd = addMinutes(newStart, service.duration);
  const blockedUntil = addMinutes(newEnd, provider.buffer_minutes);

  if (dj(newStart, MINUTE_FMT).isBefore(dj().add(provider.lead_minutes, 'minute'))) {
    throw badRequest(`Rescheduling needs at least ${provider.lead_minutes} minutes of notice`);
  }

  tx(() => {
    const { free, reason } = isSlotFree({
      providerId: appt.provider_id,
      startsAt: newStart,
      blockedUntil,
      ignoreAppointmentId: appt.id,
    });
    if (!free) throw conflict(reason, { conflictAt: newStart });
    db.prepare(
      `UPDATE appointments SET starts_at = ?, ends_at = ?, blocked_until = ?, updated_at = ? WHERE id = ?`
    ).run(newStart, newEnd, blockedUntil, isoNow(), appt.id);
  });

  const providerUser = db.prepare('SELECT user_id FROM providers WHERE id = ?').get(appt.provider_id);
  const when = dj(newStart, MINUTE_FMT).format('ddd D MMM, h:mm A');
  notify({ userId: appt.customer_id, type: 'RESCHEDULED', title: `${service.name} moved`, body: `Now ${when}`, link: `/appointments/${appt.id}` });
  notify({ userId: providerUser.user_id, type: 'RESCHEDULED', title: `Booking moved: ${service.name}`, body: `Now ${when}`, link: '/provider' });
  audit({ actorId: req.user.id, action: 'RESCHEDULE', entity: 'appointment', entityId: appt.id, meta: { from: appt.starts_at, to: newStart } });

  res.json({ appointment: mapAppointment(db.prepare(`${DETAIL_SELECT} WHERE a.id = ?`).get(appt.id)) });
}));

/* -------------------------------- cancel -------------------------------- */

router.patch('/:id/cancel', requireAuth, asyncRoute(async (req, res) => {
  const reason = z.string().max(300).optional().parse(req.body?.reason) || '';
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
  if (!appt) throw notFound('Appointment not found');
  assertCanAccess(req, appt);
  if (appt.status !== 'CONFIRMED') throw badRequest('Only a confirmed appointment can be cancelled');

  db.prepare(
    `UPDATE appointments SET status = 'CANCELLED', cancelled_by = ?, cancel_reason = ?, updated_at = ? WHERE id = ?`
  ).run(req.user.id, reason, isoNow(), appt.id);

  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(appt.service_id);
  const providerUser = db.prepare('SELECT user_id FROM providers WHERE id = ?').get(appt.provider_id);
  const when = dj(appt.starts_at, MINUTE_FMT).format('ddd D MMM, h:mm A');

  notify({ userId: appt.customer_id, type: 'CANCELLED', title: `${service.name} cancelled`, body: when, link: '/appointments' });
  notify({ userId: providerUser.user_id, type: 'CANCELLED', title: `Cancellation: ${service.name}`, body: when, link: '/provider' });

  // A freed slot is exactly what the waitlist is waiting for.
  const date = appt.starts_at.slice(0, 10);
  const waiting = db
    .prepare(`SELECT * FROM waitlist WHERE provider_id = ? AND date = ? AND status = 'WAITING' ORDER BY created_at LIMIT 5`)
    .all(appt.provider_id, date);
  for (const w of waiting) {
    notify({
      userId: w.customer_id,
      type: 'WAITLIST_OPEN',
      title: 'A slot just opened up',
      body: `${when} became free. Book it before someone else does.`,
      link: `/book?provider=${appt.provider_id}&service=${w.service_id}&date=${date}`,
    });
    db.prepare(`UPDATE waitlist SET status = 'NOTIFIED' WHERE id = ?`).run(w.id);
  }

  audit({ actorId: req.user.id, action: 'CANCEL', entity: 'appointment', entityId: appt.id, meta: { reason, notified: waiting.length } });
  res.json({
    appointment: mapAppointment(db.prepare(`${DETAIL_SELECT} WHERE a.id = ?`).get(appt.id)),
    waitlistNotified: waiting.length,
  });
}));

/* ------------------------- provider status updates ---------------------- */

router.patch('/:id/status', requireAuth, asyncRoute(async (req, res) => {
  const parsed = z.object({ status: z.enum(['COMPLETED', 'NO_SHOW', 'CONFIRMED']) }).safeParse(req.body);
  if (!parsed.success) throw badRequest('status must be COMPLETED, NO_SHOW or CONFIRMED');

  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
  if (!appt) throw notFound('Appointment not found');

  const provider = currentProvider(req);
  const owns = provider && provider.id === appt.provider_id;
  if (!owns && req.user.role !== 'ADMIN') throw forbidden('Only the provider can update this');

  db.prepare('UPDATE appointments SET status = ?, updated_at = ? WHERE id = ?')
    .run(parsed.data.status, isoNow(), appt.id);

  if (parsed.data.status === 'COMPLETED') {
    const service = db.prepare('SELECT name FROM services WHERE id = ?').get(appt.service_id);
    notify({
      userId: appt.customer_id,
      type: 'REVIEW_REQUEST',
      title: `How was your ${service.name}?`,
      body: 'Leave a rating — it takes ten seconds.',
      link: `/appointments/${appt.id}`,
    });
  }
  audit({ actorId: req.user.id, action: 'STATUS', entity: 'appointment', entityId: appt.id, meta: { status: parsed.data.status } });
  res.json({ appointment: mapAppointment(db.prepare(`${DETAIL_SELECT} WHERE a.id = ?`).get(appt.id)) });
}));

/* -------------------------------- reviews ------------------------------- */

router.post('/:id/review', requireAuth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    rating: z.number().int().min(1).max(5),
    comment: z.string().max(500).default(''),
  }).safeParse(req.body);
  if (!parsed.success) throw badRequest('A rating between 1 and 5 is required');

  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
  if (!appt) throw notFound('Appointment not found');
  if (appt.customer_id !== req.user.id) throw forbidden('Only the customer can review this appointment');
  if (appt.status !== 'COMPLETED') throw badRequest('You can review an appointment once it is completed');

  const already = db.prepare('SELECT id FROM reviews WHERE appointment_id = ?').get(appt.id);
  if (already) throw badRequest('You have already reviewed this appointment');

  tx(() => {
    db.prepare(
      `INSERT INTO reviews (id, appointment_id, customer_id, provider_id, rating, comment, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id(), appt.id, req.user.id, appt.provider_id, parsed.data.rating, parsed.data.comment, isoNow());
    db.prepare(
      'UPDATE providers SET rating_sum = rating_sum + ?, rating_count = rating_count + 1 WHERE id = ?'
    ).run(parsed.data.rating, appt.provider_id);
  });

  const providerUser = db.prepare('SELECT user_id FROM providers WHERE id = ?').get(appt.provider_id);
  notify({
    userId: providerUser.user_id,
    type: 'NEW_REVIEW',
    title: `${parsed.data.rating}-star review from ${req.user.name}`,
    body: parsed.data.comment.slice(0, 120),
    link: '/provider',
  });

  res.status(201).json({ appointment: mapAppointment(db.prepare(`${DETAIL_SELECT} WHERE a.id = ?`).get(appt.id)) });
}));

/* -------------------------------- waitlist ------------------------------ */

router.post('/waitlist', requireAuth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    providerId: z.string().min(1),
    serviceId: z.string().min(1),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).safeParse(req.body);
  if (!parsed.success) throw badRequest('providerId, serviceId and date are required');

  const existing = db
    .prepare(`SELECT id FROM waitlist WHERE customer_id = ? AND provider_id = ? AND date = ? AND status != 'CLOSED'`)
    .get(req.user.id, parsed.data.providerId, parsed.data.date);
  if (existing) throw badRequest('You are already on the waitlist for that day');

  const row = {
    id: id(),
    customer_id: req.user.id,
    provider_id: parsed.data.providerId,
    service_id: parsed.data.serviceId,
    date: parsed.data.date,
    status: 'WAITING',
    created_at: isoNow(),
  };
  db.prepare(
    `INSERT INTO waitlist (id, customer_id, provider_id, service_id, date, status, created_at)
     VALUES (@id, @customer_id, @provider_id, @service_id, @date, @status, @created_at)`
  ).run(row);

  const position = db
    .prepare(`SELECT COUNT(*) AS n FROM waitlist WHERE provider_id = ? AND date = ? AND status = 'WAITING' AND created_at <= ?`)
    .get(row.provider_id, row.date, row.created_at).n;

  res.status(201).json({ waitlist: { id: row.id, date: row.date, position } });
}));

router.get('/waitlist/mine', requireAuth, asyncRoute(async (req, res) => {
  const rows = db
    .prepare(
      `SELECT w.id, w.date, w.status, s.name AS serviceName, s.color AS serviceColor, u.name AS providerName
       FROM waitlist w
       JOIN services s ON s.id = w.service_id
       JOIN providers p ON p.id = w.provider_id
       JOIN users u ON u.id = p.user_id
       WHERE w.customer_id = ? AND w.status != 'CLOSED' AND w.date >= ?
       ORDER BY w.date`
    )
    .all(req.user.id, dj().format(DATE_FMT));
  res.json({ waitlist: rows });
}));

router.delete('/waitlist/:id', requireAuth, asyncRoute(async (req, res) => {
  const row = db.prepare('SELECT * FROM waitlist WHERE id = ?').get(req.params.id);
  if (!row) throw notFound('Waitlist entry not found');
  if (row.customer_id !== req.user.id) throw forbidden('Not yours');
  db.prepare('DELETE FROM waitlist WHERE id = ?').run(row.id);
  res.json({ ok: true });
}));

export default router;
