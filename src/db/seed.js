import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { db } from './index.js';
import { id, bookingCode } from '../lib/ids.js';
import { dj, DATE_FMT, MINUTE_FMT, isoNow, addMinutes, toMinutes, stampOn } from '../lib/time.js';
import { isSlotFree } from '../lib/slots.js';

const PASSWORD = 'password123';

const SERVICES = [
  { name: 'Dental Cleaning',      category: 'Dental',     duration: 45, price: 120000, color: '#38bdf8', icon: 'sparkles',  description: 'Scaling, polish and a fluoride finish.' },
  { name: 'Root Canal',           category: 'Dental',     duration: 90, price: 650000, color: '#0ea5e9', icon: 'activity',  description: 'Single-sitting endodontic treatment.' },
  { name: 'General Consultation', category: 'Medical',    duration: 20, price: 50000,  color: '#34d399', icon: 'stethoscope', description: 'Fifteen focused minutes with a physician.' },
  { name: 'Physiotherapy',        category: 'Wellness',   duration: 60, price: 90000,  color: '#a78bfa', icon: 'heart',     description: 'Targeted mobility and strength work.' },
  { name: 'Skin Consultation',    category: 'Dermatology',duration: 30, price: 150000, color: '#f472b6', icon: 'sun',       description: 'Diagnosis and a treatment plan for skin concerns.' },
  { name: 'Nutrition Planning',   category: 'Wellness',   duration: 45, price: 80000,  color: '#fbbf24', icon: 'apple',     description: 'A diet plan built around how you actually eat.' },
  { name: 'Eye Test',             category: 'Medical',    duration: 30, price: 60000,  color: '#60a5fa', icon: 'eye',       description: 'Full refraction and pressure check.' },
  { name: 'Therapy Session',      category: 'Mental Health', duration: 50, price: 200000, color: '#c084fc', icon: 'brain',  description: 'A confidential fifty-minute hour.' },
];

const STAFF = [
  { name: 'Dr. Anitha Raman',  email: 'anitha@abs.dev',  title: 'Senior Dentist',        hue: 195, services: ['Dental Cleaning', 'Root Canal'] },
  { name: 'Dr. Karthik Menon', email: 'karthik@abs.dev', title: 'General Physician',     hue: 150, services: ['General Consultation', 'Eye Test'] },
  { name: 'Priya Nair',        email: 'priya@abs.dev',   title: 'Physiotherapist',       hue: 265, services: ['Physiotherapy', 'Nutrition Planning'] },
  { name: 'Dr. Sana Fernandez',email: 'sana@abs.dev',    title: 'Dermatologist',         hue: 330, services: ['Skin Consultation', 'Dental Cleaning'] },
  { name: 'Rahul Verma',       email: 'rahul@abs.dev',   title: 'Clinical Psychologist', hue: 285, services: ['Therapy Session', 'General Consultation'] },
];

const CUSTOMERS = [
  'Meera Krishnan', 'Arjun Pillai', 'Fatima Sheikh', 'Vikram Rao', 'Divya Suresh',
  'Joseph Mathew', 'Nandini Iyer', 'Sameer Khan', 'Lakshmi Devi', 'Tanvi Bhatt',
  'Aditya Ghosh', 'Reema Joshi',
];

const REVIEW_TEXT = [
  'Ran exactly on time and explained everything clearly.',
  'Genuinely helpful — I left with a plan I could actually follow.',
  'Very thorough. Booking took under a minute.',
  'Warm and unhurried, never felt like a conveyor belt.',
  'Good session. Would have liked a slightly later slot.',
  'Best appointment experience I have had in years.',
];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

async function seed() {
  console.log('Clearing existing data...');
  const tables = ['reviews', 'waitlist', 'appointments', 'time_off', 'availability',
                  'provider_services', 'services', 'providers', 'notifications', 'audit_log', 'users'];
  db.pragma('foreign_keys = OFF');
  for (const t of tables) db.prepare(`DELETE FROM ${t}`).run();
  db.pragma('foreign_keys = ON');

  const hash = await bcrypt.hash(PASSWORD, 10);
  const insertUser = db.prepare(
    `INSERT INTO users (id, name, email, phone, password_hash, role, avatar_hue, timezone, created_at)
     VALUES (@id, @name, @email, @phone, @password_hash, @role, @avatar_hue, @timezone, @created_at)`
  );

  /* -------------------------------- users -------------------------------- */

  const admin = {
    id: id(), name: 'Admin', email: 'admin@abs.dev', phone: '+91 90000 00001',
    password_hash: hash, role: 'ADMIN', avatar_hue: 220, timezone: 'Asia/Kolkata', created_at: isoNow(),
  };
  insertUser.run(admin);

  const demoCustomer = {
    id: id(), name: 'Mohamed Vaseem', email: 'demo@abs.dev', phone: '+91 90000 00002',
    password_hash: hash, role: 'CUSTOMER', avatar_hue: 25, timezone: 'Asia/Kolkata', created_at: isoNow(),
  };
  insertUser.run(demoCustomer);

  const customers = [demoCustomer];
  for (const name of CUSTOMERS) {
    const row = {
      id: id(), name,
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@mail.dev`,
      phone: `+91 9${randInt(1000000, 9999999)}${randInt(10, 99)}`,
      password_hash: hash, role: 'CUSTOMER', avatar_hue: randInt(0, 359),
      timezone: 'Asia/Kolkata', created_at: dj().subtract(randInt(10, 300), 'day').toISOString(),
    };
    insertUser.run(row);
    customers.push(row);
  }

  /* ------------------------------- services ------------------------------ */

  const insertService = db.prepare(
    `INSERT INTO services (id, name, description, category, duration, price, color, icon, active, created_at)
     VALUES (@id, @name, @description, @category, @duration, @price, @color, @icon, 1, @created_at)`
  );
  const services = SERVICES.map((s) => {
    const row = { id: id(), created_at: isoNow(), ...s };
    insertService.run(row);
    return row;
  });
  const serviceByName = new Map(services.map((s) => [s.name, s]));

  /* ------------------------------- providers ----------------------------- */

  const insertProvider = db.prepare(
    `INSERT INTO providers (id, user_id, title, bio, slot_interval, buffer_minutes, lead_minutes, horizon_days, max_per_day, active)
     VALUES (@id, @user_id, @title, @bio, @slot_interval, @buffer_minutes, @lead_minutes, @horizon_days, @max_per_day, 1)`
  );
  const insertAvail = db.prepare(
    'INSERT INTO availability (id, provider_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?, ?)'
  );
  const linkService = db.prepare('INSERT INTO provider_services (provider_id, service_id) VALUES (?, ?)');

  const providers = [];
  for (const staff of STAFF) {
    const user = {
      id: id(), name: staff.name, email: staff.email, phone: `+91 8${randInt(1000000, 9999999)}${randInt(10, 99)}`,
      password_hash: hash, role: 'PROVIDER', avatar_hue: staff.hue,
      timezone: 'Asia/Kolkata', created_at: isoNow(),
    };
    insertUser.run(user);

    const provider = {
      id: id(), user_id: user.id, title: staff.title,
      bio: `${staff.title} with a decade of practice. Known for running on time and explaining the why, not just the what.`,
      slot_interval: pick([15, 15, 30]),
      buffer_minutes: pick([5, 10]),
      lead_minutes: pick([60, 120]),
      horizon_days: 45,
      max_per_day: randInt(8, 14),
    };
    insertProvider.run(provider);

    // Mon–Fri full day with a lunch gap; Saturday morning only.
    for (const weekday of [1, 2, 3, 4, 5]) {
      insertAvail.run(id(), provider.id, weekday, '09:00', '13:00');
      insertAvail.run(id(), provider.id, weekday, '14:00', '18:00');
    }
    insertAvail.run(id(), provider.id, 6, '09:30', '13:30');

    for (const name of staff.services) linkService.run(provider.id, serviceByName.get(name).id);

    providers.push({ ...provider, user, serviceIds: staff.services.map((n) => serviceByName.get(n).id) });
  }

  /* ------------------------------- time off ------------------------------ */

  const insertTimeOff = db.prepare(
    `INSERT INTO time_off (id, provider_id, starts_at, ends_at, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  const offDate = dj().add(9, 'day').format(DATE_FMT);
  insertTimeOff.run(id(), providers[0].id, `${offDate}T00:00`, `${offDate}T23:59`, 'Conference', isoNow());
  const halfDay = dj().add(4, 'day').format(DATE_FMT);
  insertTimeOff.run(id(), providers[2].id, `${halfDay}T14:00`, `${halfDay}T18:00`, 'Training', isoNow());

  /* ----------------------------- appointments ---------------------------- */

  const insertAppt = db.prepare(
    `INSERT INTO appointments (id, code, customer_id, provider_id, service_id, starts_at, ends_at,
       blocked_until, status, price, notes, series_id, cancelled_by, cancel_reason, created_at, updated_at)
     VALUES (@id, @code, @customer_id, @provider_id, @service_id, @starts_at, @ends_at,
       @blocked_until, @status, @price, @notes, NULL, NULL, @cancel_reason, @created_at, @updated_at)`
  );

  let made = 0;
  // 60 days back through 20 days ahead gives the analytics something real to chart.
  for (let dayOffset = -60; dayOffset <= 20; dayOffset++) {
    const date = dj().add(dayOffset, 'day').format(DATE_FMT);
    const weekday = dj(date, DATE_FMT).day();
    if (weekday === 0) continue;

    const perDay = dayOffset < 0 ? randInt(3, 9) : randInt(1, 5);
    for (let i = 0; i < perDay; i++) {
      const provider = pick(providers);
      const service = services.find((s) => provider.serviceIds.includes(s.id));
      if (!service) continue;

      const windows = weekday === 6 ? [[570, 810]] : [[540, 780], [840, 1080]];
      const [ws, we] = pick(windows);
      const slotStart = Math.floor(randInt(ws, we - service.duration) / provider.slot_interval) * provider.slot_interval;
      if (slotStart + service.duration > we) continue;

      const startsAt = stampOn(date, slotStart);
      const endsAt = addMinutes(startsAt, service.duration);
      const blockedUntil = addMinutes(endsAt, provider.buffer_minutes);

      if (!isSlotFree({ providerId: provider.id, startsAt, blockedUntil }).free) continue;

      let status = 'CONFIRMED';
      if (dayOffset < 0) {
        const roll = Math.random();
        status = roll < 0.78 ? 'COMPLETED' : roll < 0.92 ? 'CANCELLED' : 'NO_SHOW';
      } else if (Math.random() < 0.07) {
        status = 'CANCELLED';
      }

      insertAppt.run({
        id: id(),
        code: bookingCode(),
        customer_id: pick(customers).id,
        provider_id: provider.id,
        service_id: service.id,
        starts_at: startsAt,
        ends_at: endsAt,
        blocked_until: blockedUntil,
        status,
        price: service.price,
        notes: Math.random() < 0.25 ? 'First visit — please allow a few extra minutes.' : '',
        cancel_reason: status === 'CANCELLED' ? pick(['Schedule clash', 'Feeling better', 'Travelling']) : null,
        created_at: dj(startsAt, MINUTE_FMT).subtract(randInt(1, 14), 'day').toISOString(),
        updated_at: isoNow(),
      });
      made++;
    }
  }

  /* -------------------------- guaranteed demo data ------------------------ */

  // Give the demo account a clearly visible upcoming booking.
  const demoProvider = providers[1];
  const demoService = services.find((s) => demoProvider.serviceIds.includes(s.id));
  for (let ahead = 2; ahead <= 12; ahead++) {
    const date = dj().add(ahead, 'day').format(DATE_FMT);
    if (dj(date, DATE_FMT).day() === 0) continue;
    const startsAt = stampOn(date, 630); // 10:30
    const endsAt = addMinutes(startsAt, demoService.duration);
    const blockedUntil = addMinutes(endsAt, demoProvider.buffer_minutes);
    if (!isSlotFree({ providerId: demoProvider.id, startsAt, blockedUntil }).free) continue;
    insertAppt.run({
      id: id(), code: bookingCode(), customer_id: demoCustomer.id, provider_id: demoProvider.id,
      service_id: demoService.id, starts_at: startsAt, ends_at: endsAt, blocked_until: blockedUntil,
      status: 'CONFIRMED', price: demoService.price, notes: 'Annual check-up.',
      cancel_reason: null, created_at: isoNow(), updated_at: isoNow(),
    });
    made++;
    break;
  }

  /* -------------------------------- reviews ------------------------------ */

  const completed = db
    .prepare("SELECT * FROM appointments WHERE status = 'COMPLETED' ORDER BY starts_at DESC LIMIT 80")
    .all();
  const insertReview = db.prepare(
    `INSERT INTO reviews (id, appointment_id, customer_id, provider_id, rating, comment, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const bumpRating = db.prepare(
    'UPDATE providers SET rating_sum = rating_sum + ?, rating_count = rating_count + 1 WHERE id = ?'
  );
  let reviewCount = 0;
  for (const appt of completed) {
    if (Math.random() > 0.65) continue;
    const rating = pick([5, 5, 5, 4, 4, 3]);
    insertReview.run(id(), appt.id, appt.customer_id, appt.provider_id, rating, pick(REVIEW_TEXT), appt.ends_at);
    bumpRating.run(rating, appt.provider_id);
    reviewCount++;
  }

  /* ----------------------------- notifications --------------------------- */

  const insertNotif = db.prepare(
    `INSERT INTO notifications (id, user_id, type, title, body, link, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertNotif.run(id(), demoCustomer.id, 'WELCOME', 'Welcome back, Mohamed',
    'Your upcoming appointments are all in one place.', '/appointments', null, isoNow());
  insertNotif.run(id(), demoCustomer.id, 'REVIEW_REQUEST', 'How was your last visit?',
    'Rate it in ten seconds and help others choose.', '/appointments', null,
    dj().subtract(2, 'day').toISOString());
  insertNotif.run(id(), admin.id, 'DIGEST', 'Weekly summary is ready',
    'Bookings, revenue and utilisation for the past seven days.', '/admin', null, isoNow());

  /* -------------------------------- output ------------------------------- */

  console.log(`
  Seed complete.

    services       ${services.length}
    providers      ${providers.length}
    customers      ${customers.length}
    appointments   ${made}
    reviews        ${reviewCount}

  Sign in with any of these (password: ${PASSWORD})

    admin@abs.dev      Admin dashboard, analytics, users
    anitha@abs.dev     Provider — Senior Dentist
    karthik@abs.dev    Provider — General Physician
    demo@abs.dev       Customer with a booking already in the diary
`);
}

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
