"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { run } = require("../src/cli");
const { createFakeClient, createFakeSecretsClient } = require("./helpers/fake-client");

const fixture = (name) => path.join(__dirname, "fixtures", name);

/** Run the CLI with a fake client, capturing output. */
async function cli(args, data, secrets = {}) {
  const out = [];
  const err = [];
  const code = await run(args, {
    client: createFakeClient(data),
    secretsClient: createFakeSecretsClient(secrets),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const goodData = {
  "/prod/shared/db-host": { Value: "db.internal" },
  "/prod/billing/max-retries": { Value: "3", DataType: "integer" },
};

describe("aws-params-secrets-loader check", () => {
  it("passes when every required parameter exists and is valid", async () => {
    const { code, out } = await cli(["check", "--env", "prod", "--mapping", fixture("parameters.cjs")], goodData);
    assert.equal(code, 0);
    assert.match(out, /✔ db-host +\/prod\/shared\/db-host +text/);
    assert.match(out, /✔ max-retries +\/prod\/billing\/max-retries +integer/);
    assert.match(out, /• timeout .* not in SSM, default used/);
    assert.match(out, /• beta .* not in SSM, not set/);
    assert.match(out, /✔ 4 parameter\(s\): 2 found, 1 using default, 1 not set/);
  });

  it("fails and lists every missing or invalid parameter, never values", async () => {
    const data = { "/prod/billing/max-retries": { Value: "secret-ish", DataType: "integer" } };
    const { code, out } = await cli(["check", "--env", "prod", "--mapping", fixture("parameters.cjs")], data);
    assert.equal(code, 1);
    assert.match(out, /✖ db-host .* NOT FOUND/);
    assert.match(out, /✖ max-retries .* INVALID integer: not a valid 32-bit integer/);
    assert.match(out, /2 problem\(s\)/);
    assert.ok(!out.includes("secret-ish"));
  });

  it("with --strict, also fails on parameters that aren't required but are not set", async () => {
    const { code, out } = await cli(
      ["check", "--env", "prod", "--mapping", fixture("parameters.cjs"), "--strict"],
      goodData
    );
    assert.equal(code, 1);
    assert.match(out, /✖ beta .* not in SSM, not set/);
    assert.match(out, /• timeout .* default used/);
    assert.match(out, /1 problem\(s\)/);
  });

  it("fails when the mapping's dataType differs from SSM's", async () => {
    const data = { ...goodData, "/prod/billing/max-retries": { Value: "3", DataType: "text" } };
    const { code, out } = await cli(["check", "--env", "prod", "--mapping", fixture("typed.cjs")], data);
    assert.equal(code, 1);
    assert.match(out, /✖ max-retries .* text, but the mapping says dataType "integer"/);
  });

  it("checks secrets, failing on missing, denied or invalid ones, never showing values", async () => {
    const args = ["check", "--env", "prod", "--mapping", fixture("secrets.cjs")];
    const bad = await cli(args, goodData, {
      "/prod/mysql/app": "hidden-value",
      "/prod/stripe": { ErrorCode: "AccessDeniedException", Message: "not authorized" },
    });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /✖ mysql-db +\/prod\/mysql\/app +INVALID json: /);
    assert.match(bad.out, /✖ stripe +\/prod\/stripe +SECRET UNAVAILABLE: AccessDeniedException: not authorized/);
    assert.match(bad.out, /✖ gone +\/prod\/gone +SECRET UNAVAILABLE: not found/);
    assert.match(bad.out, /3 problem\(s\)/);
    assert.ok(!bad.out.includes("hidden-value"));

    const good = await cli(args, goodData, { "/prod/mysql/app": "{}", "/prod/stripe": "x", "/prod/gone": "{}" });
    assert.equal(good.code, 0);
    assert.match(good.out, /✔ mysql-db .* secret, json/);
    assert.match(good.out, /✔ stripe .* secret, text/);
  });

  it("prints JSON with --json", async () => {
    const { code, out } = await cli(
      ["check", "--env", "prod", "--mapping", fixture("parameters.cjs"), "--json"],
      goodData
    );
    assert.equal(code, 0);
    const report = JSON.parse(out);
    assert.deepEqual(report[0], {
      shortName: "db-host",
      name: "/prod/shared/db-host",
      status: "found",
      dataType: "text",
    });
    assert.ok(!out.includes("db.internal"));
  });

  it("loads ES module and JSON mappings", async () => {
    for (const file of ["parameters.mjs", "parameters.json"]) {
      const { code } = await cli(["check", "--env", "prod", "--mapping", fixture(file)], goodData);
      assert.equal(code, 0, file);
    }
  });

  it("reports mapping errors with exit code 1", async () => {
    const { code, err } = await cli(["check", "--env", "bad/env", "--mapping", fixture("parameters.cjs")], goodData);
    assert.equal(code, 1);
    assert.match(err, /Invalid env/);
  });

  it("shows usage with exit code 2 for wrong arguments", async () => {
    for (const args of [
      [],
      ["check"],
      ["check", "--env", "prod"],
      ["deploy", "--env", "a", "--mapping", "b"],
      ["--nope"],
    ]) {
      const { code, err } = await cli(args, {});
      assert.equal(code, 2, JSON.stringify(args));
      assert.match(err, /Usage: aws-params-secrets-loader check/);
    }
  });

  it("shows help with exit code 0", async () => {
    const { code, out } = await cli(["--help"], {});
    assert.equal(code, 0);
    assert.match(out, /Usage:/);
  });

  it("runs as an executable", () => {
    const output = execFileSync(process.execPath, [path.join(__dirname, "..", "src", "cli.js"), "--help"], {
      encoding: "utf8",
    });
    assert.match(output, /Usage: aws-params-secrets-loader check/);
  });
});
