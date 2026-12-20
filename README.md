# Aperture — Appointment Booking System

> This repository is the **backend**. The frontend is in [Appointment-Booking-System_FE](https://github.com/vaseem148/Appointment-Booking-System_FE).
> Clone both next to each other and the commands below work as they are:
>
> ```bash
> git clone https://github.com/vaseem148/Appointment-Booking-System_BE abs_backend
> git clone https://github.com/vaseem148/Appointment-Booking-System_FE abs_frontend
> ```

A full-stack appointment booking platform: live availability computed from real
schedules, transactional booking that cannot double-book, recurring series,
waitlists, provider self-management, and an operations dashboard.

```
abs_backend/    Node + Express + SQLite REST API
abs_frontend/   React + Vite + Tailwind v4 + Framer Motion
```

## Running it

Two terminals. Backend first — the frontend proxies `/api` to it.

```bash
# terminal 1
cd abs_backend
npm install
npm run seed      # creates data/abs.db with demo data
npm run dev       # http://localhost:4000

# terminal 2
cd abs_frontend
npm install
npm run dev       # http://localhost:5173
```

Open http://localhost:5173.

### Demo accounts

Password for all of them: `password123`

| Email | Role | What you see |
|---|---|---|
| `demo@abs.dev` | Customer | Appointments already in the diary, waitlist, reviews |
| `anitha@abs.dev` | Provider | Day agenda, weekly hours, time off, booking rules |
| `admin@abs.dev` | Admin | Revenue and booking analytics, users, activity log |

## What it does

**Availability is computed, not stored.** A slot is offered only if the full
service duration plus the provider's buffer fits inside a working window and
touches no existing appointment or time-off block. Lead time, booking horizon
and a per-day ceiling all narrow it further. See `src/lib/slots.js`.

**Double booking is impossible.** The overlap check and the insert run inside one
`IMMEDIATE` SQLite transaction. Six clients racing for the same slot produce one
`201` and five `409`s — there is a test for exactly that.

**Recurring bookings are all-or-nothing.** Booking twelve weekly sessions checks
every occurrence first; one clash and nothing is written, with the API naming the
week that failed.

**Cancellations feed the waitlist.** Freeing a slot notifies everyone waiting on
that day, oldest first, with a deep link straight back into the booking flow.

**Providers manage themselves.** Weekly hours (multiple blocks per day, overlap
rejected), one-off time off, and the booking rules that shape their own slot grid.

## API

| | |
|---|---|
| `POST /api/auth/register` · `/login` · `GET /me` · `PATCH /me` | Accounts, JWT |
| `GET /api/services` · `/services/:id` | Catalogue |
| `POST` · `PATCH /api/services` | Admin only |
| `GET /api/providers` · `/providers/:id` | Team, hours, reviews |
| `GET /api/availability` | Bookable slots for provider + service + date |
| `GET /api/availability/month` | Per-day counts for the calendar |
| `GET /api/availability/soonest` | Earliest slot across all providers |
| `GET` · `POST /api/appointments` | List, book (optionally recurring) |
| `PATCH /api/appointments/:id/reschedule` · `/cancel` · `/status` | Lifecycle |
| `POST /api/appointments/:id/review` | Rate a completed appointment |
| `POST` · `GET` · `DELETE /api/appointments/waitlist` | Waitlist |
| `GET` · `PATCH /api/provider/me` | Provider profile and rules |
| `PUT /api/provider/me/availability` · `/services` | Weekly hours, offered services |
| `POST` · `DELETE /api/provider/me/time-off` | Blocked time |
| `GET /api/provider/me/agenda` | Day agenda with utilisation |
| `GET /api/notifications` · `PATCH /read` | In-app notifications |
| `GET /api/admin/stats` · `/users` · `/audit` | Analytics, users, activity log |

## Notes

- Times are stored as local wall-clock strings (`2026-09-04T14:30`). Lexicographic
  string comparison then matches chronological order, which keeps the overlap SQL
  simple and index-friendly. Prices are integers in paise.
- Passwords are bcrypt-hashed; login compares against a dummy hash when the email
  is unknown so response timing does not reveal which emails are registered.
- `JWT_SECRET` in `abs_backend/.env` is a development value. Replace it before
  deploying anywhere real.
- The frontend ships light and dark themes, a ⌘K/Ctrl-K command palette, and
  respects `prefers-reduced-motion`.
