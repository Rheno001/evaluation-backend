// ─────────────────────────────────────────────────────────────────────────────
//  src/server.js
//  Express app bootstrap.
// ─────────────────────────────────────────────────────────────────────────────

import 'dotenv/config';
import express from 'express';
import { ensureDefaultAdmin } from './db.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import cycleRoutes from './routes/cycles.js';
import evaluationRoutes from './routes/evaluations.js';
import configRoutes from './routes/config.js';
import colleaguesRoutes from './routes/colleagues.js';
import {
  evaluationsFeedbackRouter,
  meFeedbackRouter,
  feedbackItemRouter,
  requireColleagueFeedbackFeature,
} from './routes/feedback.js';

const app = express();

// ── Middleware ────────────────────────────────────────────────────────────────
const defaultJsonParser = express.json({ limit: '1mb' });
const SIGNATURE_ROUTE_RE = /^\/evaluations\/(?:signature\/me|[^/]+\/(?:attach-signature|signoff-signature))\/?$/;
app.use((req, res, next) => {
  if (SIGNATURE_ROUTE_RE.test(req.path)) return next();
  return defaultJsonParser(req, res, next);
});

import cookieParser from 'cookie-parser';
app.use(cookieParser());
app.use((req, res, next) => {
  const origin = process.env.CORS_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/auth',        authRoutes);
app.use('/users',       userRoutes);
app.use('/cycles',      cycleRoutes);
app.use('/config',      configRoutes);
app.use('/colleagues',  requireColleagueFeedbackFeature, colleaguesRoutes);
app.use('/evaluations', evaluationsFeedbackRouter);
app.use('/evaluations', evaluationRoutes);
app.use('/me',          meFeedbackRouter);
app.use('/feedback',    feedbackItemRouter);

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true }));

// ── Global error handler ──────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  console.error(err);

  // Postgres check-constraint / trigger violations
  if (err.code === '23514' || err.severity === 'ERROR') {
    return res.status(422).json({ error: err.message });
  }

  // Unique constraint
  if (err.code === '23505') {
    return res.status(409).json({ error: 'Duplicate value — resource already exists.' });
  }

  res.status(500).json({ error: 'Internal server error.' });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;

async function start() {
  await ensureDefaultAdmin();
  app.listen(PORT, () => {
    console.log(`evaluation-api listening on port ${PORT}`);
  });
}

start();

export default app; // for test imports
