// ─────────────────────────────────────────────────────────────────────────────
//  test/feedbackRoutes.test.js
//  Unit tests for feedback routes with mocked data layer.
// ─────────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkFeedbackRateLimit,
  resetRateLimits,
  requireColleagueFeedbackFeature,
  isFeedbackFeatureEnabled,
} from '../src/routes/feedback.js';
import { isColleagueFeedbackEnabled } from '../src/routes/config.js';

test('feature flag: 404 gating when FEATURE_COLLEAGUE_FEEDBACK is off', () => {
  const originalEnv = process.env.FEATURE_COLLEAGUE_FEEDBACK;
  delete process.env.FEATURE_COLLEAGUE_FEEDBACK;

  assert.equal(isFeedbackFeatureEnabled(), false);
  assert.equal(isColleagueFeedbackEnabled(), false);

  let statusCalled = null;
  let jsonCalled = null;
  const mockRes = {
    status(s) {
      statusCalled = s;
      return this;
    },
    json(d) {
      jsonCalled = d;
      return this;
    },
  };
  let nextCalled = false;

  requireColleagueFeedbackFeature({}, mockRes, () => {
    nextCalled = true;
  });

  assert.equal(statusCalled, 404);
  assert.deepEqual(jsonCalled, { error: 'Not found' });
  assert.equal(nextCalled, false);

  // Restore env
  process.env.FEATURE_COLLEAGUE_FEEDBACK = originalEnv;
});

test('isolation: evaluationsFeedbackRouter does not intercept standard evaluation routes when flag is off', async () => {
  const originalEnv = process.env.FEATURE_COLLEAGUE_FEEDBACK;
  delete process.env.FEATURE_COLLEAGUE_FEEDBACK;

  const { evaluationsFeedbackRouter } = await import('../src/routes/feedback.js');

  // Verify router stack only contains routes matching /:id/feedback and /:id/feedback/summary
  for (const layer of evaluationsFeedbackRouter.stack) {
    if (layer.route) {
      assert.match(
        layer.route.path,
        /\/feedback/,
        `evaluationsFeedbackRouter route ${layer.route.path} must only target feedback endpoints`
      );
    }
  }

  process.env.FEATURE_COLLEAGUE_FEEDBACK = originalEnv;
});

test('rate limiting: allows up to 20 submissions per hour per user, blocks 21st', () => {
  resetRateLimits();
  const userId = 'user-test-rate';
  const baseTime = 1700000000000;

  for (let i = 0; i < 20; i++) {
    const allowed = checkFeedbackRateLimit(userId, baseTime + i * 1000);
    assert.equal(allowed, true, `Submission ${i + 1} should be allowed`);
  }

  // 21st submission within the hour
  const blocked = checkFeedbackRateLimit(userId, baseTime + 25000);
  assert.equal(blocked, false, '21st submission within the hour should be blocked');

  // After 1 hour has passed (3600001 ms)
  const afterHour = checkFeedbackRateLimit(userId, baseTime + 3600005);
  assert.equal(afterHour, true, 'Submission after an hour window should be allowed');

  resetRateLimits();
});

test('validation: strict schema rejects unknown fields in feedback payload', async () => {
  // Simulate POST /evaluations/:id/feedback validation via router stack
  const { evaluationsFeedbackRouter } = await import('../src/routes/feedback.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  // Find the post handler
  const postLayer = evaluationsFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/:id/feedback' && s.route.methods.post
  );
  assert.ok(postLayer, 'POST /:id/feedback route layer should exist');

  const handler = postLayer.route.stack[postLayer.route.stack.length - 1].handle;

  // Payload with unknown property "maliciousField"
  const payloadWithUnknown = {
    project: 'Core Platform',
    behaviour: 'teamwork',
    rating: 5,
    context: 'Pair programmed on auth',
    comment: 'Great peer support and clear architectural discussion throughout.',
    maliciousField: 'exploit',
  };

  let statusCalled = null;
  let jsonCalled = null;
  const mockReq = {
    params: { id: 'eval-123' },
    user: { id: 'colleague-1', role: 'employee' },
    body: payloadWithUnknown,
  };
  const mockRes = {
    status(s) {
      statusCalled = s;
      return this;
    },
    json(d) {
      jsonCalled = d;
      return this;
    },
  };

  await handler(mockReq, mockRes, () => {});

  assert.equal(statusCalled, 400);
  assert.equal(jsonCalled.error, 'Validation failed');
  assert.ok(jsonCalled.details.fieldErrors.maliciousField || jsonCalled.details.formErrors);
});

test('validation: field length boundaries enforced (project, context, comment)', async () => {
  const { evaluationsFeedbackRouter } = await import('../src/routes/feedback.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const postLayer = evaluationsFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/:id/feedback' && s.route.methods.post
  );
  const handler = postLayer.route.stack[postLayer.route.stack.length - 1].handle;

  // Project too short (< 3 chars)
  let statusCalled = null;
  let jsonCalled = null;
  const mockRes = {
    status(s) {
      statusCalled = s;
      return this;
    },
    json(d) {
      jsonCalled = d;
      return this;
    },
  };

  await handler(
    {
      params: { id: 'eval-123' },
      user: { id: 'colleague-1', role: 'employee' },
      body: {
        project: 'ab', // too short
        behaviour: 'quality',
        context: 'Valid context line here',
        comment: 'Valid comment line here that is long enough.',
      },
    },
    mockRes,
    () => {}
  );
  assert.equal(statusCalled, 400);

  // Context too short (< 10 chars)
  await handler(
    {
      params: { id: 'eval-123' },
      user: { id: 'colleague-1', role: 'employee' },
      body: {
        project: 'Valid Project',
        behaviour: 'quality',
        context: 'Too short', // 9 chars
        comment: 'Valid comment line here that is long enough.',
      },
    },
    mockRes,
    () => {}
  );
  assert.equal(statusCalled, 400);

  // Comment too short (< 20 chars)
  await handler(
    {
      params: { id: 'eval-123' },
      user: { id: 'colleague-1', role: 'employee' },
      body: {
        project: 'Valid Project',
        behaviour: 'quality',
        context: 'Valid context line here',
        comment: 'Too short comment', // 17 chars
      },
    },
    mockRes,
    () => {}
  );
  assert.equal(statusCalled, 400);
});

test('Task 1: GET /me/feedback-given returns subjectName, subjectDepartment, and windowOpen, hiding moderation outcomes', async () => {
  const { pool } = await import('../src/db.js');
  const { meFeedbackRouter } = await import('../src/routes/feedback.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const origQuery = pool.query;
  pool.query = async (sql, params) => {
    return {
      rows: [
        {
          id: 'fb-101',
          evaluation_id: 'ev-201',
          colleague_name: 'Jane Recipient',
          colleague_department: 'Engineering',
          eval_status: 'supervisor_assessment',
          period: '2026-Q1',
          project: 'Analytics Dashboard',
          behaviour: 'ownership',
          rating: 5,
          context: 'Took full responsibility for the release',
          comment: 'Delivered everything on time with outstanding quality.',
          status: 'hidden', // Moderated as hidden
          status_reason: 'Sensitive internal note',
          created_at: '2026-03-01T10:00:00Z',
          updated_at: '2026-03-01T10:00:00Z',
        },
        {
          id: 'fb-102',
          evaluation_id: 'ev-202',
          colleague_name: 'Bob Staff',
          colleague_department: 'Marketing',
          eval_status: 'locked',
          period: '2026-Q1',
          project: 'Brand Campaign',
          behaviour: 'communication',
          rating: 4,
          context: 'Led client communications',
          comment: 'Very thorough and communicative throughout.',
          status: 'withdrawn',
          status_reason: null,
          created_at: '2026-03-02T10:00:00Z',
          updated_at: '2026-03-02T10:00:00Z',
        },
      ],
      rowCount: 2,
    };
  };

  try {
    const layer = meFeedbackRouter.stack.find(
      (s) => s.route && s.route.path === '/feedback-given' && s.route.methods.get
    );
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;

    let jsonResult = null;
    const mockReq = { user: { id: 'author-1' } };
    const mockRes = {
      json(d) {
        jsonResult = d;
        return this;
      },
    };

    await handler(mockReq, mockRes, () => {});

    assert.ok(Array.isArray(jsonResult));
    assert.equal(jsonResult.length, 2);

    // Entry 1: open window, moderated
    const e1 = jsonResult[0];
    assert.equal(e1.subjectName, 'Jane Recipient');
    assert.equal(e1.subjectDepartment, 'Engineering');
    assert.equal(e1.windowOpen, true);
    // Authors must never see moderation outcomes - must be 'submitted'
    assert.equal(e1.status, 'submitted');
    assert.equal(e1.statusReason, undefined);

    // Entry 2: closed window, withdrawn
    const e2 = jsonResult[1];
    assert.equal(e2.subjectName, 'Bob Staff');
    assert.equal(e2.subjectDepartment, 'Marketing');
    assert.equal(e2.windowOpen, false);
    assert.equal(e2.status, 'withdrawn');
  } finally {
    pool.query = origQuery;
  }
});

test('Task 1: Evaluated staff and others never receive author-only recipient fields and see "A colleague"', async () => {
  const { shapeFeedbackFor } = await import('../src/lib/feedbackRules.js');

  const evaluatedStaff = { id: 'emp-10', role: 'employee' };
  const supervisor = { id: 'sup-10', role: 'supervisor' };
  const evaluation = {
    id: 'ev-10',
    employeeId: 'emp-10',
    supervisorId: 'sup-10',
    status: 'executive_review', // After agreed scores
  };

  const rawEntries = [
    {
      id: 'fb-1',
      evaluationId: 'ev-10',
      authorId: 'colleague-1',
      authorName: 'Charlie Author',
      authorDepartment: 'Design',
      project: 'UI Redesign',
      behaviour: 'teamwork',
      rating: 5,
      context: 'Collaborated on wireframes',
      comment: 'Excellent team partner throughout.',
      status: 'submitted',
      createdAt: '2026-03-01T10:00:00Z',
    },
  ];

  // 1. Evaluated staff: sees "A colleague", never sees subjectName/subjectDepartment, never sees author details
  const empShaped = shapeFeedbackFor(evaluatedStaff, evaluation, rawEntries);
  assert.equal(empShaped.length, 1);
  assert.equal(empShaped[0].authorName, 'A colleague');
  assert.equal(empShaped[0].subjectName, undefined);
  assert.equal(empShaped[0].subjectDepartment, undefined);
  assert.equal(empShaped[0].authorId, undefined);
  assert.equal(empShaped[0].authorDepartment, undefined);

  // 2. Supervisor: sees authorName, but never author-only recipient fields
  const supShaped = shapeFeedbackFor(supervisor, evaluation, rawEntries);
  assert.equal(supShaped.length, 1);
  assert.equal(supShaped[0].authorName, 'Charlie Author');
  assert.equal(supShaped[0].subjectName, undefined);
  assert.equal(supShaped[0].subjectDepartment, undefined);
});

test('Task 1: PATCH /feedback/:id enforcement (open window, closed window, non-author)', async () => {
  const { pool } = await import('../src/db.js');
  const { feedbackItemRouter } = await import('../src/routes/feedback.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const origQuery = pool.query;
  const patchLayer = feedbackItemRouter.stack.find(
    (s) => s.route && s.route.path === '/:id' && s.route.methods.patch
  );
  const handler = patchLayer.route.stack[patchLayer.route.stack.length - 1].handle;

  // Case 1: Non-author rejected with 403
  pool.query = async (sql) => {
    if (/SELECT f\.\*/i.test(sql)) {
      return {
        rows: [{ id: 'fb-1', author_id: 'author-real', eval_status: 'draft', status: 'submitted' }],
      };
    }
    return { rows: [] };
  };

  let status1 = null;
  let json1 = null;
  await handler(
    {
      params: { id: 'fb-1' },
      user: { id: 'author-impostor' },
      body: { project: 'New Project', comment: 'New valid comment text long enough.' },
    },
    {
      status(s) { status1 = s; return this; },
      json(d) { json1 = d; return this; },
    },
    () => {}
  );
  assert.equal(status1, 403);
  assert.match(json1.error, /own feedback/i);

  // Case 2: Window closed rejected with 403 and clear explanatory message
  pool.query = async (sql) => {
    if (/SELECT f\.\*/i.test(sql)) {
      return {
        rows: [{ id: 'fb-1', author_id: 'author-real', eval_status: 'locked', status: 'submitted' }],
      };
    }
    return { rows: [] };
  };

  let status2 = null;
  let json2 = null;
  await handler(
    {
      params: { id: 'fb-1' },
      user: { id: 'author-real' },
      body: { project: 'New Project', comment: 'New valid comment text long enough.' },
    },
    {
      status(s) { status2 = s; return this; },
      json(d) { json2 = d; return this; },
    },
    () => {}
  );
  assert.equal(status2, 403);
  assert.match(json2.error, /no longer accepting feedback/i);

  // Case 3: Window open succeeds for author
  let updateCalled = false;
  pool.query = async (sql) => {
    if (/SELECT f\.\*/i.test(sql)) {
      return {
        rows: [{ id: 'fb-1', author_id: 'author-real', eval_status: 'self_assessment', status: 'submitted' }],
      };
    }
    if (/UPDATE feedback/i.test(sql)) {
      updateCalled = true;
      return {
        rows: [{ id: 'fb-1', project: 'Updated Project', comment: 'Updated valid comment text.' }],
      };
    }
    return { rows: [] };
  };

  let status3 = null;
  let json3 = null;
  await handler(
    {
      params: { id: 'fb-1' },
      user: { id: 'author-real' },
      body: { project: 'Updated Project', comment: 'Updated valid comment text that is long enough.' },
    },
    {
      status(s) { status3 = s; return this; },
      json(d) { json3 = d; return this; },
    },
    () => {}
  );
  assert.equal(updateCalled, true);
  assert.equal(json3.project, 'Updated Project');

  pool.query = origQuery;
});

test('Task 1: DELETE /feedback/:id enforcement (open window, closed window, non-author)', async () => {
  const { pool } = await import('../src/db.js');
  const { feedbackItemRouter } = await import('../src/routes/feedback.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const origQuery = pool.query;
  const deleteLayer = feedbackItemRouter.stack.find(
    (s) => s.route && s.route.path === '/:id' && s.route.methods.delete
  );
  const handler = deleteLayer.route.stack[deleteLayer.route.stack.length - 1].handle;

  // Case 1: Non-author rejected with 403
  pool.query = async () => ({
    rows: [{ id: 'fb-1', author_id: 'author-real', eval_status: 'draft' }],
  });

  let status1 = null;
  let json1 = null;
  await handler(
    { params: { id: 'fb-1' }, user: { id: 'author-impostor' } },
    {
      status(s) { status1 = s; return this; },
      json(d) { json1 = d; return this; },
    },
    () => {}
  );
  assert.equal(status1, 403);
  assert.match(json1.error, /own feedback/i);

  // Case 2: Window closed rejected with 403
  pool.query = async () => ({
    rows: [{ id: 'fb-1', author_id: 'author-real', eval_status: 'completed' }],
  });

  let status2 = null;
  let json2 = null;
  await handler(
    { params: { id: 'fb-1' }, user: { id: 'author-real' } },
    {
      status(s) { status2 = s; return this; },
      json(d) { json2 = d; return this; },
    },
    () => {}
  );
  assert.equal(status2, 403);
  assert.match(json2.error, /no longer accepting feedback/i);

  // Case 3: Window open succeeds
  let deleteCalled = false;
  pool.query = async (sql) => {
    if (/SELECT f\.\*/i.test(sql)) {
      return { rows: [{ id: 'fb-1', author_id: 'author-real', eval_status: 'review_meeting' }] };
    }
    if (/DELETE FROM feedback/i.test(sql)) {
      deleteCalled = true;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  };

  let json3 = null;
  await handler(
    { params: { id: 'fb-1' }, user: { id: 'author-real' } },
    {
      status(s) { return this; },
      json(d) { json3 = d; return this; },
    },
    () => {}
  );
  assert.equal(deleteCalled, true);
  assert.equal(json3.ok, true);

  pool.query = origQuery;
});
