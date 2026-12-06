// ─────────────────────────────────────────────────────────────────────────────
//  test/signatureValidation.test.js
//  Mocked unit tests for signature image validation, body limits, rate limiting,
//  and signature save routes. Never connects to a real database.
// ─────────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'zlib';
import { Readable } from 'stream';
import express from 'express';
import bcrypt from 'bcryptjs';

import { validateSignatureImage } from '../src/lib/signatureValidation.js';

// ── Synthetic image buffer builders (no external libs, pure buffers) ──────────

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildValidPng(width, height, { extraIdatBytes = 0, includeSrgb = false } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [sig, pngChunk('IHDR', ihdr)];
  if (includeSrgb) {
    chunks.push(pngChunk('sRGB', Buffer.from([0])));
  }

  // Compressed scanline data (minimal 1x1-like payload or padded uncompressed block)
  const rawScanline = Buffer.alloc(1 + width * 4, 255);
  rawScanline[0] = 0;
  const idatPayload = extraIdatBytes > 0
    ? Buffer.alloc(extraIdatBytes, 0x41)
    : zlib.deflateSync(rawScanline);
  chunks.push(pngChunk('IDAT', idatPayload));
  chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function buildValidJpeg(width, height, { extraAppBytes = 0 } = {}) {
  const soi = Buffer.from([0xff, 0xd8]);
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0; // Baseline DCT SOF0
  sof0.writeUInt16BE(11, 2); // length
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1; // 1 component
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;

  const extra = extraAppBytes > 0
    ? Buffer.concat([
        Buffer.from([0xff, 0xe1]),
        Buffer.from([(extraAppBytes + 2) >> 8, (extraAppBytes + 2) & 0xff]),
        Buffer.alloc(extraAppBytes, 0x42),
      ])
    : Buffer.alloc(0);

  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0xaa, 0xff, 0x00, 0xbb, // includes byte-stuffed 0xFF 0x00 inside scan
  ]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, extra, sof0, sos, eoi]);
}

// ── Mock pool BEFORE importing routes/auth ────────────────────────────────────
import { pool } from '../src/db.js';

const PASSWORD_HASH = await bcrypt.hash('secret123', 4);

const mockUsers = {
  'emp-1': {
    id: 'emp-1',
    name: 'Employee One',
    role: 'employee',
    supervisor_id: 'sup-1',
    active: true,
    token_version: 0,
    password_hash: PASSWORD_HASH,
    signature_image: null,
  },
  'sup-1': {
    id: 'sup-1',
    name: 'Supervisor One',
    role: 'supervisor',
    supervisor_id: null,
    active: true,
    token_version: 0,
    password_hash: PASSWORD_HASH,
    signature_image: null,
  },
  'hr-1': {
    id: 'hr-1',
    name: 'HR Officer',
    role: 'hr_officer',
    supervisor_id: null,
    active: true,
    token_version: 0,
    password_hash: PASSWORD_HASH,
    signature_image: null,
  },
  'other-1': {
    id: 'other-1',
    name: 'Other User',
    role: 'employee',
    supervisor_id: null,
    active: true,
    token_version: 0,
    password_hash: PASSWORD_HASH,
    signature_image: null,
  },
};

let mockEval = null;
let mockSignatures = [];
let updatedUserSig = null;

pool.query = async (sql, params = []) => {
  const q = typeof sql === 'string' ? sql : sql.text;

  if (/SELECT id, name, role, supervisor_id, active, token_version FROM users WHERE id = \$1/i.test(q)) {
    const u = mockUsers[params[0]];
    return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
  }
  if (/SELECT password_hash FROM users WHERE id = \$1/i.test(q)) {
    const u = mockUsers[params[0]];
    return { rows: u ? [{ password_hash: u.password_hash }] : [], rowCount: u ? 1 : 0 };
  }
  if (/SELECT signature_image FROM users WHERE id = \$1/i.test(q)) {
    const u = mockUsers[params[0]];
    return { rows: u ? [{ signature_image: u.signature_image }] : [], rowCount: u ? 1 : 0 };
  }
  if (/UPDATE users SET signature_image = \$1 WHERE id = \$2/i.test(q)) {
    updatedUserSig = params[0];
    if (mockUsers[params[1]]) mockUsers[params[1]].signature_image = params[0];
    return { rows: [], rowCount: 1 };
  }
  if (/SELECT \* FROM evaluations WHERE id = \$1/i.test(q)) {
    return { rows: mockEval ? [mockEval] : [], rowCount: mockEval ? 1 : 0 };
  }
  if (/SELECT \* FROM signatures WHERE evaluation_id = \$1/i.test(q)) {
    return { rows: mockSignatures, rowCount: mockSignatures.length };
  }
  if (/INSERT INTO signatures/i.test(q)) {
    const isSignoff = /'hr_officer'/i.test(q);
    const row = isSignoff
      ? {
          evaluation_id: params[0],
          slot: 'hr_officer',
          signer_id: params[1],
          signer_name: params[2],
          signer_role: params[3],
          type: 'signed',
          image: params[4],
          note: null,
          signed_at: new Date().toISOString(),
        }
      : {
          evaluation_id: params[0],
          slot: params[1],
          signer_id: params[2],
          signer_name: params[3],
          signer_role: params[4],
          type: params[5],
          image: params[6],
          note: params[7] ?? null,
          signed_at: new Date().toISOString(),
        };
    mockSignatures.push(row);
    return { rows: [row], rowCount: 1 };
  }
  if (/UPDATE evaluations SET status = \$1/i.test(q)) {
    mockEval = { ...mockEval, status: params[0] };
    return { rows: [mockEval], rowCount: 1 };
  }
  if (/UPDATE evaluations SET/i.test(q)) {
    return { rows: [mockEval], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};

pool.connect = async () => ({
  query: pool.query,
  release: () => {},
});

const { default: evaluationRoutes, resetSignatureRateLimits, checkSignatureRateLimit } = await import('../src/routes/evaluations.js');
const { signToken } = await import('../src/auth.js');

function buildTestApp() {
  const app = express();
  const defaultJsonParser = express.json({ limit: '1mb' });
  const SIGNATURE_ROUTE_RE = /^\/evaluations\/(?:signature\/me|[^/]+\/(?:attach-signature|signoff-signature))\/?$/;
  app.use((req, res, next) => {
    if (SIGNATURE_ROUTE_RE.test(req.path)) return next();
    return defaultJsonParser(req, res, next);
  });
  app.use('/evaluations', evaluationRoutes);
  // Test route outside signature routes to verify 1mb limit still works there
  app.post('/other-route', (req, res) => {
    res.json({ ok: true, len: JSON.stringify(req.body ?? {}).length });
  });
  return app;
}

const testApp = buildTestApp();

function sendJsonRequest(method, url, bodyObjOrRaw, headers = {}) {
  return new Promise((resolve) => {
    const raw = typeof bodyObjOrRaw === 'string' ? bodyObjOrRaw : JSON.stringify(bodyObjOrRaw);
    const req = new Readable({
      read() {
        this.push(raw);
        this.push(null);
      },
    });
    req.method = method.toUpperCase();
    req.url = url;
    req.headers = {
      host: 'localhost',
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(raw)),
      ...headers,
    };

    const res = {
      statusCode: 200,
      _headers: {},
      _chunks: [],
      setHeader(k, v) { this._headers[k.toLowerCase()] = v; },
      getHeader(k) { return this._headers[k.toLowerCase()]; },
      getHeaders() { return this._headers; },
      removeHeader(k) { delete this._headers[k.toLowerCase()]; },
      status(code) { this.statusCode = code; return this; },
      json(data) {
        this._headers['content-type'] = 'application/json';
        this.end(JSON.stringify(data));
        return this;
      },
      write(chunk) {
        this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk) {
        if (chunk) this._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const text = Buffer.concat(this._chunks).toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch {}
        resolve({ status: this.statusCode, headers: this._headers, body: parsed });
      },
    };

    testApp.handle(req, res);
  });
}

// ── 1. Pure validator tests ───────────────────────────────────────────────────

test('validator accepts valid PNG and JPEG buffers within size & dimensions', () => {
  const pngUrl = `data:image/png;base64,${buildValidPng(240, 80).toString('base64')}`;
  const pngRes = validateSignatureImage(pngUrl);
  assert.equal(pngRes.ok, true);
  assert.equal(pngRes.mimeType, 'image/png');
  assert.equal(pngRes.width, 240);
  assert.equal(pngRes.height, 80);

  const jpegUrl = `data:image/jpeg;base64,${buildValidJpeg(600, 200).toString('base64')}`;
  const jpegRes = validateSignatureImage(jpegUrl);
  assert.equal(jpegRes.ok, true);
  assert.equal(jpegRes.mimeType, 'image/jpeg');
  assert.equal(jpegRes.width, 600);
  assert.equal(jpegRes.height, 200);
});

test('validator accepts typical old drawing-pad canvas-style small PNG export', () => {
  const canvasPng = buildValidPng(320, 120, { includeSrgb: true });
  const res = validateSignatureImage(`data:image/png;base64,${canvasPng.toString('base64')}`);
  assert.equal(res.ok, true);
  assert.equal(res.width, 320);
  assert.equal(res.height, 120);
});

test('validator accepts boundary dimensions (100x40 and 1200x600)', () => {
  assert.equal(
    validateSignatureImage(`data:image/png;base64,${buildValidPng(100, 40).toString('base64')}`).ok,
    true
  );
  assert.equal(
    validateSignatureImage(`data:image/jpeg;base64,${buildValidJpeg(1200, 600).toString('base64')}`).ok,
    true
  );
});

test('validator rejects SVG, GIF, WebP, and mismatched prefix/magic bytes', () => {
  const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  assert.equal(validateSignatureImage(`data:image/svg+xml;base64,${svgB64}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/png;base64,${svgB64}`).ok, false);

  const gifBuf = Buffer.from('GIF89a\x64\x00\x28\x00\x00\x00\x00;', 'binary');
  assert.equal(validateSignatureImage(`data:image/gif;base64,${gifBuf.toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/png;base64,${gifBuf.toString('base64')}`).ok, false);

  const webpBuf = Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 \x00\x00\x00\x00', 'binary');
  assert.equal(validateSignatureImage(`data:image/webp;base64,${webpBuf.toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/jpeg;base64,${webpBuf.toString('base64')}`).ok, false);

  // PNG bytes declared with JPEG prefix, and JPEG bytes declared with PNG prefix
  const pngB64 = buildValidPng(200, 80).toString('base64');
  const jpegB64 = buildValidJpeg(200, 80).toString('base64');
  assert.equal(validateSignatureImage(`data:image/jpeg;base64,${pngB64}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/png;base64,${jpegB64}`).ok, false);
});

test('validator rejects truncated PNG and truncated JPEG data', () => {
  const fullPng = buildValidPng(200, 80);
  const truncPngHeader = fullPng.subarray(0, 20);
  const truncPngMidIdat = fullPng.subarray(0, fullPng.length - 16);
  assert.equal(validateSignatureImage(`data:image/png;base64,${truncPngHeader.toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/png;base64,${truncPngMidIdat.toString('base64')}`).ok, false);

  const fullJpeg = buildValidJpeg(200, 80);
  const truncJpegNoEoi = fullJpeg.subarray(0, fullJpeg.length - 2);
  const truncJpegHeader = fullJpeg.subarray(0, 12);
  assert.equal(validateSignatureImage(`data:image/jpeg;base64,${truncJpegNoEoi.toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/jpeg;base64,${truncJpegHeader.toString('base64')}`).ok, false);
});

test('validator rejects oversized decoded payloads (> 500 KB), out-of-range dimensions, and invalid base64', () => {
  const oversizedPng = buildValidPng(200, 80, { extraIdatBytes: 500 * 1024 + 100 });
  assert.equal(validateSignatureImage(`data:image/png;base64,${oversizedPng.toString('base64')}`).ok, false);

  assert.equal(validateSignatureImage(`data:image/png;base64,${buildValidPng(99, 40).toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/png;base64,${buildValidPng(100, 39).toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/png;base64,${buildValidPng(1201, 600).toString('base64')}`).ok, false);
  assert.equal(validateSignatureImage(`data:image/jpeg;base64,${buildValidJpeg(1200, 601).toString('base64')}`).ok, false);

  assert.equal(validateSignatureImage('data:image/png;base64,not!valid*base64').ok, false);
  assert.equal(validateSignatureImage('data:image/png;base64,abc').ok, false);
  assert.equal(validateSignatureImage('data:image/png;base64,====').ok, false);
  assert.equal(validateSignatureImage('data:image/png;base64,').ok, false);
  assert.equal(validateSignatureImage(null).ok, false);
});

// ── 2. Route tests ────────────────────────────────────────────────────────────

test('route: valid signature accepted & returned as before; invalid rejected with 400', async () => {
  resetSignatureRateLimits();
  mockEval = {
    id: 'ev-sig-1',
    employee_id: 'emp-1',
    supervisor_id: 'sup-1',
    status: 'review_meeting',
    part_h_by: 'sup-1',
    audit_log: [],
  };
  mockSignatures = [];

  const empToken = signToken(mockUsers['emp-1']);
  const validPng = `data:image/png;base64,${buildValidPng(300, 100).toString('base64')}`;

  const okRes = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-1/attach-signature',
    { slot: 'employee', password: 'secret123', image: validPng },
    { authorization: `Bearer ${empToken}` }
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.evaluationId, 'ev-sig-1');
  assert.equal(okRes.body.signatures.employee.image, validPng);

  // Invalid SVG disguised with PNG prefix -> 400 with generic message
  const svgFakePng = `data:image/png;base64,${Buffer.from('<svg></svg>').toString('base64')}`;
  const badRes = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-1/attach-signature',
    { slot: 'employee', password: 'secret123', image: svgFakePng },
    { authorization: `Bearer ${empToken}` }
  );
  assert.equal(badRes.status, 400);
  assert.ok(typeof badRes.body.error === 'string' && badRes.body.error.length > 0);
  assert.ok(!badRes.body.error.includes('base64,'));
});

test('route: signoff-signature and PUT /signature/me enforce validator', async () => {
  resetSignatureRateLimits();
  mockEval = {
    id: 'ev-sig-2',
    employee_id: 'emp-1',
    supervisor_id: 'sup-1',
    status: 'signoff',
    part_h_by: 'sup-1',
    audit_log: [],
  };
  mockSignatures = [
    { slot: 'employee', signer_id: 'emp-1', signer_name: 'Employee One', signed_at: new Date().toISOString() },
    { slot: 'supervisor', signer_id: 'sup-1', signer_name: 'Supervisor One', signed_at: new Date().toISOString() },
  ];

  const hrToken = signToken(mockUsers['hr-1']);
  const badSignoff = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-2/signoff-signature',
    { password: 'secret123', image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
    { authorization: `Bearer ${hrToken}` }
  );
  assert.equal(badSignoff.status, 400);

  const validJpeg = `data:image/jpeg;base64,${buildValidJpeg(400, 140).toString('base64')}`;
  const okSignoff = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-2/signoff-signature',
    { password: 'secret123', image: validJpeg },
    { authorization: `Bearer ${hrToken}` }
  );
  assert.equal(okSignoff.status, 200);
  assert.equal(okSignoff.body.status, 'hr_review');
  assert.equal(okSignoff.body.signatures.hr_officer.image, validJpeg);

  updatedUserSig = null;
  const badMe = await sendJsonRequest(
    'PUT',
    '/evaluations/signature/me',
    { image: 'data:image/png;base64,invalid!!' },
    { authorization: `Bearer ${hrToken}` }
  );
  assert.equal(badMe.status, 400);
  assert.equal(updatedUserSig, null);

  const okMe = await sendJsonRequest(
    'PUT',
    '/evaluations/signature/me',
    { image: validJpeg },
    { authorization: `Bearer ${hrToken}` }
  );
  assert.equal(okMe.status, 200);
  assert.equal(updatedUserSig, validJpeg);
});

test('route: 720kb body limit applies to signature routes only, leaving other routes at 1mb', async () => {
  resetSignatureRateLimits();
  const empToken = signToken(mockUsers['emp-1']);
  const payload750Kb = { slot: 'employee', password: 'secret123', image: 'x'.repeat(750 * 1024) };

  const sigRes = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-1/attach-signature',
    payload750Kb,
    { authorization: `Bearer ${empToken}` }
  );
  assert.equal(sigRes.status, 413);

  const otherRes = await sendJsonRequest(
    'POST',
    '/other-route',
    { blob: 'x'.repeat(750 * 1024) },
    { authorization: `Bearer ${empToken}` }
  );
  assert.equal(otherRes.status, 200);
});

test('route: permissions, password confirmation, and rate limit behave as expected', async () => {
  resetSignatureRateLimits();
  mockEval = {
    id: 'ev-sig-3',
    employee_id: 'emp-1',
    supervisor_id: 'sup-1',
    status: 'review_meeting',
    part_h_by: 'sup-1',
    audit_log: [],
  };
  mockSignatures = [];

  const validPng = `data:image/png;base64,${buildValidPng(240, 80).toString('base64')}`;
  const otherToken = signToken(mockUsers['other-1']);
  const empToken = signToken(mockUsers['emp-1']);

  // Forbidden user -> 403
  const forbiddenRes = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-3/attach-signature',
    { slot: 'employee', password: 'secret123', image: validPng },
    { authorization: `Bearer ${otherToken}` }
  );
  assert.equal(forbiddenRes.status, 403);

  // Wrong password -> 401
  const wrongPwRes = await sendJsonRequest(
    'POST',
    '/evaluations/ev-sig-3/attach-signature',
    { slot: 'employee', password: 'wrong-password', image: validPng },
    { authorization: `Bearer ${empToken}` }
  );
  assert.equal(wrongPwRes.status, 401);

  // Rate limit: 20 allowed, 21st blocked
  resetSignatureRateLimits();
  const base = 1_700_000_000_000;
  for (let i = 0; i < 20; i++) {
    assert.equal(checkSignatureRateLimit('rate-u', base + i * 100), true);
  }
  assert.equal(checkSignatureRateLimit('rate-u', base + 5000), false);
});
