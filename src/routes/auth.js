import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { id } from '../lib/ids.js';
import { isoNow } from '../lib/time.js';
import { asyncRoute, badRequest, unauthorized } from '../lib/http.js';
import { signToken, requireAuth } from '../middleware/auth.js';
import { audit, notify } from '../lib/notify.js';

const router = Router();

const registerSchema = z.object({
  name: z.string().min(2).max(60),
  email: z.string().email(),
  phone: z.string().min(6).max(20).optional().or(z.literal('')),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

const publicUser = (u) => ({
  id: u.id, name: u.name, email: u.email, phone: u.phone,
  role: u.role, avatarHue: u.avatar_hue, timezone: u.timezone,
});

router.post('/register', asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid details', parsed.error.flatten().fieldErrors);
  const { name, email, phone, password } = parsed.data;

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) throw badRequest('An account with this email already exists');

  const user = {
    id: id(),
    name,
    email: email.toLowerCase(),
    phone: phone || null,
    password_hash: await bcrypt.hash(password, 10),
    role: 'CUSTOMER',
    avatar_hue: Math.floor(Math.random() * 360),
    timezone: 'Asia/Kolkata',
    created_at: isoNow(),
  };
  db.prepare(
    `INSERT INTO users (id, name, email, phone, password_hash, role, avatar_hue, timezone, created_at)
     VALUES (@id, @name, @email, @phone, @password_hash, @role, @avatar_hue, @timezone, @created_at)`
  ).run(user);

  notify({ userId: user.id, type: 'WELCOME', title: `Welcome, ${name.split(' ')[0]}`, body: 'Book your first appointment in under a minute.', link: '/book' });
  audit({ actorId: user.id, action: 'REGISTER', entity: 'user', entityId: user.id });

  res.status(201).json({ token: signToken(user), user: publicUser(user) });
}));

router.post('/login', asyncRoute(async (req, res) => {
  const parsed = z.object({ email: z.string().email(), password: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) throw badRequest('Email and password are required');

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(parsed.data.email.toLowerCase());
  // Compare regardless of user existence so timing does not leak registered emails.
  const hash = user?.password_hash || '$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidiu';
  const ok = await bcrypt.compare(parsed.data.password, hash);
  if (!user || !ok) throw unauthorized('Incorrect email or password');

  audit({ actorId: user.id, action: 'LOGIN', entity: 'user', entityId: user.id });
  res.json({ token: signToken(user), user: publicUser(user) });
}));

router.get('/me', requireAuth, asyncRoute(async (req, res) => {
  const provider = db.prepare('SELECT * FROM providers WHERE user_id = ?').get(req.user.id);
  res.json({
    user: publicUser({ ...req.user, avatar_hue: req.user.avatar_hue }),
    provider: provider ? { id: provider.id, title: provider.title } : null,
  });
}));

router.patch('/me', requireAuth, asyncRoute(async (req, res) => {
  const parsed = z.object({
    name: z.string().min(2).max(60).optional(),
    phone: z.string().max(20).optional(),
    avatarHue: z.number().int().min(0).max(360).optional(),
  }).safeParse(req.body);
  if (!parsed.success) throw badRequest('Invalid profile update');

  const { name, phone, avatarHue } = parsed.data;
  db.prepare(
    `UPDATE users SET name = COALESCE(?, name), phone = COALESCE(?, phone),
     avatar_hue = COALESCE(?, avatar_hue) WHERE id = ?`
  ).run(name ?? null, phone ?? null, avatarHue ?? null, req.user.id);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
}));

export default router;
