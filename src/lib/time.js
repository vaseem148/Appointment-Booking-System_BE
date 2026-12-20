import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore.js';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter.js';

dayjs.extend(customParseFormat);
dayjs.extend(isSameOrBefore);
dayjs.extend(isSameOrAfter);

export const MINUTE_FMT = 'YYYY-MM-DDTHH:mm';
export const DATE_FMT = 'YYYY-MM-DD';

/**
 * Everything in this system is stored as local wall-clock text ("2026-09-04T14:30").
 * Comparing those strings lexicographically is the same as comparing the instants,
 * which keeps the SQL overlap queries simple and index-friendly.
 */
export const dj = dayjs;
export const nowStamp = () => dayjs().format(MINUTE_FMT);
export const isoNow = () => new Date().toISOString();

export const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

export const fromMinutes = (mins) => {
  const h = String(Math.floor(mins / 60)).padStart(2, '0');
  const m = String(mins % 60).padStart(2, '0');
  return `${h}:${m}`;
};

export const stampOn = (date, minutes) => `${date}T${fromMinutes(minutes)}`;

export const addMinutes = (stamp, mins) =>
  dayjs(stamp, MINUTE_FMT).add(mins, 'minute').format(MINUTE_FMT);

/** Half-open interval overlap: [aStart, aEnd) vs [bStart, bEnd). */
export const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;
