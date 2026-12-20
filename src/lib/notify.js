import { db } from '../db/index.js';
import { id } from './ids.js';
import { isoNow } from './time.js';

export function notify({ userId, type, title, body = '', link = null }) {
  db.prepare(
    `INSERT INTO notifications (id, user_id, type, title, body, link, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id(), userId, type, title, body, link, isoNow());
}

export function audit({ actorId = null, action, entity, entityId = null, meta = null }) {
  db.prepare(
    `INSERT INTO audit_log (id, actor_id, action, entity, entity_id, meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(id(), actorId, action, entity, entityId, meta ? JSON.stringify(meta) : null, isoNow());
}
