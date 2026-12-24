"use strict";

/**
 * Concurrency helpers.
 * @module utils/concurrency
 */

/**
 * Run async tasks with at most `limit` in flight. Results keep the input order.
 * After the first failure no new task starts, and the returned promise rejects with that error.
 * @template T
 * @param {Array<() => Promise<T>>} tasks
 * @param {number} limit Positive integer.
 * @returns {Promise<T[]>}
 */
async function runWithLimit(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  let failed = false;

  async function worker() {
    while (!failed && next < tasks.length) {
      const index = next++;
      try {
        results[index] = await tasks[index]();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/**
 * Split `items` into consecutive chunks of at most `size`.
 * @template T
 * @param {T[]} items
 * @param {number} size Positive integer.
 * @returns {T[][]}
 */
function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

module.exports = { runWithLimit, chunk };
