"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const util = require("node:util");
const { Secret } = require("../src/secret");

describe("Secret", () => {
  const secret = new Secret("hunter2");

  it("masks the value when printed, interpolated or serialized", () => {
    assert.equal(`${secret}`, "****");
    assert.equal(String(secret), "****");
    assert.equal(JSON.stringify({ secret }), '{"secret":"****"}');
    assert.equal(util.inspect(secret), "Secret(****)");
    assert.ok(!util.inspect({ nested: { secret } }, { depth: 5 }).includes("hunter2"));
  });

  it("stays masked when its holder is copied", () => {
    assert.ok(!JSON.stringify({ ...{ secret } }).includes("hunter2"));
    assert.deepEqual(Object.keys(secret), []);
  });

  it("returns the value from reveal() and is frozen", () => {
    assert.equal(secret.reveal(), "hunter2");
    assert.ok(Object.isFrozen(secret));
  });
});
