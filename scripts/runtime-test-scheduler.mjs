/** Run test groups concurrently without exceeding a shared CPU budget. */

/**
 * Starts groups in the given order while their combined cost fits `jobs`,
 * back-filling smaller groups around a large one that has to wait. A group
 * costing more than the whole budget runs once nothing else is running.
 * `run` must settle without rejecting; it owns its group's failure reporting.
 * After `signal` aborts, groups not yet started are skipped and the running
 * ones are awaited.
 */
export async function runWithinBudget(groups, { jobs, cost, run, signal }) {
  const pending = [...groups];
  const running = new Map();
  let used = 0;
  while (pending.length || running.size) {
    for (let index = 0; index < pending.length && !signal?.aborted;) {
      const group = pending[index];
      const price = Math.min(jobs, cost(group));
      if (running.size && used + price > jobs) { index += 1; continue; }
      pending.splice(index, 1);
      used += price;
      running.set(group, { price, done: run(group).then(() => group) });
    }
    if (!running.size) break;
    const finished = await Promise.race([...running.values()].map(({ done }) => done));
    used -= running.get(finished).price;
    running.delete(finished);
  }
}
