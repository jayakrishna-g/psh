/**
 * Wall-clock budgets for tests that boot a real Runtime. Each boot imports the
 * whole server, so concurrent CI groups or a busy host slow it down without
 * any product fault. scripts/run-runtime-tests.mjs sets CAIRNLY_TEST_TIMEOUT_SCALE
 * for parallel runs (the Python lifecycle tests read the same variable in
 * runtime/tests/_deadlines.py). It only stretches deadlines: a passing
 * test still finishes as soon as its condition holds.
 */
const raw = process.env.CAIRNLY_TEST_TIMEOUT_SCALE;
const scale = raw ? Number(raw) : 1;
if (!(scale >= 1 && scale <= 10)) throw new Error(`CAIRNLY_TEST_TIMEOUT_SCALE must be from 1 to 10, got ${raw}`);

/** A test or wait deadline in milliseconds, stretched on loaded hosts. */
export const budget = (ms: number): number => Math.ceil(ms * scale);
