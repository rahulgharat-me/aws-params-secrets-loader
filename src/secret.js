"use strict";

/**
 * A wrapper that keeps sensitive values out of logs, error reports and JSON.
 * @module secret
 */

const INSPECT = Symbol.for("nodejs.util.inspect.custom");
const MASK = "****";

/**
 * Holds a sensitive value. Printing, stringifying, serializing or interpolating a Secret
 * gives "****"; only {@link Secret#reveal} returns the value. The value lives in a private
 * field, so copies of objects holding Secrets (spread, structuredClone, loggers) stay masked.
 * @template [T=unknown]
 */
class Secret {
  /** @type {T} */
  #value;

  /** @param {T} value */
  constructor(value) {
    this.#value = value;
    Object.freeze(this);
  }

  /**
   * The real value. Call it at the point of use only (for example when passing a password
   * to a database client), and never log the result.
   * @returns {T}
   */
  reveal() {
    return this.#value;
  }

  /** @returns {string} Always "****". */
  toString() {
    return MASK;
  }

  /** @returns {string} Always "****". */
  toJSON() {
    return MASK;
  }

  /** Used by console.log and util.inspect. */
  [INSPECT]() {
    return `Secret(${MASK})`;
  }
}

module.exports = { Secret };
