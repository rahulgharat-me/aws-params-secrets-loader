"use strict";

/**
 * Local overrides: values given in code or in environment variables that replace what SSM holds,
 * for example to point at local services during development. An override is converted and
 * validated by the parameter's data type in SSM, exactly like the SSM value would be.
 * @module overrides
 */

const { DEFAULT_ENV_OVERRIDE_PREFIX } = require("./constants");
const { InvalidMappingError } = require("./errors");
const { isPlainObject } = require("./utils/object");

/**
 * The environment variable name for a short name: prefix + upper case, other characters as "_".
 * "mysql-host" with the default prefix -> "CONFIG_OVERRIDE_MYSQL_HOST".
 * @param {string} shortName
 * @param {string} [prefix]
 */
function envVariableName(shortName, prefix = DEFAULT_ENV_OVERRIDE_PREFIX) {
  return prefix + shortName.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/**
 * The text SSM would hold for a value: strings as-is, numbers and booleans as written,
 * objects and arrays as JSON. The data type conversion then runs on this text.
 * @returns {string | null} null for a value that can't be an SSM value.
 */
function toParameterText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return null;
}

/**
 * @typedef {object} OverrideOptions
 * @property {Record<string, unknown>} [overrides] Short name -> value. Take precedence over env variables.
 * @property {boolean | string} [envOverrides] Read `<prefix><SHORT_NAME>` env variables: `true` for the
 *   default prefix "CONFIG_OVERRIDE_", or a string for your own prefix. Off by default.
 * @property {NodeJS.ProcessEnv} [environment] Where env variables are read from. Default: process.env.
 */

/**
 * Collect overrides for the mapped short names, checking them first.
 * @param {string[]} shortNames Every short name in the mapping.
 * @param {OverrideOptions} options
 * @returns {Map<string, { text: string, source: "code" | "env" }>} Short name -> override text.
 * @throws {TypeError} If the options have the wrong form.
 * @throws {InvalidMappingError} Listing every override problem.
 */
function collectOverrides(shortNames, { overrides, envOverrides, environment = process.env }) {
  if (overrides !== undefined && !isPlainObject(overrides)) {
    throw new TypeError("overrides must be an object of { shortName: value }.");
  }
  if (envOverrides !== undefined && typeof envOverrides !== "boolean" && !isEnvPrefix(envOverrides)) {
    throw new TypeError('envOverrides must be true, false, or an env variable prefix such as "MYAPP_".');
  }

  const problems = [];
  const collected = new Map();
  const known = new Set(shortNames);

  if (envOverrides) {
    const prefix = envOverrides === true ? DEFAULT_ENV_OVERRIDE_PREFIX : envOverrides;
    const shortNameByVariable = new Map();
    for (const shortName of shortNames) {
      const variable = envVariableName(shortName, prefix);
      if (shortNameByVariable.has(variable)) {
        problems.push(
          `short names "${shortNameByVariable.get(variable)}" and "${shortName}" both use env variable ${variable}`
        );
        continue;
      }
      shortNameByVariable.set(variable, shortName);
      if (Object.hasOwn(environment, variable))
        collected.set(shortName, { text: environment[variable], source: "env" });
    }
  }

  for (const [shortName, value] of Object.entries(overrides ?? {})) {
    if (!known.has(shortName)) {
      problems.push(`override "${shortName}" is not a short name in the mapping`);
      continue;
    }
    const text = toParameterText(value);
    if (text === null) {
      problems.push(`override "${shortName}" must be a string, number, boolean, object or array`);
      continue;
    }
    collected.set(shortName, { text, source: "code" });
  }

  if (problems.length) throw new InvalidMappingError(problems);
  return collected;
}

/** @param {unknown} value */
function isEnvPrefix(value) {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

module.exports = { collectOverrides, envVariableName };
