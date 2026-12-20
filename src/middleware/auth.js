import jwt from 'jsonwebtoken';
import { db } from '../db/index.js';
import { unauthorized, forbidden } from '../lib/http.js';

const SECRET = process.env.JWT_SECRET || 'dev_secret';

export const signToken = (user) =>
  jwt.sign({ sub: user.id, role: user.role }, SECRET, {
    expiresIn: process.env.JWT_EXPIRES || '7d',
  });

function readUser(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    const payload = jwt.verify(header.slice(7), SECRET);
    return db
      .prepare('SELECT id, name, email, phone, role, avatar_hue, timezone, created_at FROM users WHERE id = ?')
      .get(payload.sub) || null;
  } catch {
    return null;
  }
}

/** Attaches req.user when a valid token is present, but never rejects. */
export function optionalAuth(req, _res, next) {
  req.user = readUser(req);
  next();
}

export function requireAuth(req, _res, next) {
  req.user = req.user ?? readUser(req);
  if (!req.user) return next(unauthorized());
  next();
}

export const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  if (!roles.includes(req.user.role)) return next(forbidden(`Requires role: ${roles.join(' or ')}`));
  next();
};

/** Provider row belonging to the signed-in user, or null for customers/admins. */
export function currentProvider(req) {
  if (!req.user) return null;
  return db.prepare('SELECT * FROM providers WHERE user_id = ?').get(req.user.id) || null;
}
