"use strict";

/**
 * Turns the `logger` option into a logger with all four levels.
 * @module logger
 */

/**
 * @typedef {object} Logger
 * @property {(message: string) => void} debug
 * @property {(message: string) => void} info
 * @property {(message: string) => void} warn
 * @property {(message: string) => void} error
 */

const LEVELS = ["debug", "info", "warn", "error"];
const noop = () => {};

/** Logger that discards everything. */
const SILENT_LOGGER = Object.freeze(Object.fromEntries(LEVELS.map((level) => [level, noop])));

/** Call `log`, ignoring its errors: a broken logger must never fail a load or stop the app. */
function safely(log) {
  return (message) => {
    try {
      // An async logger fails with a rejected promise instead
      Promise.resolve(log(message)).catch(noop);
    } catch {
      // Nowhere left to report it
    }
  };
}

/**
 * @param {Partial<Logger> | false | null | undefined} logger
 *   `undefined` -> console; `false` or `null` -> silent; an object -> its methods, missing ones and errors ignored.
 * @returns {Logger}
 */
function createLogger(logger) {
  if (logger === undefined) logger = console;
  if (!logger) return SILENT_LOGGER;
  // Bind, so loggers that rely on `this` (pino, winston) keep working
  return Object.freeze(
    Object.fromEntries(
      LEVELS.map((level) => [level, typeof logger[level] === "function" ? safely(logger[level].bind(logger)) : noop])
    )
  );
}

module.exports = { createLogger, SILENT_LOGGER };
