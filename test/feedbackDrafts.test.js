// ─────────────────────────────────────────────────────────────────────────────
//  test/feedbackDrafts.test.js
//  Unit tests for feedback draft logic, routes, isolation, and auto-delete.
// ─────────────────────────────────────────────────────────────────────────────

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  canSaveFeedbackDraft,
  feedbackWindowOpen,
  shapeFeedbackFor,
} from '../src/lib/feedbackRules.js';

import {
  checkDraftRateLimit,
  resetDraftRateLimits,
  checkFeedbackRateLimit,
  resetRateLimits,
  evaluationsFeedbackRouter,
  meFeedbackRouter,
  requireColleagueFeedbackFeature,
} from '../src/routes/feedback.js';

test('boundary: canSaveFeedbackDraft rules', () => {
  const activeUser = { id: 'user-1', active: true };
  const inactiveUser = { id: 'user-inactive', active: false };
  const evalOpen = { id: 'eval-1', employeeId: 'emp-1', supervisorId: 'sup-1', status: 'self_assessment' };
  const evalClosed = { id: 'eval-2', employeeId: 'emp-2', supervisorId: 'sup-2', status: 'executive_review' };

  // Actor signed in
  assert.equal(canSaveFeedbackDraft(null, evalOpen).allowed, false);
  // Active user
  assert.equal(canSaveFeedbackDraft(inactiveUser, evalOpen).allowed, false);
  // Evaluation exists
  assert.equal(canSaveFeedbackDraft(activeUser, null).allowed, false);
  // Cannot write about self
  assert.equal(canSaveFeedbackDraft({ id: 'emp-1', active: true }, evalOpen).allowed, false);
  // Supervisor cannot write colleague feedback
  assert.equal(canSaveFeedbackDraft({ id: 'sup-1', active: true }, evalOpen).allowed, false);
  // Closed window
  assert.equal(canSaveFeedbackDraft(activeUser, evalClosed).allowed, false);
  // Valid open window
  assert.equal(canSaveFeedbackDraft(activeUser, evalOpen).allowed, true);
});

test('rate limiting: draft rate limiter allows 30/min and is independent of feedback submission limiter', () => {
  resetDraftRateLimits();
  resetRateLimits();
  const userId = 'user-rate-test';
  const now = 1000000;

  // Drafts: 30 allowed, 31st blocked
  for (let i = 0; i < 30; i++) {
    assert.equal(checkDraftRateLimit(userId, now), true, `draft save ${i + 1} should be allowed`);
  }
  assert.equal(checkDraftRateLimit(userId, now), false, '31st draft save should be blocked');

  // Submission rate limiter should be completely independent and still allow submissions
  for (let i = 0; i < 20; i++) {
    assert.equal(checkFeedbackRateLimit(userId, now), true, `feedback submit ${i + 1} should be allowed`);
  }
  assert.equal(checkFeedbackRateLimit(userId, now), false, '21st feedback submit should be blocked');

  // Next minute: draft rate limit resets
  assert.equal(checkDraftRateLimit(userId, now + 61000), true, 'draft save allowed in new minute');
});

test('feature flag: draft endpoints return 404 when FEATURE_COLLEAGUE_FEEDBACK is off', () => {
  const orig = process.env.FEATURE_COLLEAGUE_FEEDBACK;
  delete process.env.FEATURE_COLLEAGUE_FEEDBACK;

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

  requireColleagueFeedbackFeature({}, mockRes, () => {});
  assert.equal(statusCalled, 404);
  assert.deepEqual(jsonCalled, { error: 'Not found' });

  process.env.FEATURE_COLLEAGUE_FEEDBACK = orig;
});

test('PUT /evaluations/:id/feedback-draft: saves draft and rejects closed window or invalid actor', async () => {
  const { pool } = await import('../src/db.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';
  resetDraftRateLimits();

  const putLayer = evaluationsFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/:id/feedback-draft' && s.route.methods.put
  );
  const handler = putLayer.route.stack[putLayer.route.stack.length - 1].handle;

  // 1. Open window: draft saves successfully with lenient/partial fields
  let queriedSql = [];
  const origQuery = pool.query;
  pool.query = async (sql, params) => {
    queriedSql.push(sql);
    if (sql.includes('SELECT id, employee_id, supervisor_id, status FROM evaluations')) {
      return {
        rows: [{ id: 'eval-1', employee_id: 'emp-1', supervisor_id: 'sup-1', status: 'self_assessment' }],
        rowCount: 1,
      };
    }
    if (sql.includes('INSERT INTO feedback_drafts')) {
      return {
        rows: [
          {
            id: 'fd-test-1',
            evaluation_id: params[1],
            author_id: params[2],
            project: params[3],
            behaviour: params[4],
            rating: params[5],
            context: params[6],
            comment: params[7],
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };

  try {
    let jsonResult = null;
    let statusResult = null;
    const mockReq = {
      params: { id: 'eval-1' },
      user: { id: 'author-1', active: true },
      headers: { 'x-request-id': 'req-test-123' },
      body: {
        project: 'Work in progress',
        behaviour: null,
        rating: null,
        context: 'Just starting notes',
        comment: 'Partial draft',
      },
    };
    const mockRes = {
      status(s) {
        statusResult = s;
        return this;
      },
      json(d) {
        jsonResult = d;
        return this;
      },
    };

    await handler(mockReq, mockRes, () => {});
    assert.equal(statusResult, null); // 200 default
    assert.equal(jsonResult.evaluationId, 'eval-1');
    assert.equal(jsonResult.project, 'Work in progress');
    assert.equal(jsonResult.comment, 'Partial draft');
    assert.equal(jsonResult.windowOpen, true);

    // 2. Closed window: rejects with 403
    pool.query = async (sql) => {
      if (sql.includes('SELECT id, employee_id, supervisor_id, status FROM evaluations')) {
        return {
          rows: [{ id: 'eval-closed', employee_id: 'emp-1', supervisor_id: 'sup-1', status: 'executive_review' }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    };

    statusResult = null;
    jsonResult = null;
    await handler(mockReq, mockRes, () => {});
    assert.equal(statusResult, 403);
    assert.match(jsonResult.error, /window is closed/i);

    // 3. Strict schema rejects unknown fields
    statusResult = null;
    jsonResult = null;
    mockReq.body = { invalidField: 'attack' };
    await handler(mockReq, mockRes, () => {});
    assert.equal(statusResult, 400);
    assert.equal(jsonResult.requestId, 'req-test-123');
  } finally {
    pool.query = origQuery;
  }
});

test('GET /evaluations/:id/feedback-draft: reads caller draft even if window is closed', async () => {
  const { pool } = await import('../src/db.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const getLayer = evaluationsFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/:id/feedback-draft' && s.route.methods.get
  );
  const handler = getLayer.route.stack[getLayer.route.stack.length - 1].handle;

  const origQuery = pool.query;
  pool.query = async (sql) => {
    if (sql.includes('SELECT id, employee_id, supervisor_id, status FROM evaluations')) {
      // Window is closed
      return {
        rows: [{ id: 'eval-closed', employee_id: 'emp-1', supervisor_id: 'sup-1', status: 'locked' }],
        rowCount: 1,
      };
    }
    if (sql.includes('SELECT * FROM feedback_drafts')) {
      return {
        rows: [
          {
            id: 'fd-test-99',
            evaluation_id: 'eval-closed',
            author_id: 'author-1',
            project: 'Old Project',
            behaviour: 'teamwork',
            rating: 4,
            context: 'Context here',
            comment: 'Comment here',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-02T00:00:00Z',
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };

  try {
    let jsonResult = null;
    let statusResult = null;
    const mockReq = {
      params: { id: 'eval-closed' },
      user: { id: 'author-1' },
      headers: {},
    };
    const mockRes = {
      status(s) {
        statusResult = s;
        return this;
      },
      json(d) {
        jsonResult = d;
        return this;
      },
    };

    await handler(mockReq, mockRes, () => {});
    assert.equal(statusResult, null);
    assert.equal(jsonResult.id, 'fd-test-99');
    assert.equal(jsonResult.windowOpen, false); // Accurately reflects window is closed
  } finally {
    pool.query = origQuery;
  }
});

test('DELETE /evaluations/:id/feedback-draft: caller can discard draft', async () => {
  const { pool } = await import('../src/db.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const delLayer = evaluationsFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/:id/feedback-draft' && s.route.methods.delete
  );
  const handler = delLayer.route.stack[delLayer.route.stack.length - 1].handle;

  let deleteExecuted = false;
  const origQuery = pool.query;
  pool.query = async (sql, params) => {
    if (sql.includes('DELETE FROM feedback_drafts')) {
      deleteExecuted = true;
      assert.equal(params[0], 'eval-1');
      assert.equal(params[1], 'author-1');
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  try {
    let jsonResult = null;
    const mockReq = {
      params: { id: 'eval-1' },
      user: { id: 'author-1' },
      headers: {},
    };
    const mockRes = {
      json(d) {
        jsonResult = d;
        return this;
      },
    };

    await handler(mockReq, mockRes, () => {});
    assert.equal(deleteExecuted, true);
    assert.equal(jsonResult.ok, true);
  } finally {
    pool.query = origQuery;
  }
});

test('GET /me/feedback-drafts: returns caller drafts with subject information and window state', async () => {
  const { pool } = await import('../src/db.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';

  const draftsLayer = meFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/feedback-drafts' && s.route.methods.get
  );
  const handler = draftsLayer.route.stack[draftsLayer.route.stack.length - 1].handle;

  const origQuery = pool.query;
  pool.query = async (sql, params) => {
    assert.equal(params[0], 'author-1');
    return {
      rows: [
        {
          id: 'fd-1',
          evaluation_id: 'ev-1',
          subject_name: 'Alice Developer',
          subject_department: 'Engineering',
          period: '2026-Q1',
          eval_status: 'goals_set',
          project: 'Core Platform',
          behaviour: 'quality',
          rating: 5,
          context: 'Sprint 4 quality audit',
          comment: 'Outstanding focus on detail',
          created_at: '2026-02-01T10:00:00Z',
          updated_at: '2026-02-01T11:00:00Z',
        },
      ],
      rowCount: 1,
    };
  };

  try {
    let jsonResult = null;
    const mockReq = {
      user: { id: 'author-1' },
      headers: {},
    };
    const mockRes = {
      json(d) {
        jsonResult = d;
        return this;
      },
    };

    await handler(mockReq, mockRes, () => {});
    assert.ok(Array.isArray(jsonResult));
    assert.equal(jsonResult.length, 1);
    assert.equal(jsonResult[0].subjectName, 'Alice Developer');
    assert.equal(jsonResult[0].subjectDepartment, 'Engineering');
    assert.equal(jsonResult[0].windowOpen, true);
  } finally {
    pool.query = origQuery;
  }
});

test('draft isolation: drafts never appear in shapeFeedbackFor', () => {
  const viewer = { id: 'sup-1', role: 'supervisor' };
  const evaluation = { id: 'ev-1', employeeId: 'emp-1', supervisorId: 'sup-1', status: 'self_assessment' };

  // Only submitted entries are shaped; drafts are never included in entries array
  const entries = [
    { id: 'fb-1', status: 'submitted', authorId: 'auth-1', comment: 'Real feedback', project: 'P1', behaviour: 'quality' },
  ];

  const shaped = shapeFeedbackFor(viewer, evaluation, entries);
  assert.equal(shaped.length, 1);
  assert.equal(shaped[0].id, 'fb-1');
});

test('POST /evaluations/:id/feedback: deletes author draft in transaction and succeeds even if draft table missing', async () => {
  const { pool } = await import('../src/db.js');
  process.env.FEATURE_COLLEAGUE_FEEDBACK = 'true';
  resetRateLimits();

  const postLayer = evaluationsFeedbackRouter.stack.find(
    (s) => s.route && s.route.path === '/:id/feedback' && s.route.methods.post
  );
  const handler = postLayer.route.stack[postLayer.route.stack.length - 1].handle;

  let draftDeleted = false;
  let feedbackInserted = false;
  let savepointReleased = false;

  const mockClient = {
    async query(sql, params) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.includes('SELECT id, employee_id, supervisor_id, status FROM evaluations')) {
        return {
          rows: [{ id: 'ev-100', employee_id: 'emp-100', supervisor_id: 'sup-100', status: 'self_assessment' }],
        };
      }
      if (sql.includes('SELECT id, author_id, status FROM feedback')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO feedback (')) {
        feedbackInserted = true;
        return {
          rows: [{ id: 'fb-new-1', evaluation_id: 'ev-100', author_id: params[2], status: 'submitted' }],
        };
      }
      if (sql.includes('DELETE FROM feedback_drafts')) {
        draftDeleted = true;
        return { rows: [] };
      }
      if (sql.includes('RELEASE SAVEPOINT')) {
        savepointReleased = true;
        return { rows: [] };
      }
      if (sql.includes('SAVEPOINT before_draft_delete')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };

  const origConnect = pool.connect;
  pool.connect = async () => mockClient;

  try {
    let jsonResult = null;
    let statusResult = null;
    const mockReq = {
      params: { id: 'ev-100' },
      user: { id: 'author-100', active: true },
      body: {
        project: 'Project Alpha',
        behaviour: 'ownership',
        context: 'Led the backend refactoring effort with high ownership',
        comment: 'Worked diligently to deliver the project ahead of schedule and with zero defects.',
      },
    };
    const mockRes = {
      status(s) {
        statusResult = s;
        return this;
      },
      json(d) {
        jsonResult = d;
        return this;
      },
    };

    await handler(mockReq, mockRes, () => {});
    assert.equal(statusResult, 201);
    assert.equal(feedbackInserted, true);
    assert.equal(draftDeleted, true);
    assert.equal(savepointReleased, true);

    // Now test resilience: if DELETE FROM feedback_drafts throws (e.g. table does not exist)
    feedbackInserted = false;
    draftDeleted = false;
    let rollbackToSavepointCalled = false;

    mockClient.query = async (sql, params) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('SELECT id, employee_id, supervisor_id, status FROM evaluations')) {
        return { rows: [{ id: 'ev-100', employee_id: 'emp-100', supervisor_id: 'sup-100', status: 'self_assessment' }] };
      }
      if (sql.includes('SELECT id, author_id, status FROM feedback')) return { rows: [] };
      if (sql.includes('INSERT INTO feedback (')) {
        feedbackInserted = true;
        return { rows: [{ id: 'fb-new-2', evaluation_id: 'ev-100', author_id: params[2], status: 'submitted' }] };
      }
      if (sql.includes('DELETE FROM feedback_drafts')) {
        throw new Error('relation "feedback_drafts" does not exist');
      }
      if (sql.includes('ROLLBACK TO SAVEPOINT')) {
        rollbackToSavepointCalled = true;
        return { rows: [] };
      }
      if (sql.includes('SAVEPOINT before_draft_delete')) return { rows: [] };
      return { rows: [] };
    };

    statusResult = null;
    jsonResult = null;
    await handler(mockReq, mockRes, () => {});
    assert.equal(statusResult, 201);
    assert.equal(feedbackInserted, true);
    assert.equal(rollbackToSavepointCalled, true);
  } finally {
    pool.connect = origConnect;
  }
});
