"use strict";

/**
 * The parameter store: loads a mapping once, serves values by short name, and can refresh
 * them (on demand or on a timer) without a moment where values are unavailable.
 * @module store
 */

const { LOG_PREFIX, MIN_REFRESH_INTERVAL } = require("./constants");
const { LoadConflictError, NotLoadedError, UnknownParameterError } = require("./errors");
const { createLogger } = require("./logger");
const { loadSnapshot } = require("./snapshot");
const { Secret } = require("./secret");
const { createClient, addThrottleLogging } = require("./aws/client");

/** Returned for a parameter that isn't set: not in SSM, no default and no override. */
const NO_VALUE = new Secret(undefined);

/**
 * @typedef {object} StoreOptions
 * @property {import("@aws-sdk/client-ssm").SSMClient} [client] Your own client. Not with `clientConfig`.
 * @property {import("@aws-sdk/client-ssm").SSMClientConfig} [clientConfig] Config for the client created on first load.
 * @property {Partial<import("./logger").Logger> | false | null} [logger] Default: console. `false` silences.
 * @property {number} [maxConcurrency] Requests in flight. Default: 10.
 *
 * @typedef {object} LoadOptions
 * @property {string} env First segment of every SSM path, e.g. "prod".
 * @property {import("./mapping").ParameterMapping} parameters
 * @property {number} [refreshInterval] Milliseconds between background refreshes (at least 1000).
 *   Off when omitted. Taken from the first successful `load`.
 * @property {Record<string, unknown>} [overrides] Short name -> local value replacing SSM's. Converted by
 *   the parameter's SSM data type. Takes precedence over env variable overrides.
 * @property {boolean | string} [envOverrides] Read `SSM_OVERRIDE_<SHORT_NAME>` env variables (`true`), or
 *   `<prefix><SHORT_NAME>` with your own prefix (a string). Off by default.
 * @property {boolean} [offline] Make no AWS calls (no credentials needed). Values come only from overrides
 *   and defaults; an override is converted by the mapping's `dataType` if given, else kept as a string.
 */

/** @param {StoreOptions} options */
function validateOptions({ client, clientConfig, maxConcurrency }) {
  if (client && clientConfig) throw new TypeError("Pass either client or clientConfig, not both.");
  if (maxConcurrency !== undefined && !(Number.isInteger(maxConcurrency) && maxConcurrency > 0)) {
    throw new TypeError("maxConcurrency must be a positive integer.");
  }
}

/** @returns {TypeError | null} */
function checkRefreshInterval(refreshInterval) {
  if (refreshInterval === undefined) return null;
  if (Number.isInteger(refreshInterval) && refreshInterval >= MIN_REFRESH_INTERVAL) return null;
  return new TypeError(`refreshInterval must be an integer of at least ${MIN_REFRESH_INTERVAL} (milliseconds).`);
}

/** Log a load or refresh: names only, never values. Overrides are a warning, so they can't go unnoticed. */
function logSnapshot(logger, verb, { values, absent, defaulted, overridden, dataTypeMismatches }) {
  let line = `${LOG_PREFIX} ${verb} ${values.size} parameter(s): ${[...values.keys()].join(", ")}`;
  if (defaulted.length) line += `; defaults used: ${defaulted.join(", ")}`;
  if (absent.size) line += `; not set: ${[...absent].join(", ")}`;
  logger.info(line);
  if (overridden.length) {
    logger.warn(`${LOG_PREFIX} Using local overrides instead of SSM for: ${overridden.join(", ")}`);
  }
  if (dataTypeMismatches.length) {
    logger.warn(
      `${LOG_PREFIX} dataType in the mapping differs from SSM, SSM's is used: ${dataTypeMismatches.join(", ")}`
    );
  }
}

/**
 * Create an independent store, with its own client, values and load state.
 * Creating a store never calls AWS: the client is created on the first `load`.
 * @param {StoreOptions} [options]
 */
function createParameterStore(options = {}) {
  validateOptions(options);
  const { clientConfig, maxConcurrency } = options;
  const logger = createLogger(options.logger);

  let client = options.client ?? null;
  /** @type {import("./snapshot").Snapshot | null} Private, so values can't be changed from outside. */
  let snapshot = null;
  /** @type {Promise<void> | null} The first load, shared by every caller. */
  let loading = null;
  /** @type {Promise<void> | null} The refresh in flight, shared by every caller. */
  let refreshing = null;
  let loadedEnv = null;
  let loadedMapping = null;
  /** @type {import("./overrides").OverrideOptions} */
  let loadedOverrides = {};
  let loadedOffline = false;
  let timer = null;
  /** Bumped by clear(), so a fetch started before it can't install stale values after it. */
  let generation = 0;

  function getClient() {
    client ??= createClient(clientConfig);
    addThrottleLogging(client, logger);
    return client;
  }

  function fetchSnapshot() {
    return loadSnapshot({
      env: loadedEnv,
      mapping: loadedMapping,
      overrideOptions: loadedOverrides,
      offline: loadedOffline,
      client: loadedOffline ? null : getClient(),
      logger,
      maxConcurrency,
    });
  }

  function startTimer(refreshInterval) {
    if (!refreshInterval || timer) return;
    timer = setInterval(() => {
      refresh().catch((error) => {
        logger.warn(`${LOG_PREFIX} Background refresh failed, keeping the previous values: ${error.message}`);
      });
    }, refreshInterval);
    timer.unref?.(); // Never keeps the process alive on its own
  }

  /**
   * Fetch and convert every mapped parameter. Runs once: concurrent and later calls with the
   * same env and mapping object share the result. A failed load is forgotten, so calling
   * again retries.
   * @param {LoadOptions} loadOptions
   * @returns {Promise<void>}
   */
  function load({ env, parameters: mapping, refreshInterval, overrides, envOverrides, offline = false } = {}) {
    if (loading) {
      // Another env or mapping would otherwise silently get the first one's values
      if (loadedEnv !== env) {
        return Promise.reject(new LoadConflictError(`Parameters already loaded for env "${loadedEnv}", not "${env}"`));
      }
      if (loadedMapping !== mapping) {
        return Promise.reject(new LoadConflictError("Parameters already loaded with a different mapping"));
      }
      return loading;
    }
    const intervalError = checkRefreshInterval(refreshInterval);
    if (intervalError) return Promise.reject(intervalError);
    if (typeof offline !== "boolean") return Promise.reject(new TypeError("offline must be true or false."));

    loadedEnv = env;
    loadedMapping = mapping;
    loadedOverrides = { overrides, envOverrides };
    loadedOffline = offline;
    const started = generation;
    loading = fetchSnapshot().then(
      (result) => {
        if (started !== generation) return;
        snapshot = result;
        logSnapshot(logger, "Loaded", result);
        startTimer(refreshInterval);
      },
      (error) => {
        if (started === generation) loading = loadedEnv = loadedMapping = null;
        throw error;
      }
    );
    return loading;
  }

  /**
   * Download every parameter again, then replace the values in one step. Until the new values
   * are complete and valid, reads keep returning the previous ones; if the refresh fails they
   * stay in place and the promise rejects. Concurrent calls share one refresh.
   * @returns {Promise<void>}
   * @throws {NotLoadedError} If `load` was never called.
   */
  function refresh() {
    if (!loading) return Promise.reject(new NotLoadedError());
    if (!snapshot) return loading; // The first load is still running: its values are the newest
    if (refreshing) return refreshing;

    const started = generation;
    refreshing = fetchSnapshot()
      .then((result) => {
        if (started !== generation) return;
        snapshot = result;
        logSnapshot(logger, "Refreshed", result);
      })
      .finally(() => {
        if (started === generation) refreshing = null;
      });
    return refreshing;
  }

  /** @returns {import("./snapshot").Snapshot} */
  function current() {
    if (!snapshot) throw new NotLoadedError();
    return snapshot;
  }

  /**
   * A value by short name, as a Secret: read it with `.reveal()`. A parameter that isn't set
   * (not in SSM, no default, no override) returns a Secret holding `undefined`.
   * @param {string} shortName
   * @returns {Secret}
   * @throws {NotLoadedError | UnknownParameterError}
   */
  function get(shortName) {
    const { values, absent } = current();
    const value = values.get(shortName);
    if (value) return value;
    if (absent.has(shortName)) return NO_VALUE;
    throw new UnknownParameterError(shortName);
  }

  /**
   * @param {string} shortName
   * @returns {boolean} Whether the short name has a value (from SSM or its default).
   * @throws {NotLoadedError}
   */
  function has(shortName) {
    return current().values.has(shortName);
  }

  /**
   * @returns {string[]} Every short name that has a value.
   * @throws {NotLoadedError}
   */
  function keys() {
    return [...current().values.keys()];
  }

  /** @returns {boolean} Whether loading has finished. Never throws. */
  function isLoaded() {
    return snapshot !== null;
  }

  /** Stop background refreshes. Values stay available. */
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /** Stop refreshes and forget everything, so `load` can run again with any env or mapping. */
  function clear() {
    stop();
    generation++;
    snapshot = loading = refreshing = loadedEnv = loadedMapping = null;
  }

  return Object.freeze({ load, refresh, get, has, keys, isLoaded, stop, clear });
}

module.exports = { createParameterStore };
