"use strict";

/**
 * Error classes thrown by this package. Every one extends {@link AwsParamsSecretsLoaderError}
 * and carries a stable `code`, so callers can tell failures apart without parsing messages.
 * No error ever includes a parameter value: values may be decrypted secrets.
 * @module errors
 */

const bullet = (lines) => lines.map((line) => `\n  ${line}`).join("");

/** Base class of every error this package throws. */
class AwsParamsSecretsLoaderError extends Error {
  /**
   * @param {string} message
   * @param {string} code Stable identifier, e.g. "ERR_PARAMETERS_NOT_FOUND".
   */
  constructor(message, code) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The parameters mapping or `env` breaks a rule. Checked before any AWS call. */
class InvalidMappingError extends AwsParamsSecretsLoaderError {
  /** @param {string[]} problems One entry per rule broken. */
  constructor(problems) {
    super(`Invalid parameters mapping:${bullet(problems)}`, "ERR_INVALID_MAPPING");
    this.problems = problems;
  }
}

/** One or more mapped parameters don't exist in SSM. */
class ParametersNotFoundError extends AwsParamsSecretsLoaderError {
  /** @param {string[]} names Full SSM names that were not found. */
  constructor(names) {
    super(`Parameters not found: ${names.join(", ")}`, "ERR_PARAMETERS_NOT_FOUND");
    this.names = names;
  }
}

/** One or more values don't match their SSM data type. */
class InvalidValueError extends AwsParamsSecretsLoaderError {
  /** @param {{ name: string, dataType: string, reason: string }[]} failures */
  constructor(failures) {
    const lines = failures.map(({ name, dataType, reason }) => `${name} (${dataType}): ${reason}`);
    super(`Parameter values don't match their data type:${bullet(lines)}`, "ERR_INVALID_VALUE");
    this.failures = failures;
  }
}

/** One or more secrets can't be read from Secrets Manager: missing, denied, or not text. */
class SecretsUnavailableError extends AwsParamsSecretsLoaderError {
  /** @param {{ name: string, reason: string }[]} failures */
  constructor(failures) {
    super(
      `Secrets unavailable:${bullet(failures.map(({ name, reason }) => `${name}: ${reason}`))}`,
      "ERR_SECRETS_UNAVAILABLE"
    );
    this.failures = failures;
  }
}

/** `load` was called again with a different `env` or mapping. */
class LoadConflictError extends AwsParamsSecretsLoaderError {
  constructor(message) {
    super(message, "ERR_LOAD_CONFLICT");
  }
}

/** A value was read before loading finished. */
class NotLoadedError extends AwsParamsSecretsLoaderError {
  constructor() {
    super("Parameters not loaded yet: call loadParameters() at startup first.", "ERR_NOT_LOADED");
  }
}

/** A value was read by a short name that isn't in the mapping. */
class UnknownParameterError extends AwsParamsSecretsLoaderError {
  /** @param {string} shortName */
  constructor(shortName) {
    super(`Unknown parameter "${shortName}": add it to the parameters mapping`, "ERR_UNKNOWN_PARAMETER");
    this.shortName = shortName;
  }
}

module.exports = {
  AwsParamsSecretsLoaderError,
  InvalidMappingError,
  ParametersNotFoundError,
  InvalidValueError,
  SecretsUnavailableError,
  LoadConflictError,
  NotLoadedError,
  UnknownParameterError,
};
