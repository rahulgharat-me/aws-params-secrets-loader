"use strict";

/**
 * Fetches and checks every mapped parameter, producing either a report (for the CLI) or a
 * snapshot of values (for the store). Shared, so both apply exactly the same rules.
 * @module snapshot
 */

const { resolveNames } = require("./mapping");
const { convertParameters, convertSecret, convertValue } = require("./convert");
const { InvalidValueError, ParametersNotFoundError, SecretsUnavailableError } = require("./errors");
const { Secret } = require("./secret");
const { collectOverrides } = require("./overrides");
const { getParametersByName } = require("./aws/get-parameters");
const { getSecretsByName } = require("./aws/get-secrets");
const { deepFreeze } = require("./utils/object");

/**
 * @typedef {object} FetchOptions
 * @property {string} env
 * @property {import("./mapping").ParameterMapping} mapping
 * @property {{ send: Function }} client The SSM client.
 * @property {() => { send: Function }} getSecretsClient Called only when there are secrets to fetch.
 * @property {import("./logger").Logger} logger
 * @property {number} [maxConcurrency]
 * @property {import("./overrides").OverrideOptions} [overrideOptions] Local overrides (code and env variables).
 * @property {string[]} [only] Short names to fetch. Default: every one. The whole mapping is still checked.
 * @property {boolean} [offline] Make no AWS calls: values come only from overrides and defaults.
 *
 * @typedef {"found" | "override" | "default" | "absent" | "missing" | "unavailable" | "invalid"} EntryStatus
 *   found: in AWS with a valid value; override: a valid local override replaces the SSM value;
 *   default: not in SSM, default used; absent: not in SSM, no default; missing: not in SSM and
 *   required; invalid: the value (from SSM or an override) doesn't match its data type;
 *   unavailable: a secret that can't be read.
 *
 * @typedef {object} ReportEntry
 * @property {string} shortName
 * @property {string} name Full SSM or secret name.
 * @property {EntryStatus} status
 * @property {"secrets-manager"} [source] Set for secrets.
 * @property {string} [dataType] The data type used: SSM's when the parameter is in SSM, otherwise the
 *   mapping's `dataType`, otherwise "text".
 * @property {string} [declaredDataType] The mapping's `dataType`, when it differs from SSM's.
 * @property {"code" | "env"} [overrideSource] Where an override came from.
 * @property {string} [reason] Why the value is invalid or unavailable. Never includes the value.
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

/** @param {string} reason @param {{ source: "code" | "env" }} override */
const withOverrideSource = (reason, { source }) =>
  `${reason} (override from ${source === "env" ? "env variable" : "code"})`;

/**
 * Fetch and check everything, without throwing on missing or invalid parameters.
 * Overridden parameters are fetched without decryption, only to learn their data type.
 * @param {FetchOptions} options
 */
async function inspectParameters({
  env,
  mapping,
  client,
  getSecretsClient,
  logger,
  maxConcurrency,
  overrideOptions = {},
  only,
  offline = false,
}) {
  const resolved = resolveNames({ env, mapping });
  const overrides = collectOverrides([...resolved.keys()], overrideOptions);
  const entries = [...resolved.values()].filter((entry) => !only || only.includes(entry.shortName));

  // Kept apart from here on: a secret and an SSM parameter may have the same full name
  const secretEntries = entries.filter((entry) => entry.group === "secrets");
  const ssmEntries = entries.filter((entry) => entry.group !== "secrets");

  // Two short names may point to the same name: fetch each name once
  const secretNames = new Set(
    secretEntries.filter((entry) => !overrides.has(entry.shortName)).map((entry) => entry.name)
  );
  const valueNames = new Set(ssmEntries.filter((entry) => !overrides.has(entry.shortName)).map((entry) => entry.name));
  const typeOnlyNames = new Set(
    ssmEntries
      .filter((entry) => overrides.has(entry.shortName) && !valueNames.has(entry.name))
      .map((entry) => entry.name)
  );
  const nothing = { parameters: new Map(), missing: [] };
  const fetchOptions = { client, logger, maxConcurrency };
  const noSecrets = { texts: new Map(), unavailable: new Map() };
  const fetchSecrets = !offline && secretNames.size > 0;
  // Before any request, so a missing SDK is reported first
  const secretsClient = fetchSecrets ? getSecretsClient() : null;
  const [withValues, typeOnly, secrets] = offline
    ? [nothing, nothing, noSecrets]
    : await Promise.all([
        getParametersByName([...valueNames], fetchOptions),
        getParametersByName([...typeOnlyNames], { ...fetchOptions, withDecryption: false }),
        fetchSecrets ? getSecretsByName([...secretNames], { ...fetchOptions, client: secretsClient }) : noSecrets,
      ]);

  const { values: ssmValues, failures } = convertParameters(withValues.parameters);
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
  /** Short name -> value, for every "found" and "override" entry. */
  const values = new Map();

  /** @returns {ReportEntry} */
  const reportSecret = ({ shortName, name, dataType, requiredKeys }) => {
    const item = { shortName, name, source: "secrets-manager" };
    const override = overrides.get(shortName);
    if (!override && !secrets.texts.has(name)) {
      const reason = secrets.unavailable.get(name) ?? "offline, and no override";
      return withFields(item, { status: "unavailable", reason });
    }
    const overrideSource = override ? { overrideSource: override.source } : {};
    try {
      values.set(shortName, convertSecret(override ? override.text : secrets.texts.get(name), dataType, requiredKeys));
      return withFields(item, { status: override ? "override" : "found", dataType, ...overrideSource });
    } catch (error) {
      const reason = override ? withOverrideSource(error.message, override) : error.message;
      failures.push({ name, dataType, reason });
      return withFields(item, { status: "invalid", dataType, ...overrideSource, reason });
    }
  };

  /** @type {ReportEntry[]} */
  const report = entries.map((entry) => {
    if (entry.group === "secrets") return reportSecret(entry);
    const item = { shortName: entry.shortName, name: entry.name };
    const override = overrides.get(entry.shortName);

    if (override) {
      // Same conversion and checks as an SSM value, by SSM's data type (or the mapping's offline)
      const dataType = dataTypeOf(entry);
      try {
        values.set(entry.shortName, convertValue(override.text, dataType));
        return withFields(item, { status: "override", dataType, overrideSource: override.source, ...mismatch(entry) });
      } catch (error) {
        const reason = withOverrideSource(error.message, override);
        failures.push({ name: entry.name, dataType, reason });
        return withFields(item, { status: "invalid", dataType, overrideSource: override.source, reason });
      }
    }

    if (!withValues.parameters.has(entry.name)) {
      return withFields(item, { status: entry.hasDefault ? "default" : entry.required ? "missing" : "absent" });
    }
    const dataType = dataTypeOf(entry);
    const failure = failureByName.get(entry.name);
    if (failure) {
      return withFields(item, { status: "invalid", dataType, reason: failure.reason, ...mismatch(entry) });
    }
    values.set(entry.shortName, ssmValues.get(entry.name));
    return withFields(item, { status: "found", dataType, ...mismatch(entry) });
  });

  return { entries, values, failures, report };
}

/**
 * Fetch, check and convert every mapped parameter.
 * @param {FetchOptions} options
 * @returns {Promise<Snapshot>}
 * @throws {ParametersNotFoundError} If a required parameter is missing.
 * @throws {SecretsUnavailableError} If a secret can't be read.
 * @throws {InvalidValueError} If a value or override doesn't match its data type.
 */
async function loadSnapshot(options) {
  const { entries, values, failures, report } = await inspectParameters(options);

  const missingRequired = [...new Set(report.filter((item) => item.status === "missing").map((item) => item.name))];
  if (missingRequired.length) throw new ParametersNotFoundError(missingRequired);
  const unavailable = new Map(
    report.filter((item) => item.status === "unavailable").map((item) => [item.name, item.reason])
  );
  if (unavailable.size) {
    throw new SecretsUnavailableError([...unavailable].map(([name, reason]) => ({ name, reason })));
  }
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
        snapshot.values.set(entry.shortName, new Secret(values.get(entry.shortName)));
        break;
      case "override":
        snapshot.values.set(entry.shortName, new Secret(values.get(entry.shortName)));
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
