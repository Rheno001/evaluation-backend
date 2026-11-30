// ─────────────────────────────────────────────────────────────────────────────
//  src/routes/auth.js
//  POST /auth/login   GET /auth/me
// ─────────────────────────────────────────────────────────────────────────────

import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query } from '../db.js';
import { signToken, requireAuth, storeRefreshToken, verifyRefreshToken, revokeRefreshToken } from '../auth.js';

const router = Router();

// POST /auth/login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Invalid email or password.' });
    }

    const { rows } = await query(
      `SELECT id, name, email, password_hash, role, department, position,
              avatar_initials, supervisor_id, active, token_version
       FROM users WHERE lower(email) = lower($1)`,
      [email.trim()]
    );
    const user = rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (!user.active) {
      return res.status(401).json({ error: 'Account is deactivated.' });
    }

    // Issue access token
    const accessToken = signToken(user);
    // Issue refresh token and set as httpOnly cookie
    const refreshToken = await storeRefreshToken(user.id);
    const REFRESH_EXPIRES_IN_DAYS = parseInt(process.env.REFRESH_TOKEN_TTL_DAYS) || 14;
    res.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/auth',
      maxAge: REFRESH_EXPIRES_IN_DAYS * 24 * 60 * 60 * 1000,
    });

    const { password_hash: _, token_version: __, ...safeUser } = user;
    return res.json({
      token: accessToken,
      user: {
        ...safeUser,
        supervisorId: safeUser.supervisor_id ?? null,
        supervisor_name: user.supervisor_id
          ? await query('SELECT name FROM users WHERE id = $1', [user.supervisor_id]).then(r => r.rows[0]?.name ?? null)
          : null,
      },
    });
  } catch (err) {
    next(err);
  }
});
// POST /auth/refresh - rotate refresh token and issue new access token
router.post('/refresh', async (req, res, next) => {
  try {
    const rawToken = req.cookies?.refresh_token;
    if (!rawToken) {
      return res.status(401).json({ error: 'No refresh token' });
    }
    const stored = await verifyRefreshToken(rawToken);
    if (!stored) {
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }
    // Issue new access token
    const { rows } = await query(`SELECT * FROM users WHERE id = $1`, [stored.user_id]);
    const user = rows[0];
    if (!user || !user.active) {
      return res.status(401).json({ error: 'User not found or inactive' });
    }
    const accessToken = signToken(user);
    // Rotate refresh token
    const newRefresh = await storeRefreshToken(user.id);
    // Revoke old token
    await revokeRefreshToken(rawToken);
    const REFRESH_EXPIRES_IN_DAYS = parseInt(process.env.REFRESH_TOKEN_TTL_DAYS) || 14;
    res.cookie('refresh_token', newRefresh, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      path: '/auth',
      maxAge: REFRESH_EXPIRES_IN_DAYS * 24 * 60 * 60 * 1000,
    });
    return res.json({ token: accessToken });
  } catch (err) {
    next(err);
  }
});

// POST /auth/logout - revoke refresh token and clear cookie
router.post('/logout', async (req, res, next) => {
  try {
    const rawToken = req.cookies?.refresh_token;
    if (rawToken) {
      await revokeRefreshToken(rawToken);
    }
    res.clearCookie('refresh_token', { path: '/auth' });
    return res.json({ success: true });
  } catch (err) {
    next(err);
  }
});


// GET /auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

export default router;
