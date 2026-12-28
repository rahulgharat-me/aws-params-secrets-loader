"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  createParameterStore,
  InvalidValueError,
  LoadConflictError,
  NotLoadedError,
  ParametersNotFoundError,
  UnknownParameterError,
} = require("..");
const { createFakeClient, mapping, data } = require("./helpers/fake-client");

const newStore = (client = createFakeClient(data), options = {}) =>
  createParameterStore({ client, logger: false, ...options });
const load = (store, overrides = {}) => store.load({ env: "dev", parameters: mapping, ...overrides });

describe("createParameterStore", () => {
  it("validates its options", () => {
    assert.throws(() => createParameterStore({ maxConcurrency: 0 }), /maxConcurrency/);
    assert.throws(() => createParameterStore({ maxConcurrency: 1.5 }), /maxConcurrency/);
    assert.throws(() => createParameterStore({ client: {}, clientConfig: {} }), /either client or clientConfig/);
  });

  it("returns a frozen store", () => {
    assert.ok(Object.isFrozen(newStore()));
  });
});

describe("store.load", () => {
  it("loads, converts and resolves every group", async () => {
    const store = newStore();
    await load(store);
    assert.equal(store.get("db-host").reveal(), "db.internal");
    assert.equal(store.get("max-retries").reveal(), 3);
    assert.deepEqual(store.get("flags").reveal(), { beta: true });
    assert.ok(Object.isFrozen(store.get("flags").reveal()));
    assert.equal(store.get("addons-key").reveal(), "s3cr3t");
    assert.deepEqual(store.keys().sort(), ["addons-key", "db-host", "flags", "max-retries"]);
  });

  it("fetches once when called concurrently or again", async () => {
    const client = createFakeClient(data);
    const store = newStore(client);
    await Promise.all([load(store), load(store)]);
    await load(store);
    assert.equal(client.calls.length, 1);
  });

  it("rejects a second load with another env or mapping", async () => {
    const store = newStore();
    await load(store);
    await assert.rejects(load(store, { env: "prod" }), LoadConflictError);
    await assert.rejects(load(store, { env: "prod" }), /already loaded for env "dev", not "prod"/);
    await assert.rejects(load(store, { parameters: { ...mapping } }), /different mapping/);
  });

  it("forgets a failed load so it can be retried", async () => {
    let fail = true;
    const client = createFakeClient(data, {
      onSend: () => {
        if (fail) throw new Error("network");
      },
    });
    const store = newStore(client);
    await assert.rejects(load(store), /network/);
    assert.equal(store.isLoaded(), false);
    fail = false;
    await load(store);
    assert.equal(store.get("db-host").reveal(), "db.internal");
  });

  it("lists every missing parameter", async () => {
    const store = newStore(createFakeClient({}));
    await assert.rejects(load(store), (error) => {
      assert.ok(error instanceof ParametersNotFoundError);
      assert.equal(error.code, "ERR_PARAMETERS_NOT_FOUND");
      assert.deepEqual(error.names.sort(), Object.keys(data).sort());
      return true;
    });
  });

  it("batches by 10 and fetches an SSM name shared by two short names once", async () => {
    const shared = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, `p${i}`]));
    shared.alias = "p0";
    const all = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`/dev/shared/p${i}`, { Value: `v${i}` }]));
    const client = createFakeClient(all);
    const store = newStore(client);
    await store.load({ env: "dev", parameters: { shared } });
    assert.deepEqual(
      client.calls.map((names) => names.length),
      [10, 10, 5]
    );
    assert.equal(store.get("alias").reveal(), "v0");
  });

  it("respects maxConcurrency", async () => {
    let active = 0;
    let peak = 0;
    const shared = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`p${i}`, `p${i}`]));
    const all = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`/dev/shared/p${i}`, { Value: "v" }]));
    const client = createFakeClient(all, {
      onSend: async () => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
      },
    });
    await newStore(client, { maxConcurrency: 2 }).load({ env: "dev", parameters: { shared } });
    assert.equal(peak, 2);
  });
});

describe("store.get / has / keys / clear", () => {
  it("throws NotLoadedError before loading", () => {
    const store = newStore();
    for (const read of [() => store.get("db-host"), () => store.has("db-host"), () => store.keys()]) {
      assert.throws(read, NotLoadedError);
    }
    assert.equal(store.isLoaded(), false);
  });

  it("throws UnknownParameterError on an unmapped name", async () => {
    const store = newStore();
    await load(store);
    assert.throws(() => store.get("typo"), UnknownParameterError);
    assert.throws(() => store.get("typo"), /Unknown parameter "typo"/);
    assert.equal(store.has("typo"), false);
    assert.equal(store.has("db-host"), true);
  });

  it("clear allows loading again with any mapping", async () => {
    const store = newStore();
    await load(store);
    store.clear();
    assert.equal(store.isLoaded(), false);
    await load(store, { parameters: { ...mapping } });
    assert.ok(store.isLoaded());
  });
});

describe("logging", () => {
  it("logs names, never values", async () => {
    const lines = [];
    const logger = { info: (line) => lines.push(line), debug: (line) => lines.push(line) };
    await load(newStore(createFakeClient(data), { logger }));
    assert.ok(lines.some((line) => line.includes("addons-key")));
    assert.ok(lines.every((line) => !line.includes("s3cr3t")));
  });

  it("keeps `this` for logger methods", async () => {
    const seen = [];
    const logger = {
      info() {
        seen.push(this === logger);
      },
    };
    await load(newStore(createFakeClient(data), { logger }));
    assert.deepEqual(seen, [true]);
  });
});

describe("optional by default, required, defaults", () => {
  const optionalMapping = {
    shared: {
      "db-host": { name: "db-host", required: true },
      timeout: { name: "timeout", default: 30 },
      limits: { name: "limits", default: { max: 5 } },
      beta: "beta",
      present: { name: "present", default: "unused" },
    },
  };
  const optionalData = {
    "/dev/shared/db-host": { Value: "db.internal" },
    "/dev/shared/present": { Value: "from-ssm" },
  };

  it("uses defaults and leaves parameters that aren't required unset when missing", async () => {
    const store = newStore(createFakeClient(optionalData));
    await store.load({ env: "dev", parameters: optionalMapping });
    assert.equal(store.get("timeout").reveal(), 30);
    assert.ok(Object.isFrozen(store.get("limits").reveal()));
    assert.equal(store.get("beta").reveal(), undefined);
    assert.equal(store.get("present").reveal(), "from-ssm");
    assert.equal(store.has("beta"), false);
    assert.equal(store.has("timeout"), true);
    assert.deepEqual(store.keys().sort(), ["db-host", "limits", "present", "timeout"]);
  });

  it("still fails for a missing required parameter, listing only required names", async () => {
    const store = newStore(createFakeClient({}));
    await assert.rejects(store.load({ env: "dev", parameters: optionalMapping }), (error) => {
      assert.ok(error instanceof ParametersNotFoundError);
      assert.deepEqual(error.names, ["/dev/shared/db-host"]);
      return true;
    });
  });

  it("fails when a parameter that isn't required exists with an invalid value", async () => {
    const store = newStore(
      createFakeClient({ ...optionalData, "/dev/shared/beta": { Value: "maybe", DataType: "boolean" } })
    );
    await assert.rejects(store.load({ env: "dev", parameters: optionalMapping }), InvalidValueError);
  });

  it("logs which defaults were used and which parameters are not set", async () => {
    const lines = [];
    const store = newStore(createFakeClient(optionalData), { logger: { info: (line) => lines.push(line) } });
    await store.load({ env: "dev", parameters: optionalMapping });
    assert.match(lines[0], /defaults used: timeout, limits; not set: beta/);
  });
});

describe("store.refresh", () => {
  function mutableClient() {
    const values = { ...data };
    const state = { values, fail: false, gate: null };
    const client = createFakeClient(values, {
      onSend: async () => {
        if (state.gate) await state.gate;
        if (state.fail) throw new Error("network");
      },
    });
    return { client, state };
  }

  it("downloads first, then replaces the values in one step", async () => {
    const { client, state } = mutableClient();
    const store = newStore(client);
    await load(store);

    state.values["/dev/shared/db-host"] = { Value: "db2.internal" };
    let release;
    state.gate = new Promise((resolve) => (release = resolve));
    const refreshing = store.refresh();
    // While downloading, reads keep returning the previous values
    assert.equal(store.get("db-host").reveal(), "db.internal");
    release();
    await refreshing;
    assert.equal(store.get("db-host").reveal(), "db2.internal");
  });

  it("keeps the previous values when the refresh fails", async () => {
    const { client, state } = mutableClient();
    const store = newStore(client);
    await load(store);
    state.fail = true;
    await assert.rejects(store.refresh(), /network/);
    assert.equal(store.get("db-host").reveal(), "db.internal");
  });

  it("keeps the previous values when a parameter disappears", async () => {
    const { client, state } = mutableClient();
    const store = newStore(client);
    await load(store);
    delete state.values["/dev/shared/db-host"];
    await assert.rejects(store.refresh(), ParametersNotFoundError);
    assert.equal(store.get("db-host").reveal(), "db.internal");
  });

  it("shares one refresh between concurrent calls", async () => {
    const { client } = mutableClient();
    const store = newStore(client);
    await load(store);
    await Promise.all([store.refresh(), store.refresh()]);
    assert.equal(client.calls.length, 2);
  });

  it("rejects before load, and reuses the first load while it is running", async () => {
    const { client } = mutableClient();
    const store = newStore(client);
    await assert.rejects(store.refresh(), NotLoadedError);
    await Promise.all([load(store), store.refresh()]);
    assert.equal(client.calls.length, 1);
  });

  it("ignores a refresh that finishes after clear()", async () => {
    const { client, state } = mutableClient();
    const store = newStore(client);
    await load(store);
    let release;
    state.gate = new Promise((resolve) => (release = resolve));
    const refreshing = store.refresh();
    store.clear();
    release();
    await refreshing;
    assert.equal(store.isLoaded(), false);
  });
});

describe("store.refresh by name", () => {
  const HOST = "/dev/shared/db-host";
  const KEY = "/dev/addons/key";

  /** A loaded store whose SSM values, failures and response times the test controls. */
  async function setup(t, options) {
    const clock = { now: 1_000_000 };
    t.mock.method(performance, "now", () => clock.now);
    const values = { ...data };
    const state = { values, clock, fail: false, gate: null };
    const client = createFakeClient(values, {
      onSend: async () => {
        if (state.fail) throw new Error("network");
      },
    });
    // The value is read when the request is sent, and returned once the gate opens
    const { send } = client;
    client.send = async (command) => {
      const { gate } = state;
      const response = await send(command);
      await gate;
      return response;
    };
    const store = newStore(client, options);
    await load(store);
    client.calls.length = 0;
    return { store, client, state };
  }

  function gate() {
    let open;
    const promise = new Promise((resolve) => (open = resolve));
    return { promise, open };
  }

  it("downloads and replaces only the named parameter", async (t) => {
    const { store, client, state } = await setup(t);
    state.values[HOST] = { Value: "db2.internal" };
    state.values[KEY] = { Value: "rotated" };
    await store.refresh("addons-key");
    assert.deepEqual(client.calls, [[KEY]]);
    assert.equal(store.get("addons-key").reveal(), "rotated");
    assert.equal(store.get("db-host").reveal(), "db.internal");
  });

  it("replaces several named parameters together, fetching duplicates once", async (t) => {
    const { store, client, state } = await setup(t);
    state.values[HOST] = { Value: "db2.internal" };
    state.values[KEY] = { Value: "rotated" };
    await store.refresh(["db-host", "addons-key", "db-host"]);
    assert.deepEqual(client.calls, [[HOST, KEY]]);
    assert.equal(store.get("db-host").reveal(), "db2.internal");
    assert.equal(store.get("addons-key").reveal(), "rotated");
  });

  it("converts the new value by its data type", async (t) => {
    const { store, state } = await setup(t);
    state.values["/dev/billing/max-retries"] = { Value: "7", DataType: "integer" };
    await store.refresh("max-retries");
    assert.equal(store.get("max-retries").reveal(), 7);
  });

  it("keeps the current value on failure, and can be retried at once", async (t) => {
    const { store, state } = await setup(t);
    state.values[KEY] = { Value: "rotated" };
    state.fail = true;
    await assert.rejects(store.refresh("addons-key"), /network/);
    assert.equal(store.get("addons-key").reveal(), "s3cr3t");
    state.fail = false;
    await store.refresh("addons-key");
    assert.equal(store.get("addons-key").reveal(), "rotated");
  });

  it("rejects when a required parameter is gone, keeping its value", async (t) => {
    const { store, state } = await setup(t);
    delete state.values[KEY];
    await assert.rejects(store.refresh("addons-key"), ParametersNotFoundError);
    assert.equal(store.get("addons-key").reveal(), "s3cr3t");
  });

  it("tracks an optional parameter being removed and added back", async (t) => {
    t.mock.method(performance, "now", () => 1);
    const values = { "/dev/shared/beta": { Value: "on" } };
    const store = newStore(createFakeClient(values));
    await store.load({ env: "dev", parameters: { shared: { beta: "beta" } } });
    delete values["/dev/shared/beta"];
    await store.refresh("beta");
    assert.equal(store.has("beta"), false);
    assert.equal(store.get("beta").reveal(), undefined);
    performance.now.mock.mockImplementation(() => 6_000);
    values["/dev/shared/beta"] = { Value: "on" };
    await store.refresh("beta");
    assert.equal(store.get("beta").reveal(), "on");
  });

  it("rejects bad names before calling AWS", async (t) => {
    const { store, client } = await setup(t);
    await assert.rejects(store.refresh("nope"), UnknownParameterError);
    await assert.rejects(store.refresh(["db-host", "nope"]), UnknownParameterError);
    for (const names of [[], null, 5, [5]]) await assert.rejects(store.refresh(names), TypeError);
    assert.equal(client.calls.length, 0);
  });

  it("rejects before load, and reuses the first load while it is running", async () => {
    const client = createFakeClient(data);
    const store = newStore(client);
    await assert.rejects(store.refresh("db-host"), NotLoadedError);
    const loading = load(store);
    await Promise.all([
      loading,
      store.refresh("db-host"),
      assert.rejects(store.refresh("nope"), UnknownParameterError),
    ]);
    assert.equal(client.calls.length, 1);
  });

  it("shares one request between concurrent calls", async (t) => {
    const { store, client } = await setup(t);
    await Promise.all(Array.from({ length: 50 }, () => store.refresh("addons-key")));
    assert.equal(client.calls.length, 1);
  });

  it("skips AWS within 5 seconds of a successful refresh by name", async (t) => {
    const { store, client, state } = await setup(t);
    await store.refresh("addons-key");
    state.values[KEY] = { Value: "rotated" };
    state.clock.now += 4_999;
    await store.refresh("addons-key");
    assert.equal(client.calls.length, 1);
    assert.equal(store.get("addons-key").reveal(), "s3cr3t");
    state.clock.now += 1;
    await store.refresh("addons-key");
    assert.equal(store.get("addons-key").reveal(), "rotated");
  });

  it("fetches the whole list when only some of it was refreshed recently", async (t) => {
    const { store, client } = await setup(t);
    await store.refresh("addons-key");
    await store.refresh(["db-host", "addons-key"]);
    assert.deepEqual(client.calls[1], [HOST, KEY]);
  });

  it("never skips a full refresh, and a full refresh doesn't start the gap", async (t) => {
    const { store, client } = await setup(t);
    await store.refresh("addons-key");
    await store.refresh();
    await store.refresh("db-host");
    assert.equal(client.calls.length, 3);
  });

  it("doesn't let an older full refresh overwrite a newer value", { timeout: 5_000 }, async (t) => {
    const { store, state } = await setup(t);
    const slow = gate();
    state.values[HOST] = { Value: "db2.internal" };
    state.gate = slow.promise;
    const full = store.refresh();
    state.gate = null;
    state.values[KEY] = { Value: "rotated" };
    await store.refresh("addons-key");
    slow.open();
    await full;
    assert.equal(store.get("addons-key").reveal(), "rotated");
    assert.equal(store.get("db-host").reveal(), "db2.internal");
  });

  it("ignores a refresh that finishes after clear()", async (t) => {
    const { store, state } = await setup(t);
    const slow = gate();
    state.gate = slow.promise;
    const refreshing = store.refresh("addons-key");
    store.clear();
    slow.open();
    await refreshing;
    assert.equal(store.isLoaded(), false);
  });

  it("keeps using overrides", async () => {
    const client = createFakeClient(data);
    const store = newStore(client);
    await load(store, { overrides: { "addons-key": "local" } });
    await store.refresh("addons-key");
    assert.equal(store.get("addons-key").reveal(), "local");
  });

  it("logs names, never values", async (t) => {
    const lines = [];
    const log = (line) => lines.push(line);
    const { store } = await setup(t, { logger: { info: log, debug: log } });
    lines.length = 0;
    await store.refresh("addons-key");
    await store.refresh("addons-key");
    assert.ok(lines.some((line) => /Refreshed 1 parameter\(s\): addons-key/.test(line)));
    assert.ok(lines.some((line) => /Skipped refresh of addons-key/.test(line)));
    assert.ok(!lines.join().includes("s3cr3t"));
  });
});

describe("background refresh", () => {
  it("validates refreshInterval", async () => {
    for (const refreshInterval of [0, 999, 1.5, "1000"]) {
      await assert.rejects(load(newStore(), { refreshInterval }), /refreshInterval/);
    }
  });

  it("refreshes on the interval, keeps values on failure, and stops", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const values = { ...data };
    let fail = false;
    const warnings = [];
    const client = createFakeClient(values, {
      onSend: () => {
        if (fail) throw new Error("network");
      },
    });
    const store = newStore(client, { logger: { warn: (line) => warnings.push(line) } });
    await load(store, { refreshInterval: 60_000 });

    values["/dev/shared/db-host"] = { Value: "db2.internal" };
    t.mock.timers.tick(60_000);
    await new Promise(setImmediate);
    assert.equal(store.get("db-host").reveal(), "db2.internal");

    fail = true;
    t.mock.timers.tick(60_000);
    await new Promise(setImmediate);
    assert.equal(store.get("db-host").reveal(), "db2.internal");
    assert.match(warnings[0], /Background refresh failed, keeping the previous values: network/);

    store.stop();
    const callsAfterStop = client.calls.length;
    t.mock.timers.tick(180_000);
    await new Promise(setImmediate);
    assert.equal(client.calls.length, callsAfterStop);
  });
});

describe("local overrides", () => {
  const overrideMapping = {
    shared: {
      host: "host",
      port: "port",
      flags: "flags",
      secret: { name: "secret", required: true },
      "not-in-ssm": "not-in-ssm",
    },
  };
  const overrideData = {
    "/dev/shared/host": { Value: "db.internal", DataType: "hostname" },
    "/dev/shared/port": { Value: "3306", DataType: "integer" },
    "/dev/shared/flags": { Value: '{"beta":false}', DataType: "json" },
    "/dev/shared/secret": { Value: "real-secret" },
  };

  /** A fake client that records whether each request asked for decryption. */
  function recordingClient(data) {
    const requests = [];
    const client = createFakeClient(data);
    const send = client.send;
    client.send = (command) => {
      requests.push({ names: command.input.Names, decrypt: command.input.WithDecryption });
      return send(command);
    };
    return { client, requests };
  }

  const loadWith = (store, options) => store.load({ env: "dev", parameters: overrideMapping, ...options });

  it("converts overrides by the data type the parameter has in SSM", async () => {
    const store = newStore(createFakeClient(overrideData));
    await loadWith(store, { overrides: { port: "5432", flags: { beta: true }, host: "localhost" } });
    assert.equal(store.get("port").reveal(), 5432);
    assert.deepEqual(store.get("flags").reveal(), { beta: true });
    assert.ok(Object.isFrozen(store.get("flags").reveal()));
    assert.equal(store.get("host").reveal(), "localhost");
    assert.equal(store.get("secret").reveal(), "real-secret");
  });

  it("rejects an override that doesn't match the SSM data type, without the value", async () => {
    const store = newStore(createFakeClient(overrideData));
    await assert.rejects(loadWith(store, { overrides: { port: "not-a-port-secret" } }), (error) => {
      assert.ok(error instanceof InvalidValueError);
      assert.match(error.message, /\/dev\/shared\/port \(integer\): not a valid 32-bit integer \(override from code\)/);
      assert.ok(!error.message.includes("not-a-port-secret"));
      return true;
    });
  });

  it("fetches overridden parameters without decryption, only for their data type", async () => {
    const { client, requests } = recordingClient(overrideData);
    await loadWith(newStore(client), { overrides: { secret: "local-secret" } });
    const typeOnly = requests.find((request) => request.decrypt === false);
    assert.deepEqual(typeOnly.names, ["/dev/shared/secret"]);
    const withValues = requests.find((request) => request.decrypt === true);
    assert.ok(!withValues.names.includes("/dev/shared/secret"));
  });

  it("treats an override of a parameter missing from SSM as text, and satisfies required", async () => {
    const data = { ...overrideData };
    delete data["/dev/shared/secret"];
    const store = newStore(createFakeClient(data));
    await loadWith(store, { overrides: { secret: "local", "not-in-ssm": 42 } });
    assert.equal(store.get("secret").reveal(), "local");
    assert.equal(store.get("not-in-ssm").reveal(), "42");
  });

  it("reads env variables when enabled, with code overrides taking precedence", async () => {
    const saved = { ...process.env };
    process.env.CONFIG_OVERRIDE_PORT = "1111";
    process.env.CONFIG_OVERRIDE_HOST = "env-host";
    process.env.MYAPP_PORT = "2222";
    try {
      let store = newStore(createFakeClient(overrideData));
      await loadWith(store, { envOverrides: true, overrides: { host: "code-host" } });
      assert.equal(store.get("port").reveal(), 1111);
      assert.equal(store.get("host").reveal(), "code-host");

      store = newStore(createFakeClient(overrideData));
      await loadWith(store, { envOverrides: "MYAPP_" });
      assert.equal(store.get("port").reveal(), 2222);

      store = newStore(createFakeClient(overrideData));
      await loadWith(store, {}); // off by default
      assert.equal(store.get("port").reveal(), 3306);
    } finally {
      process.env = saved;
    }
  });

  it("rejects unknown short names, bad values and bad options", async () => {
    const store = () => newStore(createFakeClient(overrideData));
    await assert.rejects(loadWith(store(), { overrides: { prot: "1" } }), /override "prot" is not a short name/);
    await assert.rejects(loadWith(store(), { overrides: { port: null } }), /must be a string, number, boolean/);
    await assert.rejects(loadWith(store(), { overrides: "x" }), TypeError);
    await assert.rejects(loadWith(store(), { envOverrides: "1bad" }), TypeError);
  });

  it("rejects two short names that share an env variable", async () => {
    const store = newStore(createFakeClient({}));
    await assert.rejects(
      store.load({ env: "dev", parameters: { shared: { "db-host": "a", db_host: "b" } }, envOverrides: true }),
      /"db-host" and "db_host" both use env variable CONFIG_OVERRIDE_DB_HOST/
    );
  });

  it("warns about overrides on every load and refresh, never with values", async () => {
    const warnings = [];
    const store = newStore(createFakeClient(overrideData), { logger: { warn: (line) => warnings.push(line) } });
    await loadWith(store, { overrides: { host: "localhost" } });
    await store.refresh();
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Using local overrides instead of SSM for: host/);
    assert.ok(warnings.every((line) => !line.includes("localhost")));
    assert.equal(store.get("host").reveal(), "localhost");
  });
});

describe("offline mode and declared data types", () => {
  const offlineMapping = {
    shared: {
      port: { name: "port", dataType: "integer" },
      flags: { name: "flags", dataType: "json" },
      host: "host",
      timeout: { name: "timeout", default: 30 },
      unset: "unset",
    },
  };

  /** A client that fails the test if it is ever called. */
  const noAwsClient = {
    send() {
      throw new Error("AWS must not be called offline");
    },
  };

  it("makes no AWS calls and converts overrides only when dataType is declared", async () => {
    const store = newStore(noAwsClient);
    await store.load({
      env: "dev",
      parameters: offlineMapping,
      offline: true,
      overrides: { port: "5432", flags: '{"beta":true}', host: "localhost" },
    });
    assert.equal(store.get("port").reveal(), 5432);
    assert.deepEqual(store.get("flags").reveal(), { beta: true });
    assert.equal(store.get("host").reveal(), "localhost"); // no dataType: kept as a string
    assert.equal(store.get("timeout").reveal(), 30);
    assert.equal(store.get("unset").reveal(), undefined);
  });

  it("keeps an override without dataType as a string, even when it looks like a number", async () => {
    const store = newStore(noAwsClient);
    await store.load({ env: "dev", parameters: { shared: { n: "n" } }, offline: true, overrides: { n: "42" } });
    assert.equal(store.get("n").reveal(), "42");
  });

  it("validates offline overrides by the declared dataType", async () => {
    const store = newStore(noAwsClient);
    await assert.rejects(
      store.load({ env: "dev", parameters: offlineMapping, offline: true, overrides: { port: "abc" } }),
      /\/dev\/shared\/port \(integer\): not a valid 32-bit integer \(override from code\)/
    );
  });

  it("fails offline for a required parameter without an override", async () => {
    const store = newStore(noAwsClient);
    await assert.rejects(
      store.load({ env: "dev", parameters: { shared: { a: { name: "a", required: true } } }, offline: true }),
      ParametersNotFoundError
    );
  });

  it("refreshes offline without AWS", async () => {
    const store = newStore(noAwsClient);
    await store.load({ env: "dev", parameters: offlineMapping, offline: true, overrides: { port: "1" } });
    await store.refresh();
    assert.equal(store.get("port").reveal(), 1);
  });

  it("uses SSM's data type online, and warns when the mapping's differs", async () => {
    const warnings = [];
    const client = createFakeClient({ "/dev/shared/port": { Value: "3306", DataType: "text" } });
    const store = newStore(client, { logger: { warn: (line) => warnings.push(line) } });
    await store.load({ env: "dev", parameters: { shared: { port: { name: "port", dataType: "integer" } } } });
    assert.equal(store.get("port").reveal(), "3306");
    assert.match(
      warnings[0],
      /dataType in the mapping differs from SSM, SSM's is used: port \(mapping: integer, SSM: text\)/
    );
  });

  it("uses the declared dataType online for an override of a parameter missing from SSM", async () => {
    const store = newStore(createFakeClient({}));
    await store.load({
      env: "dev",
      parameters: { shared: { port: { name: "port", dataType: "integer" } } },
      overrides: { port: "8080" },
    });
    assert.equal(store.get("port").reveal(), 8080);
  });

  it("rejects an unknown dataType and a non-boolean offline", async () => {
    await assert.rejects(
      newStore().load({ env: "dev", parameters: { shared: { a: { name: "a", dataType: "int" } } } }),
      /unknown dataType "int"/
    );
    await assert.rejects(load(newStore(), { offline: "yes" }), /offline must be true or false/);
  });
});
