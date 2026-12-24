"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { runWithLimit, chunk } = require("../src/utils/concurrency");
const { isPlainObject, deepFreeze } = require("../src/utils/object");
const { createLogger, SILENT_LOGGER } = require("../src/logger");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("runWithLimit", () => {
  it("keeps input order and never exceeds the limit", async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 7 }, (_, i) => async () => {
      peak = Math.max(peak, ++active);
      await delay(5);
      active--;
      return i;
    });
    assert.deepEqual(await runWithLimit(tasks, 3), [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(peak, 3);
  });

  it("stops starting tasks after the first failure", async () => {
    const started = [];
    const tasks = Array.from({ length: 5 }, (_, i) => async () => {
      started.push(i);
      if (i === 0) throw new Error("boom");
    });
    await assert.rejects(runWithLimit(tasks, 1), /boom/);
    assert.deepEqual(started, [0]);
  });

  it("handles no tasks", async () => {
    assert.deepEqual(await runWithLimit([], 3), []);
  });
});

describe("chunk", () => {
  it("splits into chunks of at most the given size", () => {
    assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.deepEqual(chunk([], 10), []);
  });
});

describe("object helpers", () => {
  it("isPlainObject accepts only object literals", () => {
    assert.ok(isPlainObject({}));
    for (const value of [null, [], new Map(), "x", Object.create(null)]) assert.ok(!isPlainObject(value));
  });

  it("deepFreeze freezes nested values", () => {
    const value = deepFreeze({ a: [{ b: 1 }] });
    assert.ok(Object.isFrozen(value.a[0]));
  });
});

describe("createLogger", () => {
  it("defaults to console, silences on false or null, fills missing levels", () => {
    assert.equal(createLogger(false), SILENT_LOGGER);
    assert.equal(createLogger(null), SILENT_LOGGER);
    const partial = createLogger({ info() {} });
    assert.doesNotThrow(() => partial.debug("x"));
    assert.equal(typeof createLogger(undefined).info, "function");
  });
});
