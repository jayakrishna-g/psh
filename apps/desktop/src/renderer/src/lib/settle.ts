/**
 * The outcome of a call that may throw, as a value.
 *
 * Components and hooks use it in place of `try`: the React Compiler skips any
 * component with a `finally`, a `try` without `catch`, a `throw` inside `try`,
 * or a `?.`, `&&`, `??` or ternary inside `try`. Await `settle(...)`, run the
 * cleanup on the next line (as T3 Code does), then branch on `ok`.
 */
export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

export async function settle<T>(run: () => T | PromiseLike<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** `settle` for a synchronous call, such as `JSON.parse`. */
export function settleSync<T>(run: () => T): Settled<T> {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    return { ok: false, error };
  }
}
