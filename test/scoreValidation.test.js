import test from 'node:test';
import assert from 'node:assert/strict';
import router from '../src/routes/evaluations.js';

const { validateScorePatch } = router;

test('validateScorePatch accepts valid 1..5 scores and null/undefined', () => {
  assert.equal(
    validateScorePatch(
      {
        B: { attendance: { staff: 4, supervisor: 3.5 } },
        D: { time_management: { staff: 1 } },
        E: { integrity: { agreed: 5, staff: null } },
      },
      [{ id: 'g1', staff: 4.5, supervisor: undefined }]
    ),
    null
  );
});

test('validateScorePatch rejects scores < 1, > 5, NaN, or non-number', () => {
  assert.match(
    validateScorePatch({ B: { attendance: { staff: 0 } } }),
    /Invalid score for B\.attendance\.staff/
  );
  assert.match(
    validateScorePatch({ D: { time_management: { supervisor: 5.5 } } }),
    /Invalid score for D\.time_management\.supervisor/
  );
  assert.match(
    validateScorePatch({ E: { integrity: { staff: Number.NaN } } }),
    /Invalid score for E\.integrity\.staff/
  );
  assert.match(
    validateScorePatch({ B: { attendance: { staff: '4' } } }),
    /Invalid score for B\.attendance\.staff/
  );
  assert.match(
    validateScorePatch(undefined, [{ id: 'g1', staff: 6 }]),
    /Invalid goal score for g1\.staff/
  );
});
