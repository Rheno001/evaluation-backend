// ─────────────────────────────────────────────────────────────────────────────
//  src/auth.js
//  JWT sign/verify + session middleware with token_version invalidation.
// ─────────────────────────────────────────────────────────────────────────────

import jwt from 'jsonwebtoken';
import { randomBytes, createHash } from 'crypto';
import { query } from './db.js';

const SECRET = process.env.JWT_SECRET || 'insecure-dev-secret';
const ACCESS_EXPIRES_IN = process.env.ACCESS_TOKEN_TTL || '30m';
const REFRESH_EXPIRES_IN_DAYS = parseInt(process.env.REFRESH_TOKEN_TTL_DAYS) || 14;
const REFRESH_EXPIRES_IN = `${REFRESH_EXPIRES_IN_DAYS}d`;

/** Helper: hash token with SHA‑256 */
function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

/** Generate a random 64‑byte (128‑hex chars) refresh token */
function generateRefreshToken() {
  return randomBytes(64).toString('hex');
}

/** Sign an access JWT for the given user row. */
export function signToken(user) {
  return jwt.sign(
    {
      id: user.id,
      name: user.name,
      role: user.role,
      supervisor_id: user.supervisor_id ?? null,
      tv: user.token_version,
    },
    SECRET,
    { expiresIn: ACCESS_EXPIRES_IN }
  );
}

/** Store a refresh token in DB and return the raw token */
export async function storeRefreshToken(userId) {
  const raw = generateRefreshToken();
  const hashed = hashToken(raw);
  const expiresAt = new Date(Date.now() + REFRESH_EXPIRES_IN_DAYS * 24 * 60 * 60 * 1000);
  await query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [userId, hashed, expiresAt]
  );
  return raw;
}

/** Revoke a refresh token (by raw token) */
export async function revokeRefreshToken(rawToken) {
  const hashed = hashToken(rawToken);
  await query(
    `UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`,
    [hashed]
  );
}

/** Verify a refresh token (raw) against DB; returns row or null */
export async function verifyRefreshToken(rawToken) {
  const hashed = hashToken(rawToken);
  const { rows } = await query(
    `SELECT * FROM refresh_tokens WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [hashed]
  );
  return rows[0] ?? null;
}

/** Express middleware: verify JWT and check token_version against DB. */
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: 'Not authenticated. Please sign in.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, SECRET);
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'token_expired' });
    }
    return res.status(401).json({ error: 'Not authenticated. Please sign in.' });
  }

  // Check token_version against DB to catch invalidated sessions
  try {
    const { rows } = await query(
      'SELECT id, name, role, supervisor_id, active, token_version FROM users WHERE id = $1',
      [payload.id]
    );
    const dbUser = rows[0];

    if (!dbUser) {
      return res.status(401).json({ error: 'Not authenticated. Please sign in.' });
    }
    if (!dbUser.active) {
      return res.status(401).json({ error: 'Account is deactivated.' });
    }
    if (dbUser.token_version !== payload.tv) {
      return res.status(401).json({ error: 'session_invalid' });
    }

    req.user = {
      id: dbUser.id,
      name: dbUser.name,
      role: dbUser.role,
      supervisorId: dbUser.supervisor_id ?? null,
    };
    next();
  } catch (err) {
    next(err);
  }
}

/** Returns a middleware that requires one of the listed roles. */
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authenticated. Please sign in.' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden: admins only.' });
    }
    next();
  };
}
