"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  createParameterStore,
  InvalidMappingError,
  InvalidValueError,
  ParametersNotFoundError,
  SecretsUnavailableError,
} = require("..");
const { resolveNames } = require("../src/mapping");
const { createFakeClient, createFakeSecretsClient } = require("./helpers/fake-client");

const MYSQL = "/dev/mysql/app";
const MYSQL_VALUE = Object.freeze({ host: "db.internal", username: "app", password: "s3cr3t", port: 3306 });
const mysqlMapping = Object.freeze({ secrets: { "mysql-db": { name: "mysql/app" } } });

/** A store reading secrets (and SSM parameters) from memory. */
function setup(secrets = { [MYSQL]: JSON.stringify(MYSQL_VALUE) }, { hooks, parameters = {}, ...options } = {}) {
  const client = createFakeClient(parameters);
  const secretsClient = createFakeSecretsClient(secrets, hooks);
  const store = createParameterStore({ client, secretsClient, logger: false, ...options });
  const load = (mapping = mysqlMapping, loadOptions = {}) =>
    store.load({ env: "dev", parameters: mapping, ...loadOptions });
  return { store, load, client, secretsClient, secrets };
}

describe("secrets mapping", () => {
  const resolve = (mapping) => resolveNames({ env: "dev", mapping });

  it("puts every secret under /<env>/ and makes it required", () => {
    const entry = resolve({ secrets: { a: { name: "mysql/app" }, b: "stripe" } });
    assert.equal(entry.get("a").name, "/dev/mysql/app");
    assert.equal(entry.get("b").name, "/dev/stripe");
    assert.equal(entry.get("b").required, true);
  });

  it("rejects a short name shared with any other group", () => {
    for (const group of ["shared", "app", "custom"]) {
      assert.throws(
        () => resolve({ appPrefix: "web", [group]: { a: "a" }, secrets: { a: "a" } }),
        (error) =>
          error instanceof InvalidMappingError && error.message.includes(`"a" is used in both ${group} and secrets`)
      );
    }
  });

  it("rejects options that make no sense for a secret", () => {
    const fails = (entry, pattern) => assert.throws(() => resolve({ secrets: { a: entry } }), pattern);
    fails({ name: "a", required: false }, /secrets are always required/);
    fails({ name: "a", default: 1 }, /secrets are always required/);
    fails({ name: "a", key: "password" }, /unknown option "key"/);
    fails({ name: "a", dataType: "integer" }, /unknown dataType "integer" \(expected one of: json, text\)/);
    fails({ name: "/dev/a" }, /must not start with "\/"/);
    fails({ name: "a//b" }, /"\/\/"/);
    fails({ name: "has space" }, /invalid secret name/);
    fails({ name: "x".repeat(520) }, /longer than 512/);
    assert.doesNotThrow(() => resolve({ secrets: { a: { name: "a", required: true } } }));
  });

  it("accepts the characters Secrets Manager allows", () => {
    assert.equal(resolve({ secrets: { a: "a_b+c=d.e@f-1" } }).get("a").name, "/dev/a_b+c=d.e@f-1");
  });
});

describe("loading secrets", () => {
  it("returns the whole JSON object, with its keys as stored, frozen", async () => {
    const { store, load } = setup();
    await load();
    const mysql = store.get("mysql-db").reveal();
    assert.deepEqual(mysql, MYSQL_VALUE);
    assert.ok(Object.isFrozen(mysql));
    assert.equal(String(store.get("mysql-db")), "****");
  });

  it("loads SSM parameters and secrets together, even under the same full name", async () => {
    const { store, load } = setup(undefined, { parameters: { [MYSQL]: { Value: "from ssm" } } });
    await load({ custom: { plain: "mysql/app" }, ...mysqlMapping });
    assert.equal(store.get("plain").reveal(), "from ssm");
    assert.equal(store.get("mysql-db").reveal().password, "s3cr3t");
  });

  it("returns text as it is with dataType text", async () => {
    const { store, load } = setup({ "/dev/stripe": "{not json" });
    await load({ secrets: { stripe: { name: "stripe", dataType: "text" } } });
    assert.equal(store.get("stripe").reveal(), "{not json");
  });

  it("fails on a value that isn't a JSON object, never showing it", async () => {
    for (const value of ["sk_live_1", '{"password":"sk_live_1"', "12345", '["sk_live_1"]', "null"]) {
      const { store, load } = setup({ [MYSQL]: value });
      await assert.rejects(load(), (error) => {
        assert.ok(error instanceof InvalidValueError);
        assert.match(error.message, /\/dev\/mysql\/app \(json\): .*dataType: "text"/);
        assert.ok(!error.message.includes(value));
        return true;
      });
      assert.equal(store.isLoaded(), false);
    }
  });

  it("lists every missing, denied or binary secret in one error", async () => {
    const { load } = setup({
      "/dev/denied": { ErrorCode: "AccessDeniedException", Message: "not authorized" },
      "/dev/binary": { SecretBinary: new Uint8Array([1]) },
      "/dev/dropped": { dropped: true },
      "/dev/good": "{}",
    });
    const names = ["missing", "denied", "binary", "dropped", "good"];
    await assert.rejects(load({ secrets: Object.fromEntries(names.map((name) => [name, name])) }), (error) => {
      assert.ok(error instanceof SecretsUnavailableError);
      assert.equal(error.code, "ERR_SECRETS_UNAVAILABLE");
      assert.deepEqual(
        error.failures.map((failure) => failure.name),
        ["/dev/missing", "/dev/denied", "/dev/binary", "/dev/dropped"]
      );
      assert.match(error.message, /\/dev\/missing: not found/);
      assert.match(error.message, /\/dev\/denied: AccessDeniedException: not authorized/);
      assert.match(error.message, /\/dev\/binary: .*binary/);
      assert.match(error.message, /\/dev\/dropped: not returned/);
      return true;
    });
  });

  it("passes through an error for the whole request", async () => {
    const hooks = {
      onSend: () => {
        throw Object.assign(new Error("no BatchGetSecretValue"), { name: "AccessDeniedException" });
      },
    };
    await assert.rejects(setup(undefined, { hooks }).load(), /no BatchGetSecretValue/);
  });

  it("requests 20 secrets at a time, each once", async () => {
    const names = Array.from({ length: 45 }, (_, i) => `s${i}`);
    const { load, client, secretsClient } = setup(Object.fromEntries(names.map((name) => [`/dev/${name}`, "{}"])));
    await load({ secrets: { ...Object.fromEntries(names.map((name) => [name, name])), again: "s0" } });
    assert.deepEqual(
      secretsClient.calls.map((call) => call.length),
      [20, 20, 5]
    );
    assert.equal(client.calls.length, 0);
  });

  it("follows NextToken when the response is split", async () => {
    const secrets = { "/dev/a": '{"n":1}', "/dev/b": '{"n":2}' };
    const { store, load } = setup(secrets, { hooks: { pageSize: 1 } });
    await load({ secrets: { a: "a", b: "b" } });
    assert.equal(store.get("b").reveal().n, 2);
  });

  it("doesn't call Secrets Manager without secrets in the mapping", async () => {
    const { load, secretsClient } = setup({}, { parameters: { "/dev/shared/a": { Value: "a" } } });
    await load({ shared: { a: "a" } });
    assert.equal(secretsClient.calls.length, 0);
  });
});

describe("refreshing secrets", () => {
  it("replaces the whole secret by name", async () => {
    const { store, load, client, secrets } = setup(undefined, { parameters: { "/dev/shared/a": { Value: "a" } } });
    await load({ shared: { a: "a" }, ...mysqlMapping });
    secrets[MYSQL] = JSON.stringify({ ...MYSQL_VALUE, username: "app2", password: "rotated" });
    await store.refresh("mysql-db");
    const { username, password } = store.get("mysql-db").reveal();
    assert.deepEqual({ username, password }, { username: "app2", password: "rotated" });
    assert.equal(client.calls.length, 1); // Only the first load asked SSM
  });

  it("keeps the current value when the secret is gone", async () => {
    const { store, load, secrets } = setup();
    await load();
    delete secrets[MYSQL];
    await assert.rejects(store.refresh("mysql-db"), SecretsUnavailableError);
    await assert.rejects(store.refresh(), SecretsUnavailableError);
    assert.equal(store.get("mysql-db").reveal().password, "s3cr3t");
  });
});

describe("overriding secrets", () => {
  it("replaces the whole secret without fetching it", async () => {
    const { store, load, secretsClient } = setup();
    await load(mysqlMapping, { overrides: { "mysql-db": { host: "localhost" } } });
    assert.deepEqual(store.get("mysql-db").reveal(), { host: "localhost" });
    assert.equal(secretsClient.calls.length, 0);
  });

  it("validates an override like the secret", async () => {
    await assert.rejects(setup().load(mysqlMapping, { overrides: { "mysql-db": "oops" } }), (error) => {
      assert.ok(error instanceof InvalidValueError);
      assert.match(error.message, /override from code/);
      return !error.message.includes("oops");
    });
  });

  it("works offline, where every secret needs an override", async () => {
    const { store, load, secretsClient } = setup();
    await assert.rejects(load(mysqlMapping, { offline: true }), /\/dev\/mysql\/app: offline, and no override/);
    await load(mysqlMapping, {
      offline: true,
      envOverrides: true,
      overrides: { "mysql-db": { host: "localhost" } },
    });
    assert.equal(store.get("mysql-db").reveal().host, "localhost");
    assert.equal(secretsClient.calls.length, 0);
  });
});

describe("SSM and secrets failing together", () => {
  it("still reports missing SSM parameters", async () => {
    const mapping = { shared: { a: { name: "a", required: true } }, ...mysqlMapping };
    await assert.rejects(setup().load(mapping), ParametersNotFoundError);
  });
});

describe("Secrets Manager SDK", () => {
  it("says what to install when it is missing", (t) => {
    const Module = require("node:module");
    const original = Module._load;
    t.mock.method(Module, "_load", function (request, ...rest) {
      if (request === "@aws-sdk/client-secrets-manager") {
        const error = new Error(`Cannot find module '${request}'`);
        error.code = "MODULE_NOT_FOUND";
        throw error;
      }
      return original.call(this, request, ...rest);
    });
    const { createSecretsClient } = require("../src/aws/client");
    assert.throws(() => createSecretsClient(), /npm install @aws-sdk\/client-secrets-manager/);
  });

  it("creates a client with the same defaults and config as SSM's", async () => {
    const { createSecretsClient } = require("../src/aws/client");
    const client = createSecretsClient({ region: "eu-west-1" });
    assert.equal(await client.config.region(), "eu-west-1");
    assert.equal(await client.config.maxAttempts(), 3);
  });
});
