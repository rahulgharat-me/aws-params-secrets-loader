"use strict";

/**
 * Converts SSM values, which SSM always returns as strings, to JavaScript values by their
 * SSM data type, and secrets by the data type in the mapping. SSM rules follow the formats SSM accepts on save:
 * https://docs.aws.amazon.com/systems-manager/latest/userguide/parameter-store-data-types.html
 *
 * Errors never include the value: it may be a decrypted SecureString.
 * @module convert
 */

const { InvalidValueError } = require("./errors");
const { deepFreeze, isPlainObject } = require("./utils/object");

const BOOLEANS = Object.freeze({
  true: true,
  True: true,
  TRUE: true,
  1: true,
  false: false,
  False: false,
  FALSE: false,
  0: false,
});
/** Signed integer without leading zeros, "+" or decimal point. */
const INTEGER_PATTERN = /^-?(0|[1-9][0-9]*)$/;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/** Data type -> converter. Any data type not listed is returned as the original string. */
const CONVERTERS = Object.freeze({
  boolean(value) {
    if (!Object.hasOwn(BOOLEANS, value)) throw new Error("not a valid boolean");
    return BOOLEANS[value];
  },

  integer(value) {
    const number = Number(value);
    if (!INTEGER_PATTERN.test(value) || number < INT32_MIN || number > INT32_MAX) {
      throw new Error("not a valid 32-bit integer");
    }
    return number;
  },

  float(value) {
    const number = Number(value);
    if (value.trim() === "" || !Number.isFinite(number)) throw new Error("not a valid float");
    return number;
  },

  json(value) {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      // JSON.parse's own message quotes the input, which may be secret
      throw new Error("not valid JSON");
    }
    // Frozen, so no module can change shared config
    return deepFreeze(parsed);
  },

  // Deliberately kept as strings (no entry here):
  //   jsonc           comments are returned as written; needs a JSONC-aware parser
  //   binary          leading zeros are significant ("0011")
  //   aws:account:id  12 digits, may start with 0
  //   text, hostname, email, url, ipv4-address, ipv6-address, aws:region, aws:ec2:image,
  //   aws:ssm:integration, and any data type added later
});

/**
 * Convert one value by its data type.
 * @param {string} value
 * @param {string} [dataType] SSM data type; defaults to text.
 * @returns {unknown}
 * @throws {Error} With a reason that never includes the value.
 */
function convertValue(value, dataType) {
  const converter = Object.hasOwn(CONVERTERS, dataType) ? CONVERTERS[dataType] : null;
  return converter ? converter(value) : value;
}

/**
 * Convert a secret's text: "json" gives the frozen object as stored, "text" the text as it is.
 * @param {string} text
 * @param {"json" | "text"} dataType
 * @param {string[]} [requiredKeys] Keys the object must have, with a value other than null.
 * @returns {unknown}
 * @throws {Error} With a reason that never includes the value.
 */
function convertSecret(text, dataType, requiredKeys = []) {
  if (dataType === "text") return text;
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Reported below. JSON.parse's own message quotes the input
  }
  if (!isPlainObject(parsed)) throw new Error('not a JSON object (if it is plain text, set dataType: "text")');
  const missing = requiredKeys.filter((key) => !Object.hasOwn(parsed, key) || parsed[key] === null);
  if (missing.length) throw new Error(`missing required key(s): ${missing.join(", ")}`);
  return deepFreeze(parsed);
}

/**
 * Convert every parameter, collecting failures instead of throwing.
 * @param {Map<string, { Value: string, DataType?: string }>} parameters Full name -> SSM parameter.
 * @returns {{ values: Map<string, unknown>, failures: Array<{ name: string, dataType: string, reason: string }> }}
 */
function convertParameters(parameters) {
  const values = new Map();
  const failures = [];
  for (const [name, { Value, DataType }] of parameters) {
    try {
      values.set(name, convertValue(Value, DataType));
    } catch (error) {
      failures.push({ name, dataType: DataType, reason: error.message });
    }
  }
  return { values, failures };
}

/**
 * Convert every parameter, reporting all failures at once.
 * @param {Map<string, { Value: string, DataType?: string }>} parameters Full name -> SSM parameter.
 * @returns {Map<string, unknown>} Full name -> converted value.
 * @throws {InvalidValueError}
 */
function convertAll(parameters) {
  const { values, failures } = convertParameters(parameters);
  if (failures.length) throw new InvalidValueError(failures);
  return values;
}

module.exports = { convertValue, convertSecret, convertParameters, convertAll };
