"use strict";

/**
 * @rahulbuilds/ssm-runtime-config
 *
 * Load AWS SSM Parameter Store values once at startup, then read them anywhere by short name.
 *
 * Layout:
 *   index.js               public API (this file)
 *   store.js               load-once store with refresh; createParameterStore() makes independent ones
 *   snapshot.js            fetch + check + convert, shared by the store and the CLI
 *   mapping.js             short names -> full SSM names, with checks
 *   cli.js                 the `ssm-runtime-config check` command
 *   convert.js             strings -> JavaScript values by SSM data type
 *   secret.js              wrapper that keeps values out of logs
 *   errors.js              error classes with stable codes
 *   logger.js              logger option handling
 *   constants.js           SSM limits and defaults
 *   aws/client.js          SSMClient creation and throttle logging
 *   aws/get-parameters.js  batched, concurrency-limited fetching
 *   utils/                 small generic helpers
 *
 * @module @rahulbuilds/ssm-runtime-config
 */

const { createParameterStore } = require("./store");
const { Secret } = require("./secret");
const {
  SsmRuntimeConfigError,
  InvalidMappingError,
  ParametersNotFoundError,
  InvalidValueError,
  LoadConflictError,
  NotLoadedError,
  UnknownParameterError,
} = require("./errors");

/** Process-wide default store, for the common "load at startup, read anywhere" case. */
const defaultStore = createParameterStore();

// Named functions (not inline arrows), so ESM `import { getParameter }` can detect every export

/**
 * Load the default store. See `store.load`.
 * @param {import("./store").LoadOptions} options
 * @returns {Promise<void>}
 */
function loadParameters(options) {
  return defaultStore.load(options);
}

/**
 * A value from the default store, as a Secret. See `store.get`.
 * @param {string} shortName
 * @returns {Secret}
 */
function getParameter(shortName) {
  return defaultStore.get(shortName);
}

/**
 * Whether the default store has a short name. See `store.has`.
 * @param {string} shortName
 * @returns {boolean}
 */
function hasParameter(shortName) {
  return defaultStore.has(shortName);
}

/**
 * Download the default store's parameters again, then replace them in one step.
 * See `store.refresh`.
 * @returns {Promise<void>}
 */
function refreshParameters() {
  return defaultStore.refresh();
}

/** Stop the default store's background refreshes. See `store.stop`. */
function stopParameterRefresh() {
  defaultStore.stop();
}

module.exports = {
  loadParameters,
  getParameter,
  hasParameter,
  refreshParameters,
  stopParameterRefresh,
  createParameterStore,
  Secret,
  SsmRuntimeConfigError,
  InvalidMappingError,
  ParametersNotFoundError,
  InvalidValueError,
  LoadConflictError,
  NotLoadedError,
  UnknownParameterError,
};
