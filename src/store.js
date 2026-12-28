"use strict";

/**
 * The parameter store: loads a mapping once, serves values by short name, and can refresh
 * them (on demand or on a timer) without a moment where values are unavailable.
 * @module store
 */

const { isDeepStrictEqual } = require("node:util");
const { LOG_PREFIX, MIN_REFRESH_INTERVAL, MAX_REFRESH_INTERVAL, NAMED_REFRESH_GAP } = require("./constants");
const { LoadConflictError, NotLoadedError, UnknownParameterError } = require("./errors");
const { createLogger } = require("./logger");
const { loadSnapshot } = require("./snapshot");
const { Secret } = require("./secret");
const { createClient, createSecretsClient, addThrottleLogging } = require("./aws/client");

/** Returned for a parameter that isn't set: not in SSM, no default and no override. */
const NO_VALUE = new Secret(undefined);

/**
 * @typedef {object} StoreOptions
 * @property {import("@aws-sdk/client-ssm").SSMClient} [client] Your own client. Not with `clientConfig`.
 * @property {{ send: Function }} [secretsClient] Your own SecretsManagerClient. Default: one created when the
 *   mapping has secrets.
 * @property {import("@aws-sdk/client-ssm").SSMClientConfig} [clientConfig] Config for the clients created on first load.
 * @property {Partial<import("./logger").Logger> | false | null} [logger] Default: console. `false` silences.
 * @property {number} [maxConcurrency] Requests in flight. Default: 10.
 *
 * @typedef {object} LoadOptions
 * @property {string} env First segment of every SSM path, e.g. "prod".
 * @property {import("./mapping").ParameterMapping} parameters
 * @property {number} [refreshInterval] Milliseconds between background refreshes (1000 to 2147483647).
 *   Off when omitted. Taken from the first successful `load`.
 * @property {Record<string, unknown>} [overrides] Short name -> local value replacing SSM's. Converted by
 *   the parameter's SSM data type. Takes precedence over env variable overrides.
 * @property {boolean | string} [envOverrides] Read `CONFIG_OVERRIDE_<SHORT_NAME>` env variables (`true`), or
 *   `<prefix><SHORT_NAME>` with your own prefix (a string). Off by default.
 * @property {(changed: string[]) => unknown} [onChange] Called after a refresh with the short names whose
 *   value changed. The refresh waits for it; its errors are only logged. Taken from the first successful `load`.
 * @property {StoreOptions["client"]} [client] AWS settings, as in {@link StoreOptions}: here or there, not both.
 * @property {StoreOptions["clientConfig"]} [clientConfig]
 * @property {StoreOptions["secretsClient"]} [secretsClient]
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

const hasAwsSettings = ({ client, clientConfig, secretsClient }) => Boolean(client || clientConfig || secretsClient);

/** Full loads and refreshes: when they last worked, and what is failing. */
const NO_STATUS = Object.freeze({ lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0, lastError: null });

/** @returns {TypeError | null} */
function checkRefreshInterval(refreshInterval) {
  if (refreshInterval === undefined) return null;
  const inRange = refreshInterval >= MIN_REFRESH_INTERVAL && refreshInterval <= MAX_REFRESH_INTERVAL;
  if (Number.isInteger(refreshInterval) && inRange) return null;
  return new TypeError(
    `refreshInterval must be an integer of at least ${MIN_REFRESH_INTERVAL} and at most ${MAX_REFRESH_INTERVAL} (milliseconds, about 24.8 days).`
  );
}

/**
 * @param {unknown} names A short name or an array of them.
 * @returns {string[]} The names, without duplicates.
 * @throws {TypeError}
 */
function normalizeNames(names) {
  const list = Array.isArray(names) ? names : [names];
  if (list.length === 0 || list.some((name) => typeof name !== "string")) {
    throw new TypeError("refresh takes a short name, a non-empty array of short names, or nothing for all.");
  }
  return [...new Set(list)];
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
  const { maxConcurrency } = options;
  const logger = createLogger(options.logger);

  let { clientConfig, client = null, secretsClient = null } = options;
  let usesLoadSettings = false;
  /** @type {Pick<import("./snapshot").Snapshot, "values" | "absent"> | null} Private, so values can't be changed from outside. */
  let snapshot = null;
  /** @type {Promise<void> | null} The first load, shared by every caller. */
  let loading = null;
  /** @type {Promise<void> | null} The full refresh in flight, shared by every caller. */
  let refreshing = null;
  /** @type {Set<{ names: string[], promise: Promise<void> }>} Refreshes by name in flight. */
  const namedRefreshes = new Set();
  /** @type {Map<string, number>} Short name -> when its last successful refresh by name started. */
  const namedRefreshTimes = new Map();
  /** Numbers each fetch in the order they start. */
  let fetchCount = 0;
  /** @type {Map<string, number>} Short name -> the fetch its current value came from. */
  const installedFrom = new Map();
  let loadedEnv = null;
  let loadedMapping = null;
  /** @type {import("./overrides").OverrideOptions} */
  let loadedOverrides = {};
  let loadedOffline = false;
  /** @type {((changed: string[]) => unknown) | null} */
  let onChange = null;
  let status = NO_STATUS;
  let timer = null;
  /** Bumped by clear(), so a fetch started before it can't install stale values after it. */
  let generation = 0;

  function getClient() {
    client ??= createClient(clientConfig);
    addThrottleLogging(client, logger);
    return client;
  }

  function getSecretsClient() {
    secretsClient ??= createSecretsClient(clientConfig);
    addThrottleLogging(secretsClient, logger);
    return secretsClient;
  }

  /** Use the AWS settings passed to `load`, or go back to the store's own. */
  function applyAwsSettings(loadOptions) {
    const given = hasAwsSettings(loadOptions);
    if (given) {
      if (hasAwsSettings(options)) throw new TypeError("AWS settings are already set in createParameterStore().");
      validateOptions(loadOptions);
    }
    if (given || usesLoadSettings) {
      ({ clientConfig, client = null, secretsClient = null } = given ? loadOptions : options);
    }
    usesLoadSettings = given;
  }

  /** Run a full load or refresh, recording the outcome for refreshStatus(). */
  async function track(work) {
    const started = generation;
    try {
      const result = await work();
      if (started === generation) {
        status = { ...status, lastSuccessAt: Date.now(), consecutiveFailures: 0, lastError: null };
      }
      return result;
    } catch (error) {
      if (started === generation) {
        status = {
          ...status,
          lastFailureAt: Date.now(),
          consecutiveFailures: status.consecutiveFailures + 1,
          lastError: error.message,
        };
      }
      throw error;
    }
  }

  /** Tell the app what changed. Never rejects: the new values are already in place. */
  async function notify(changed) {
    if (!onChange || changed.length === 0) return;
    try {
      await onChange(changed);
    } catch (error) {
      logger.error(`${LOG_PREFIX} onChange failed: ${error?.message}`);
    }
  }

  /**
   * Fetch, then install the values in one step and log them, unless clear() was called meanwhile.
   * @param {string} verb For the log line.
   * @param {string[]} [only] Short names to fetch. Default: every one.
   * @returns {Promise<string[]>} Short names whose value changed.
   */
  async function fetchAndInstall(verb, only) {
    const started = generation;
    const fetchNumber = ++fetchCount;
    const result = await loadSnapshot({
      env: loadedEnv,
      mapping: loadedMapping,
      overrideOptions: loadedOverrides,
      offline: loadedOffline,
      client: loadedOffline ? null : getClient(),
      getSecretsClient,
      logger,
      maxConcurrency,
      only,
    });
    if (started !== generation) return [];
    const changed = install(result, fetchNumber);
    logSnapshot(logger, verb, result);
    return changed;
  }

  /**
   * Replace the fetched values, keeping any that a fetch started later has already installed.
   * @returns {string[]} Short names whose value changed.
   */
  function install(result, fetchNumber) {
    const values = new Map(snapshot?.values);
    const absent = new Set(snapshot?.absent);
    const changed = [];
    for (const shortName of [...result.values.keys(), ...result.absent]) {
      if (installedFrom.get(shortName) > fetchNumber) continue;
      installedFrom.set(shortName, fetchNumber);
      const value = result.values.get(shortName);
      if (!isDeepStrictEqual(values.get(shortName)?.reveal(), value?.reveal())) changed.push(shortName);
      if (value) {
        values.set(shortName, value);
        absent.delete(shortName);
      } else {
        values.delete(shortName);
        absent.add(shortName);
      }
    }
    snapshot = { values, absent };
    return changed;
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
  function load(loadOptions = {}) {
    const { env, parameters: mapping, refreshInterval, overrides, envOverrides, offline = false } = loadOptions;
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
    if (loadOptions.onChange !== undefined && typeof loadOptions.onChange !== "function") {
      return Promise.reject(new TypeError("onChange must be a function."));
    }
    try {
      applyAwsSettings(loadOptions);
    } catch (error) {
      return Promise.reject(error);
    }

    loadedEnv = env;
    loadedMapping = mapping;
    loadedOverrides = { overrides, envOverrides };
    loadedOffline = offline;
    onChange = loadOptions.onChange ?? null;
    const started = generation;
    loading = track(() => fetchAndInstall("Loaded")).then(
      () => {
        if (started === generation) startTimer(refreshInterval);
      },
      (error) => {
        if (started === generation) loading = loadedEnv = loadedMapping = null;
        throw error;
      }
    );
    return loading;
  }

  /**
   * Download parameters again, then replace the values in one step. Until the new values
   * are complete and valid, reads keep returning the previous ones; if the refresh fails they
   * stay in place and the promise rejects. Concurrent calls share one refresh.
   *
   * By name, a list refreshed less than {@link NAMED_REFRESH_GAP} ago is not fetched again.
   * @param {string | string[]} [names] Short names to refresh. Default: every one.
   * @returns {Promise<void>}
   * @throws {NotLoadedError} If `load` was never called.
   * @throws {UnknownParameterError} If a name isn't in the mapping.
   */
  async function refresh(names) {
    if (!loading) throw new NotLoadedError();
    return names === undefined ? refreshAll() : refreshNamed(normalizeNames(names));
  }

  function refreshAll() {
    if (!snapshot) return loading; // The first load is still running: its values are the newest
    if (refreshing) return refreshing;

    const started = generation;
    refreshing = track(() => fetchAndInstall("Refreshed"))
      .finally(() => {
        // Before onChange, so a slow or stuck callback never blocks the next refresh
        if (started === generation) refreshing = null;
      })
      .then(notify);
    return refreshing;
  }

  /** @param {string[]} names */
  async function refreshNamed(names) {
    const firstLoad = !snapshot;
    if (firstLoad) await loading;
    const { values, absent } = current();
    const unknown = names.find((name) => !values.has(name) && !absent.has(name));
    if (unknown !== undefined) throw new UnknownParameterError(unknown);
    if (firstLoad) return; // Its values are the newest

    // Shared or skipped only as a whole list, so names that belong together never get mixed versions
    for (const inFlight of namedRefreshes) {
      if (names.every((name) => inFlight.names.includes(name))) return inFlight.promise;
    }
    const now = performance.now();
    if (names.every((name) => now - (namedRefreshTimes.get(name) ?? -Infinity) < NAMED_REFRESH_GAP)) {
      logger.debug(
        `${LOG_PREFIX} Skipped refresh of ${names.join(", ")}: refreshed less than ${NAMED_REFRESH_GAP / 1000}s ago`
      );
      return;
    }

    const started = generation;
    const request = { names, promise: null };
    request.promise = fetchAndInstall("Refreshed", names)
      .then((changed) => {
        if (started === generation) for (const name of names) namedRefreshTimes.set(name, now);
        return changed;
      })
      .finally(() => namedRefreshes.delete(request))
      .then(notify);
    namedRefreshes.add(request);
    return request.promise;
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

  /**
   * How full loads and refreshes are doing, for health checks. Refreshes by name don't count. Never throws.
   * @returns {{ lastSuccessAt: Date | null, lastFailureAt: Date | null, consecutiveFailures: number, lastError: string | null }}
   */
  function refreshStatus() {
    const toDate = (time) => (time === null ? null : new Date(time));
    return { ...status, lastSuccessAt: toDate(status.lastSuccessAt), lastFailureAt: toDate(status.lastFailureAt) };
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
    status = NO_STATUS;
    onChange = null;
    namedRefreshes.clear();
    namedRefreshTimes.clear();
    installedFrom.clear();
    snapshot = loading = refreshing = loadedEnv = loadedMapping = null;
  }

  return Object.freeze({ load, refresh, get, has, keys, isLoaded, refreshStatus, stop, clear });
}

module.exports = { createParameterStore };
