"use strict";

/**
 * Fetches and checks every mapped parameter, producing either a report (for the CLI) or a
 * snapshot of values (for the store). Shared, so both apply exactly the same rules.
 * @module snapshot
 */

const { resolveNames } = require("./mapping");
const { convertParameters, convertValue } = require("./convert");
const { InvalidValueError, ParametersNotFoundError } = require("./errors");
const { Secret } = require("./secret");
const { collectOverrides } = require("./overrides");
const { getParametersByName } = require("./aws/get-parameters");
const { deepFreeze } = require("./utils/object");

/**
 * @typedef {object} FetchOptions
 * @property {string} env
 * @property {import("./mapping").ParameterMapping} mapping
 * @property {{ send: Function }} client
 * @property {import("./logger").Logger} logger
 * @property {number} [maxConcurrency]
 * @property {import("./overrides").OverrideOptions} [overrideOptions] Local overrides (code and env variables).
 * @property {boolean} [offline] Make no AWS calls: values come only from overrides and defaults.
 *
 * @typedef {"found" | "override" | "default" | "absent" | "missing" | "invalid"} EntryStatus
 *   found: in SSM with a valid value; override: a valid local override replaces the SSM value;
 *   default: not in SSM, default used; absent: not in SSM, no default; missing: not in SSM and
 *   required; invalid: the value (from SSM or an override) doesn't match its data type.
 *
 * @typedef {object} ReportEntry
 * @property {string} shortName
 * @property {string} name Full SSM name.
 * @property {EntryStatus} status
 * @property {string} [dataType] The data type used: SSM's when the parameter is in SSM, otherwise the
 *   mapping's `dataType`, otherwise "text".
 * @property {string} [declaredDataType] The mapping's `dataType`, when it differs from SSM's.
 * @property {"code" | "env"} [overrideSource] Where an override came from.
 * @property {string} [reason] Why the value is invalid. Never includes the value.
 *
 * @typedef {object} Snapshot
 * @property {Map<string, Secret>} values Short name -> value, for every short name with a value.
 * @property {Set<string>} absent Short names with no value.
 * @property {string[]} defaulted Short names whose default was used.
 * @property {string[]} overridden Short names whose value came from an override.
 * @property {string[]} dataTypeMismatches "short-name (mapping: x, SSM: y)" for every declared data type SSM disagrees with.
 */

/** @param {ReportEntry} item @param {Partial<ReportEntry>} fields */
const withFields = (item, fields) => ({ ...item, ...fields });

/**
 * Fetch and check everything, without throwing on missing or invalid parameters.
 * Overridden parameters are fetched without decryption, only to learn their data type.
 * @param {FetchOptions} options
 */
async function inspectParameters({
  env,
  mapping,
  client,
  logger,
  maxConcurrency,
  overrideOptions = {},
  offline = false,
}) {
  const entries = [...resolveNames({ env, mapping }).values()];
  const overrides = collectOverrides(
    entries.map((entry) => entry.shortName),
    overrideOptions
  );

  // Two short names may point to the same SSM name: fetch each name once
  const valueNames = new Set(entries.filter((entry) => !overrides.has(entry.shortName)).map((entry) => entry.name));
  const typeOnlyNames = new Set(
    entries.filter((entry) => overrides.has(entry.shortName) && !valueNames.has(entry.name)).map((entry) => entry.name)
  );
  const nothing = { parameters: new Map(), missing: [] };
  const fetchOptions = { client, logger, maxConcurrency };
  const [withValues, typeOnly] = offline
    ? [nothing, nothing]
    : await Promise.all([
        getParametersByName([...valueNames], fetchOptions),
        getParametersByName([...typeOnlyNames], { ...fetchOptions, withDecryption: false }),
      ]);

  const { values, failures } = convertParameters(withValues.parameters);
  const failureByName = new Map(failures.map((failure) => [failure.name, failure]));
  const ssmDataTypeOf = (name) => (withValues.parameters.get(name) ?? typeOnly.parameters.get(name))?.DataType;
  // SSM's data type wins; the mapping's is used when SSM has none (offline, or not in SSM). Neither -> text.
  const dataTypeOf = (entry) => ssmDataTypeOf(entry.name) ?? entry.dataType ?? "text";
  // A declared data type that SSM disagrees with: offline and real runs would convert differently
  const mismatch = (entry) => {
    const ssmDataType = ssmDataTypeOf(entry.name);
    return entry.dataType && ssmDataType && entry.dataType !== (ssmDataType ?? "text")
      ? { declaredDataType: entry.dataType }
      : {};
  };
  const overrideValues = new Map();

  /** @type {ReportEntry[]} */
  const report = entries.map((entry) => {
    const item = { shortName: entry.shortName, name: entry.name };
    const override = overrides.get(entry.shortName);

    if (override) {
      // Same conversion and checks as an SSM value, by SSM's data type (or the mapping's offline)
      const dataType = dataTypeOf(entry);
      try {
        overrideValues.set(entry.shortName, convertValue(override.text, dataType));
        return withFields(item, { status: "override", dataType, overrideSource: override.source, ...mismatch(entry) });
      } catch (error) {
        const reason = `${error.message} (override from ${override.source === "env" ? "env variable" : "code"})`;
        failures.push({ name: entry.name, dataType, reason });
        return withFields(item, { status: "invalid", dataType, overrideSource: override.source, reason });
      }
    }

    if (!withValues.parameters.has(entry.name)) {
      return withFields(item, { status: entry.hasDefault ? "default" : entry.required ? "missing" : "absent" });
    }
    const dataType = dataTypeOf(entry);
    const failure = failureByName.get(entry.name);
    return failure
      ? withFields(item, { status: "invalid", dataType, reason: failure.reason, ...mismatch(entry) })
      : withFields(item, { status: "found", dataType, ...mismatch(entry) });
  });

  return { entries, values, overrideValues, failures, report };
}

/**
 * Fetch, check and convert every mapped parameter.
 * @param {FetchOptions} options
 * @returns {Promise<Snapshot>}
 * @throws {ParametersNotFoundError} If a required parameter is missing.
 * @throws {InvalidValueError} If a value or override doesn't match its data type.
 */
async function loadSnapshot(options) {
  const { entries, values, overrideValues, failures, report } = await inspectParameters(options);

  const missingRequired = [...new Set(report.filter((item) => item.status === "missing").map((item) => item.name))];
  if (missingRequired.length) throw new ParametersNotFoundError(missingRequired);
  if (failures.length) throw new InvalidValueError(failures);

  const snapshot = {
    values: new Map(),
    absent: new Set(),
    defaulted: [],
    overridden: [],
    dataTypeMismatches: report
      .filter((item) => item.declaredDataType)
      .map((item) => `${item.shortName} (mapping: ${item.declaredDataType}, SSM: ${item.dataType})`),
  };
  entries.forEach((entry, index) => {
    switch (report[index].status) {
      case "found":
        snapshot.values.set(entry.shortName, new Secret(values.get(entry.name)));
        break;
      case "override":
        snapshot.values.set(entry.shortName, new Secret(overrideValues.get(entry.shortName)));
        snapshot.overridden.push(entry.shortName);
        break;
      case "default":
        snapshot.values.set(entry.shortName, new Secret(deepFreeze(entry.defaultValue)));
        snapshot.defaulted.push(entry.shortName);
        break;
      default:
        snapshot.absent.add(entry.shortName);
    }
  });
  return snapshot;
}

module.exports = { inspectParameters, loadSnapshot };
