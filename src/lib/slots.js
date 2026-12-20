import { db } from '../db/index.js';
import { dj, DATE_FMT, MINUTE_FMT, toMinutes, fromMinutes, stampOn, overlaps } from './time.js';

const ACTIVE_STATUSES = ['CONFIRMED', 'COMPLETED', 'NO_SHOW'];

/** Windows a provider works on one calendar date, as [startMin, endMin) pairs. */
export function workingWindows(providerId, date) {
  const weekday = dj(date, DATE_FMT).day();
  const rows = db
    .prepare('SELECT start_time, end_time FROM availability WHERE provider_id = ? AND weekday = ? ORDER BY start_time')
    .all(providerId, weekday);
  return rows
    .map((r) => [toMinutes(r.start_time), toMinutes(r.end_time)])
    .filter(([s, e]) => e > s);
}

/** Busy intervals on a date: existing appointments (incl. buffer) + approved time off. */
export function busyIntervals(providerId, date) {
  const dayStart = `${date}T00:00`;
  const dayEnd = `${date}T23:59`;

  const appts = db
    .prepare(
      `SELECT starts_at, blocked_until FROM appointments
       WHERE provider_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})
         AND starts_at <= ? AND blocked_until >= ?`
    )
    .all(providerId, ...ACTIVE_STATUSES, dayEnd, dayStart);

  const offs = db
    .prepare(
      `SELECT starts_at, ends_at FROM time_off
       WHERE provider_id = ? AND starts_at <= ? AND ends_at >= ?`
    )
    .all(providerId, dayEnd, dayStart);

  // Clip an interval edge that may sit on an earlier/later date into this day's minute range.
  const clamp = (stamp) => {
    if (stamp < dayStart) return 0;
    if (stamp > dayEnd) return 24 * 60;
    return toMinutes(dj(stamp, MINUTE_FMT).format('HH:mm'));
  };

  return [
    ...appts.map((a) => [clamp(a.starts_at), clamp(a.blocked_until)]),
    ...offs.map((o) => [clamp(o.starts_at), clamp(o.ends_at)]),
  ].filter(([s, e]) => e > s);
}

/**
 * Generate bookable start times for a provider/service on one date.
 * A slot survives only if the full service duration plus the provider's buffer
 * fits inside a working window and touches no busy interval.
 */
export function availableSlots({ provider, service, date, now = dj() }) {
  const horizonEnd = now.add(provider.horizon_days, 'day').format(DATE_FMT);
  if (date > horizonEnd) return { slots: [], reason: 'BEYOND_HORIZON' };
  if (date < now.format(DATE_FMT)) return { slots: [], reason: 'PAST' };

  const windows = workingWindows(provider.id, date);
  if (windows.length === 0) return { slots: [], reason: 'NOT_WORKING' };

  const bookedToday = db
    .prepare(
      `SELECT COUNT(*) AS n FROM appointments
       WHERE provider_id = ? AND status = 'CONFIRMED' AND starts_at LIKE ?`
    )
    .get(provider.id, `${date}%`).n;
  if (bookedToday >= provider.max_per_day) return { slots: [], reason: 'DAY_FULL' };

  const busy = busyIntervals(provider.id, date);
  const step = provider.slot_interval;
  const need = service.duration + provider.buffer_minutes;
  const earliest = now.add(provider.lead_minutes, 'minute');
  const isToday = date === now.format(DATE_FMT);
  const earliestMin = isToday ? toMinutes(earliest.format('HH:mm')) : -1;

  const slots = [];
  for (const [winStart, winEnd] of windows) {
    // Align the first candidate to the grid so start times stay tidy (10:00, 10:15...).
    let t = Math.ceil(winStart / step) * step;
    for (; t + need <= winEnd; t += step) {
      if (t < earliestMin) continue;
      const clash = busy.some(([bs, be]) => overlaps(t, t + need, bs, be));
      if (!clash) {
        slots.push({
          start: stampOn(date, t),
          end: stampOn(date, t + service.duration),
          label: fromMinutes(t),
        });
      }
    }
  }

  slots.sort((a, b) => a.start.localeCompare(b.start));
  return { slots, reason: slots.length ? 'OK' : 'FULL' };
}

/** True when the interval is free right now. Call inside the booking transaction. */
export function isSlotFree({ providerId, startsAt, blockedUntil, ignoreAppointmentId = null }) {
  const clash = db
    .prepare(
      `SELECT id FROM appointments
       WHERE provider_id = ? AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})
         AND id IS NOT ?
         AND starts_at < ? AND blocked_until > ?
       LIMIT 1`
    )
    .get(providerId, ...ACTIVE_STATUSES, ignoreAppointmentId, blockedUntil, startsAt);
  if (clash) return { free: false, reason: 'Another appointment already occupies this time' };

  const off = db
    .prepare('SELECT id FROM time_off WHERE provider_id = ? AND starts_at < ? AND ends_at > ? LIMIT 1')
    .get(providerId, blockedUntil, startsAt);
  if (off) return { free: false, reason: 'The provider is unavailable at this time' };

  return { free: true };
}

/** Per-day availability summary used by the calendar heat strip. */
export function monthOverview({ provider, service, month, now = dj() }) {
  const first = dj(`${month}-01`, DATE_FMT);
  const days = first.daysInMonth();
  const out = [];
  for (let d = 1; d <= days; d++) {
    const date = first.date(d).format(DATE_FMT);
    const { slots, reason } = availableSlots({ provider, service, date, now });
    out.push({ date, count: slots.length, reason });
  }
  return out;
}
