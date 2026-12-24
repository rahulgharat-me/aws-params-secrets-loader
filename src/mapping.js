"use strict";

/**
 * Checks the app's parameters mapping and turns its short names into full SSM names:
 *
 *   shared: { short: "name" }      -> /<env>/shared/name
 *   app:    { short: "name" }      -> /<env>/<appPrefix>/name
 *   custom: { short: "path/name" } -> /<env>/path/name   (leading "/" optional)
 *
 * Every parameter is optional unless marked required. An entry is either the SSM name, or an
 * object that also marks it required or gives a default:
 *
 *   { short: "ssm-name" }                             missing -> no value
 *   { short: { name: "ssm-name", required: true } }   missing -> load fails
 *   { short: { name: "ssm-name", default: 30 } }      missing -> 30
 *   { short: { name: "ssm-name", dataType: "integer" } }  the SSM data type, needed to override offline
 *
 * Every problem is collected and reported in one error, before any AWS call.
 * @module mapping
 */

const { SSM_DATA_TYPES, SSM_MAX_DEPTH, SSM_MAX_NAME_LENGTH } = require("./constants");
const { InvalidMappingError } = require("./errors");
const { isPlainObject } = require("./utils/object");

/** Characters SSM allows in a parameter name. */
const NAME_PATTERN = /^[a-zA-Z0-9_.\-/]+$/;
/** One path segment (env, appPrefix): the same characters, without "/". */
const SEGMENT_PATTERN = /^[a-zA-Z0-9_.-]+$/;

const GROUPS = Object.freeze(["shared", "app", "custom"]);
const MAPPING_KEYS = Object.freeze(["appPrefix", ...GROUPS]);
const ENTRY_KEYS = Object.freeze(["name", "required", "default", "dataType"]);

/**
 * @typedef {{ name: string, required?: boolean, default?: unknown, dataType?: string }} ParameterEntry
 * @typedef {Record<string, string | ParameterEntry>} ParameterGroup Short name -> SSM name or entry.
 * @typedef {{ appPrefix?: string, shared?: ParameterGroup, app?: ParameterGroup, custom?: ParameterGroup }} ParameterMapping
 *
 * @typedef {object} ResolvedEntry
 * @property {string} shortName
 * @property {string} name Full SSM name.
 * @property {"shared" | "app" | "custom"} group
 * @property {boolean} required True when a missing parameter must fail the load.
 * @property {boolean} hasDefault
 * @property {unknown} [defaultValue]
 * @property {string} [dataType] Data type declared in the mapping (used offline; SSM's wins online).
 */

/** @param {string} name */
const stripLeadingSlashes = (name) => name.replace(/^\/+/, "");

/** @param {unknown} value */
function isSegment(value) {
  return typeof value === "string" && SEGMENT_PATTERN.test(value);
}

/**
 * Bring an entry to one form.
 * @returns {{ name: unknown, required: boolean, hasDefault: boolean, defaultValue?: unknown, dataType?: string, problems: string[] }}
 */
function normalizeEntry(entry) {
  if (!isPlainObject(entry)) {
    // A string is the SSM name; anything else is reported by checkName
    return { name: entry, required: false, hasDefault: false, problems: [] };
  }

  const problems = [];
  for (const key of Object.keys(entry)) {
    if (key === "optional") {
      problems.push(
        `unknown option "optional": parameters are optional by default, mark required ones with "required: true"`
      );
    } else if (!ENTRY_KEYS.includes(key)) {
      problems.push(`unknown option "${key}" (expected: ${ENTRY_KEYS.join(", ")})`);
    }
  }
  if (entry.required !== undefined && typeof entry.required !== "boolean") {
    problems.push(`"required" must be true or false`);
  }
  const hasDefault = Object.hasOwn(entry, "default");
  if (hasDefault && entry.default === undefined) problems.push(`"default" must not be undefined`);
  if (hasDefault && entry.required === true) {
    problems.push(`can't be both "required" and have a "default" (the default would never be used)`);
  }
  if (entry.dataType !== undefined && !SSM_DATA_TYPES.includes(entry.dataType)) {
    problems.push(
      `has unknown dataType ${JSON.stringify(entry.dataType)} (expected one of: ${SSM_DATA_TYPES.join(", ")})`
    );
  }

  return {
    name: entry.name,
    required: entry.required === true,
    hasDefault,
    defaultValue: entry.default,
    dataType: entry.dataType,
    problems,
  };
}

/** @returns {string | null} What's wrong with one SSM name, or null. */
function checkName(group, name) {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    return `has invalid SSM name ${JSON.stringify(name)} (allowed: letters, digits, _ . - /)`;
  }
  if (group !== "custom" && name.startsWith("/")) {
    return `SSM name must not start with "/" (the path is added for you)`;
  }
  if (/\/\/|\/$/.test(stripLeadingSlashes(name))) {
    return `SSM name must not contain "//" or end with "/"`;
  }
  return null;
}

/** @returns {string | null} What's wrong with one full SSM name against SSM limits, or null. */
function checkLimits(fullName) {
  if (fullName.length > SSM_MAX_NAME_LENGTH) return `SSM name is longer than ${SSM_MAX_NAME_LENGTH} characters`;
  // A full name starts with "/", so the number of "/" is the number of levels
  if (fullName.split("/").length - 1 > SSM_MAX_DEPTH) return `SSM name is deeper than ${SSM_MAX_DEPTH} levels`;
  return null;
}

/** Problems with the mapping's top-level keys and appPrefix. */
function checkShape(mapping, groups) {
  const problems = [];
  for (const key of Object.keys(mapping)) {
    if (!MAPPING_KEYS.includes(key)) {
      problems.push(`unknown key "${key}" (expected: ${MAPPING_KEYS.join(", ")})`);
    }
  }

  // appPrefix is only needed when there are app parameters, but must be valid if given
  const { appPrefix } = mapping;
  const hasAppParameters = isPlainObject(groups.app) && Object.keys(groups.app).length > 0;
  if ((hasAppParameters || appPrefix !== undefined) && !isSegment(appPrefix)) {
    problems.push(`invalid appPrefix ${JSON.stringify(appPrefix)} (allowed: letters, digits, _ . -)`);
  }
  return problems;
}

/**
 * Check every group's entries, plus short names reused across groups.
 * @returns {{ problems: string[], entries: Array<{ group: string, shortName: string } & ReturnType<typeof normalizeEntry>> }}
 */
function checkGroups(groups) {
  const problems = [];
  const entries = [];
  const groupByShortName = new Map();

  for (const [group, groupEntries] of Object.entries(groups)) {
    if (!isPlainObject(groupEntries)) {
      problems.push(`${group}: must be an object of { shortName: "ssm-name" }`);
      continue;
    }
    for (const [shortName, rawEntry] of Object.entries(groupEntries)) {
      if (shortName.trim() === "") problems.push(`${group}: empty short name`);

      const entry = normalizeEntry(rawEntry);
      const nameProblem = checkName(group, entry.name);
      for (const problem of [nameProblem, ...entry.problems].filter(Boolean)) {
        problems.push(`${group}: "${shortName}" ${problem}`);
      }

      // A key can appear only once in a JS object, so duplicates can only come from another group
      if (groupByShortName.has(shortName)) {
        problems.push(`short name "${shortName}" is used in both ${groupByShortName.get(shortName)} and ${group}`);
      }
      groupByShortName.set(shortName, group);
      entries.push({ group, shortName, ...entry });
    }
  }
  return { problems, entries };
}

/**
 * Check the mapping and resolve every short name.
 * @param {{ env: string, mapping: ParameterMapping }} input
 * @returns {Map<string, ResolvedEntry>} Short name -> resolved entry, in mapping order.
 * @throws {TypeError} If `env` or `mapping` has the wrong form.
 * @throws {InvalidMappingError} Listing every rule the mapping breaks.
 */
function resolveNames({ env, mapping }) {
  if (!isSegment(env)) {
    throw new TypeError(`Invalid env ${JSON.stringify(env)} (allowed: letters, digits, _ . -)`);
  }
  if (!isPlainObject(mapping)) {
    throw new TypeError("Provide parameters: { appPrefix, shared, app, custom }.");
  }

  const groups = Object.fromEntries(GROUPS.map((group) => [group, mapping[group] ?? {}]));
  const checked = checkGroups(groups);
  const problems = [...checkShape(mapping, groups), ...checked.problems];
  if (problems.length) throw new InvalidMappingError(problems);

  const basePath = { shared: `/${env}/shared/`, app: `/${env}/${mapping.appPrefix}/`, custom: `/${env}/` };
  const resolved = new Map();
  for (const { group, shortName, name, required, hasDefault, defaultValue, dataType } of checked.entries) {
    const fullName = basePath[group] + stripLeadingSlashes(name);
    const limitProblem = checkLimits(fullName);
    if (limitProblem) problems.push(`"${shortName}": ${limitProblem}`);
    resolved.set(shortName, { shortName, name: fullName, group, required, hasDefault, defaultValue, dataType });
  }
  if (resolved.size === 0) problems.push("no parameters: add at least one to shared, app or custom");
  if (problems.length) throw new InvalidMappingError(problems);

  return resolved;
}

module.exports = { resolveNames };
