"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolveNames } = require("../src/mapping");
const { InvalidMappingError } = require("../src/errors");

describe("resolveNames", () => {
  it("builds the full SSM name for every group", () => {
    const names = resolveNames({
      env: "prod",
      mapping: { appPrefix: "web", shared: { a: "a" }, app: { b: "x/b" }, custom: { c: "tools/c", d: "/tools/d" } },
    });
    assert.deepEqual(Object.fromEntries([...names].map(([shortName, entry]) => [shortName, entry.name])), {
      a: "/prod/shared/a",
      b: "/prod/web/x/b",
      c: "/prod/tools/c",
      d: "/prod/tools/d",
    });
  });

  it("requires appPrefix only when app parameters exist", () => {
    assert.doesNotThrow(() => resolveNames({ env: "dev", mapping: { shared: { a: "a" } } }));
    assert.throws(() => resolveNames({ env: "dev", mapping: { app: { a: "a" } } }), /appPrefix/);
  });

  it("reports every problem at once, with the list on the error", () => {
    assert.throws(
      () =>
        resolveNames({
          env: "dev",
          mapping: { appPrefix: "a/b", shard: {}, shared: { x: "/abs", y: "bad name" }, app: { x: "ok" } },
        }),
      (error) => {
        assert.ok(error instanceof InvalidMappingError);
        assert.equal(error.code, "ERR_INVALID_MAPPING");
        assert.equal(error.problems.length, 5);
        for (const part of ['unknown key "shard"', "appPrefix", "must not start", "invalid SSM name", "used in both"]) {
          assert.ok(error.message.includes(part), `missing: ${part}\n${error.message}`);
        }
        return true;
      }
    );
  });

  it("accepts app-prefix, data-type and required-keys", () => {
    const mapping = {
      "app-prefix": "web",
      app: { port: { name: "port", "data-type": "integer" } },
      secrets: { db: { name: "db", "required-keys": ["host"] }, key: { name: "key", "data-type": "text" } },
    };
    const before = structuredClone(mapping);
    const names = resolveNames({ env: "dev", mapping });
    assert.equal(names.get("port").name, "/dev/web/port");
    assert.equal(names.get("port").dataType, "integer");
    assert.deepEqual(names.get("db").requiredKeys, ["host"]);
    assert.equal(names.get("key").dataType, "text");
    assert.deepEqual(mapping, before); // The app's own object isn't changed
  });

  it("rejects both spellings of one option", () => {
    const x = { name: "x", dataType: "json", "data-type": "text" };
    const s = { name: "s", requiredKeys: ["a"], "required-keys": ["b"] };
    const mapping = { appPrefix: "a", "app-prefix": "b", app: { x }, secrets: { s } };
    assert.throws(
      () => resolveNames({ env: "dev", mapping }),
      (error) => {
        assert.deepEqual(error.problems, [
          'has both "appPrefix" and "app-prefix": use one',
          'app: "x" has both "dataType" and "data-type": use one',
          'secrets: "s" has both "requiredKeys" and "required-keys": use one',
        ]);
        return true;
      }
    );
  });

  it("rejects a bad env or mapping type", () => {
    for (const env of ["", "a/b", "has space", undefined, 1]) {
      assert.throws(() => resolveNames({ env, mapping: { shared: { a: "a" } } }), TypeError);
    }
    for (const mapping of [null, [], "x"]) {
      assert.throws(() => resolveNames({ env: "dev", mapping }), TypeError);
    }
  });

  it("makes parameters optional unless marked required", () => {
    const names = resolveNames({
      env: "dev",
      mapping: {
        shared: { a: "a", b: { name: "b", required: true }, c: { name: "c", default: 30 }, d: { name: "d" } },
      },
    });
    const pick = (key) => {
      const { required, hasDefault, defaultValue } = names.get(key);
      return { required, hasDefault, defaultValue };
    };
    assert.deepEqual(pick("a"), { required: false, hasDefault: false, defaultValue: undefined });
    assert.deepEqual(pick("b"), { required: true, hasDefault: false, defaultValue: undefined });
    assert.deepEqual(pick("c"), { required: false, hasDefault: true, defaultValue: 30 });
    assert.deepEqual(pick("d"), { required: false, hasDefault: false, defaultValue: undefined });
    assert.equal(names.get("b").name, "/dev/shared/b");
  });

  it("rejects bad entry objects", () => {
    const fails = (entry, pattern) =>
      assert.throws(() => resolveNames({ env: "dev", mapping: { shared: { a: entry } } }), pattern);
    fails({ name: "a", requred: true }, /unknown option "requred"/);
    fails({ name: "a", optional: true }, /optional by default, mark required ones with "required: true"/);
    fails({ name: "a", required: "yes" }, /"required" must be true or false/);
    fails({ name: "a", default: undefined }, /"default" must not be undefined/);
    fails({ name: "a", default: 1, required: true }, /can't be both "required" and have a "default"/);
    fails({ required: true }, /invalid SSM name undefined/);
    fails(42, /invalid SSM name 42/);
  });

  it("enforces SSM name rules and limits", () => {
    const fails = (mapping, pattern) => assert.throws(() => resolveNames({ env: "dev", mapping }), pattern);
    fails({}, /at least one/);
    fails({ shared: [] }, /must be an object/);
    fails({ custom: { a: "x//y" } }, /"\/\/"/);
    fails({ custom: { a: "x/" } }, /end with "\/"/);
    fails({ shared: { " ": "a" } }, /empty short name/);
    fails({ custom: { a: Array.from({ length: 15 }, (_, i) => `l${i}`).join("/") } }, /deeper than 15/);
    fails({ custom: { a: "x".repeat(1010) } }, /longer than 1011/);
  });
});
