"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createParameterStore, InvalidValueError, UnknownParameterError } = require("..");
const { createClient, createSecretsClient } = require("../src/aws/client");
const { createFakeClient, createFakeSecretsClient } = require("./helpers/fake-client");

const mapping = Object.freeze({ shared: { host: "host", port: "port" }, secrets: { "mysql-db": "mysql/app" } });

/** A store over SSM and secret values the test can change. */
function setup(options = {}) {
  const parameters = { "/dev/shared/host": { Value: "db1" }, "/dev/shared/port": { Value: "1", DataType: "integer" } };
  const secrets = { "/dev/mysql/app": '{"host":"h","password":"p1"}' };
  const state = { fail: false };
  const client = createFakeClient(parameters, {
    onSend: () => {
      if (state.fail) throw new Error("network");
    },
  });
  const store = createParameterStore({
    client,
    secretsClient: createFakeSecretsClient(secrets),
    logger: false,
    ...options,
  });
  const load = (loadOptions = {}) => store.load({ env: "dev", parameters: mapping, ...loadOptions });
  return { store, load, parameters, secrets, state, client };
}

/** A server that accepts requests and never answers. */
async function silentServer(t) {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const awsConfig = (endpoint) => ({
  endpoint,
  region: "us-east-1",
  credentials: { accessKeyId: "x", secretAccessKey: "x" },
  maxAttempts: 1,
  requestHandler: { requestTimeout: 50 },
});

describe("AWS not answering", () => {
  it("fails a request that gets no answer in time, for both services", { timeout: 5_000 }, async (t) => {
    const endpoint = await silentServer(t);
    for (const parameters of [{ shared: { a: "a" } }, { secrets: { a: "a" } }]) {
      const store = createParameterStore({ logger: false, clientConfig: awsConfig(endpoint) });
      await assert.rejects(store.load({ env: "dev", parameters }), { name: "TimeoutError" });
    }
  });

  it("times out after 5 seconds per attempt by default", async () => {
    for (const client of [createClient({ region: "a" }), createSecretsClient({ region: "a" })]) {
      const config = await client.config.requestHandler.configProvider;
      assert.equal(config.requestTimeout, 5_000);
      assert.equal(config.connectionTimeout, 5_000);
      assert.equal(config.throwOnRequestTimeout, true);
    }
  });

  it("keeps a requestHandler instance as given", () => {
    const requestHandler = { handle() {}, metadata: {} };
    assert.equal(createClient({ region: "a", requestHandler }).config.requestHandler, requestHandler);
  });

  it("gives up after 30 seconds whatever the client does, so later refreshes still run", async (t) => {
    const { store, load, client, parameters } = setup();
    await load();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { send } = client;
    let signal;
    client.send = (command, options) => {
      signal = options.abortSignal;
      return new Promise(() => {});
    };
    const stuck = assert.rejects(store.refresh(), { name: "TimeoutError", message: /no answer from AWS within 30s/ });
    await new Promise(setImmediate);
    t.mock.timers.tick(30_000);
    await stuck;
    assert.equal(signal.aborted, true);
    client.send = send;
    parameters["/dev/shared/host"] = { Value: "db2" };
    await store.refresh();
    assert.equal(store.get("host").reveal(), "db2");
  });
});

describe("onChange", () => {
  it("gets the names that changed after a refresh, with the new values readable", async () => {
    const { store, load, parameters, secrets } = setup();
    const seen = [];
    await load({ onChange: (names) => seen.push([names, store.get("mysql-db").reveal().password]) });
    assert.deepEqual(seen, []); // Not for the first load
    await store.refresh();
    assert.deepEqual(seen, []); // Nothing changed
    secrets["/dev/mysql/app"] = '{"host":"h","password":"p2"}';
    parameters["/dev/shared/port"] = { Value: "2", DataType: "integer" };
    await store.refresh();
    assert.deepEqual(seen, [[["port", "mysql-db"], "p2"]]);
  });

  it("runs after a refresh by name, which waits for it", async () => {
    const { store, load, secrets } = setup();
    let rebuilt = false;
    await load({
      onChange: async () => {
        await new Promise(setImmediate);
        rebuilt = true;
      },
    });
    secrets["/dev/mysql/app"] = '{"password":"p2"}';
    await store.refresh("mysql-db");
    assert.equal(rebuilt, true);
  });

  it("reports a parameter that was removed or added", async () => {
    const { store, load, parameters } = setup();
    const seen = [];
    await load({ onChange: (names) => seen.push(names) });
    const saved = parameters["/dev/shared/host"];
    delete parameters["/dev/shared/host"];
    await store.refresh();
    parameters["/dev/shared/host"] = saved;
    await store.refresh();
    assert.deepEqual(seen, [["host"], ["host"]]);
  });

  it("logs an onChange failure without failing the refresh", async () => {
    const errors = [];
    const { store, load, parameters } = setup({ logger: { error: (line) => errors.push(line) } });
    await load({
      onChange: async () => {
        throw new Error("pool broke");
      },
    });
    parameters["/dev/shared/host"] = { Value: "db2" };
    await store.refresh();
    assert.equal(store.get("host").reveal(), "db2");
    assert.match(errors[0], /onChange failed: pool broke/);
  });

  it("can refresh again from inside, and a stuck one doesn't block later refreshes", { timeout: 5_000 }, async () => {
    const { store, load, parameters } = setup();
    let calls = 0;
    await load({
      onChange: async () => {
        calls++;
        if (calls === 1) await store.refresh();
        else await new Promise(() => {});
      },
    });
    parameters["/dev/shared/host"] = { Value: "db2" };
    await store.refresh();
    parameters["/dev/shared/host"] = { Value: "db3" };
    store.refresh();
    await new Promise(setImmediate);
    parameters["/dev/shared/host"] = { Value: "db4" };
    store.refresh();
    await new Promise(setImmediate);
    assert.equal(store.get("host").reveal(), "db4");
  });

  it("must be a function", async () => {
    await assert.rejects(setup().load({ onChange: "x" }), /onChange must be a function/);
  });
});

describe("AWS settings in load", () => {
  const parameters = { shared: { a: "a" } };

  it("accepts client and secretsClient", async () => {
    const store = createParameterStore({ logger: false });
    await store.load({
      env: "dev",
      parameters: { ...parameters, secrets: { s: "s" } },
      client: createFakeClient({ "/dev/shared/a": { Value: "x" } }),
      secretsClient: createFakeSecretsClient({ "/dev/s": "{}" }),
    });
    assert.equal(store.get("a").reveal(), "x");
  });

  it("accepts clientConfig, and uses the new settings when a failed load is retried", { timeout: 5_000 }, async (t) => {
    const store = createParameterStore({ logger: false });
    const clientConfig = awsConfig(await silentServer(t));
    await assert.rejects(store.load({ env: "dev", parameters, clientConfig }), { name: "TimeoutError" });
    await store.load({ env: "dev", parameters, client: createFakeClient({ "/dev/shared/a": { Value: "x" } }) });
    assert.equal(store.get("a").reveal(), "x");
  });

  it("rejects settings given twice or in conflict", async () => {
    const client = createFakeClient({});
    await assert.rejects(setup().load({ clientConfig: {} }), /already set in createParameterStore/);
    await assert.rejects(
      createParameterStore({ logger: false }).load({ env: "dev", parameters, client, clientConfig: {} }),
      /either client or clientConfig/
    );
  });
});

describe("requiredKeys", () => {
  const withKeys = (requiredKeys, extra) => ({ secrets: { db: { name: "mysql/app", requiredKeys, ...extra } } });

  it("passes when every key is there", async () => {
    const { store, load } = setup();
    await load({ parameters: withKeys(["host", "password"]) });
    assert.equal(store.get("db").reveal().password, "p1");
  });

  it("fails the load naming the missing keys, never values", async () => {
    const { load, secrets } = setup();
    secrets["/dev/mysql/app"] = '{"host":"hidden","port":null}';
    await assert.rejects(load({ parameters: withKeys(["host", "port", "toString"]) }), (error) => {
      assert.ok(error instanceof InvalidValueError);
      assert.match(error.message, /missing required key\(s\): port, toString/);
      return !error.message.includes("hidden");
    });
  });

  it("checks overrides too", async () => {
    await assert.rejects(
      setup().load({ parameters: withKeys(["host"]), overrides: { db: {} } }),
      /missing required key\(s\): host \(override from code\)/
    );
  });

  it("must be a list of names, for a JSON secret", async () => {
    for (const bad of [[], "host", [1], [""]]) {
      await assert.rejects(setup().load({ parameters: withKeys(bad) }), /"requiredKeys" must be a non-empty array/);
    }
    await assert.rejects(setup().load({ parameters: withKeys(["a"], { dataType: "text" }) }), /only.*JSON/);
  });
});

describe("refreshStatus", () => {
  const empty = { lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0, lastError: null };

  it("tracks the load and full refreshes", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
    const { store, load, state } = setup();
    assert.deepEqual(store.refreshStatus(), empty);
    await load();
    assert.deepEqual(store.refreshStatus(), { ...empty, lastSuccessAt: new Date(1_000) });

    state.fail = true;
    t.mock.timers.setTime(2_000);
    await assert.rejects(store.refresh());
    await assert.rejects(store.refresh());
    assert.deepEqual(store.refreshStatus(), {
      lastSuccessAt: new Date(1_000),
      lastFailureAt: new Date(2_000),
      consecutiveFailures: 2,
      lastError: "network",
    });

    state.fail = false;
    t.mock.timers.setTime(3_000);
    await store.refresh();
    assert.deepEqual(store.refreshStatus(), {
      lastSuccessAt: new Date(3_000),
      lastFailureAt: new Date(2_000),
      consecutiveFailures: 0,
      lastError: null,
    });
    store.clear();
    assert.deepEqual(store.refreshStatus(), empty);
  });

  it("counts a failed load, and ignores refreshes by name", async () => {
    const { store, load, state } = setup();
    state.fail = true;
    await assert.rejects(load());
    assert.equal(store.refreshStatus().consecutiveFailures, 1);
    state.fail = false;
    await load();
    state.fail = true;
    await assert.rejects(store.refresh("host"));
    await assert.rejects(store.refresh("nope"), UnknownParameterError);
    assert.equal(store.refreshStatus().consecutiveFailures, 0);
  });
});

describe("refreshInterval too large for a Node timer", () => {
  it("is rejected before calling AWS, instead of refreshing every millisecond", async () => {
    const { store, load, client } = setup();
    await assert.rejects(load({ refreshInterval: 30 * 24 * 60 * 60 * 1000 }), /refreshInterval .*at most 2147483647/);
    await assert.rejects(load({ refreshInterval: 2_147_483_648 }), TypeError);
    assert.equal(client.calls.length, 0);
    await load({ refreshInterval: 2_147_483_647 });
    store.stop();
  });
});

describe("a logger that fails", () => {
  const fails = () => {
    throw new Error("disk full");
  };
  const rejects = async () => fails();

  for (const [kind, log] of Object.entries({ throws: fails, rejects })) {
    it(`doesn't fail a load or refresh when it ${kind}`, async () => {
      const { store, load, parameters } = setup({ logger: { debug: log, info: log, warn: log, error: log } });
      await load({ overrides: { port: 2 }, onChange: fails });
      parameters["/dev/shared/host"] = { Value: "db2" };
      await store.refresh();
      await new Promise(setImmediate); // An unhandled rejection would fail this test
      assert.equal(store.get("host").reveal(), "db2");
      assert.equal(store.refreshStatus().consecutiveFailures, 0);
    });
  }
});
