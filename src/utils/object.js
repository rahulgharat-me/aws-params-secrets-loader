"use strict";

/**
 * Small object helpers.
 * @module utils/object
 */

/**
 * Whether `value` is a plain object literal (not null, an array, a class instance or a Map).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * Freeze `value` and everything it contains, in place.
 * @template T
 * @param {T} value
 * @returns {T} The same value, now immutable.
 */
function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

module.exports = { isPlainObject, deepFreeze };
