"use strict";

/**
 * Fixed values used across the package: SSM service limits and package defaults.
 * @module constants
 */

/** Prefix of every log message. */
const LOG_PREFIX = "[ssm-runtime-config]";

/** Most names SSM accepts in one GetParameters request. */
const SSM_BATCH_SIZE = 10;

/** Longest fully qualified parameter name SSM accepts (without the ARN part). */
const SSM_MAX_NAME_LENGTH = 1011;

/** Deepest parameter hierarchy SSM accepts. */
const SSM_MAX_DEPTH = 15;

/**
 * Default number of GetParameters requests in flight.
 * Stays under the SSM quota (40 requests/second, shared per account and region).
 */
const DEFAULT_MAX_CONCURRENCY = 10;

/**
 * Defaults for the SSMClient this package creates.
 * 3 attempts keeps a failing startup quick instead of retrying for tens of seconds;
 * "adaptive" slows the send rate when SSM throttles.
 */
const DEFAULT_CLIENT_CONFIG = Object.freeze({ maxAttempts: 3, retryMode: "adaptive" });

/**
 * Shortest allowed background refresh interval, in milliseconds. Refreshing more often than
 * this would spend the account-wide SSM quota for little benefit.
 */
const MIN_REFRESH_INTERVAL = 1000;

/** Prefix of override env variables when `envOverrides: true`: "mysql-host" -> SSM_OVERRIDE_MYSQL_HOST. */
const DEFAULT_ENV_OVERRIDE_PREFIX = "SSM_OVERRIDE_";

/** Every data type SSM accepts for a parameter (PutParameter's DataType). */
const SSM_DATA_TYPES = Object.freeze([
  "text",
  "aws:ec2:image",
  "aws:ssm:integration",
  "aws:region",
  "aws:account:id",
  "boolean",
  "integer",
  "float",
  "binary",
  "hostname",
  "email",
  "ipv4-address",
  "ipv6-address",
  "url",
  "json",
  "jsonc",
]);

module.exports = {
  LOG_PREFIX,
  SSM_BATCH_SIZE,
  SSM_MAX_NAME_LENGTH,
  SSM_MAX_DEPTH,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_CLIENT_CONFIG,
  MIN_REFRESH_INTERVAL,
  DEFAULT_ENV_OVERRIDE_PREFIX,
  SSM_DATA_TYPES,
};
