"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { convertValue, convertAll } = require("../src/convert");
const { InvalidValueError } = require("../src/errors");

describe("convertValue", () => {
  it("converts booleans", () => {
    for (const value of ["true", "True", "TRUE", "1"]) assert.equal(convertValue(value, "boolean"), true);
    for (const value of ["false", "False", "FALSE", "0"]) assert.equal(convertValue(value, "boolean"), false);
    assert.throws(() => convertValue("yes", "boolean"), /not a valid boolean/);
    assert.throws(() => convertValue("constructor", "boolean"), /not a valid boolean/);
  });

  it("converts signed 32-bit integers", () => {
    assert.equal(convertValue("-42", "integer"), -42);
    assert.equal(convertValue("2147483647", "integer"), 2147483647);
    for (const value of ["01", "+1", "1.0", "2147483648", "-2147483649", ""]) {
      assert.throws(() => convertValue(value, "integer"), /32-bit integer/, value);
    }
  });

  it("converts finite floats", () => {
    assert.equal(convertValue("1.5", "float"), 1.5);
    assert.equal(convertValue("1e3", "float"), 1000);
    for (const value of ["", " ", "Infinity", "abc"]) assert.throws(() => convertValue(value, "float"), /float/);
  });

  it("parses and deep-freezes JSON", () => {
    const parsed = convertValue('{"a":{"b":[1]}}', "json");
    assert.deepEqual(parsed, { a: { b: [1] } });
    assert.ok(Object.isFrozen(parsed.a.b));
    assert.throws(
      () => convertValue("{secret", "json"),
      (error) => !error.message.includes("secret")
    );
  });

  it("keeps every other data type as the original string", () => {
    for (const dataType of ["text", "jsonc", "binary", "aws:account:id", "url", undefined, "future-type"]) {
      assert.equal(convertValue("0011", dataType), "0011");
    }
  });
});

describe("convertAll", () => {
  it("lists every failure and never the value", () => {
    const input = new Map([
      ["/a", { Value: "yes-secret", DataType: "boolean" }],
      ["/b", { Value: "01", DataType: "integer" }],
      ["/c", { Value: "{secret", DataType: "json" }],
      ["/ok", { Value: "fine", DataType: "text" }],
    ]);
    assert.throws(
      () => convertAll(input),
      (error) => {
        assert.ok(error instanceof InvalidValueError);
        assert.equal(error.code, "ERR_INVALID_VALUE");
        assert.deepEqual(
          error.failures.map((failure) => failure.name),
          ["/a", "/b", "/c"]
        );
        assert.ok(!error.message.includes("secret"));
        assert.ok(!JSON.stringify(error.failures).includes("secret"));
        return true;
      }
    );
  });
});
