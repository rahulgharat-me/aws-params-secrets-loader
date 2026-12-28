"use strict";

/**
 * Fixed values used across the package: AWS service limits and package defaults.
 * @module constants
 */

/** Prefix of every log message. */
const LOG_PREFIX = "[aws-params-secrets-loader]";

/** Most names SSM accepts in one GetParameters request. */
const SSM_BATCH_SIZE = 10;

/** Most secrets Secrets Manager accepts in one BatchGetSecretValue request. */
const SECRETS_BATCH_SIZE = 20;

/** Longest secret name Secrets Manager accepts. */
const SECRET_MAX_NAME_LENGTH = 512;

/** How a secret's text is read: as a JSON object (the default), or as it is. */
const SECRET_DATA_TYPES = Object.freeze(["json", "text"]);

/** Longest fully qualified parameter name SSM accepts (without the ARN part). */
const SSM_MAX_NAME_LENGTH = 1011;

/** Deepest parameter hierarchy SSM accepts. */
const SSM_MAX_DEPTH = 15;

/**
 * Default number of requests in flight, for each AWS service.
 * Stays under the SSM quota (40 requests/second, shared per account and region).
 */
const DEFAULT_MAX_CONCURRENCY = 10;

/**
 * Defaults for the AWS clients this package creates.
 * 3 attempts keeps a failing startup quick instead of retrying for tens of seconds;
 * "adaptive" slows the send rate when SSM throttles.
 */
const DEFAULT_CLIENT_CONFIG = Object.freeze({ maxAttempts: 3, retryMode: "adaptive" });

/**
 * Default timeouts for each attempt, in milliseconds. The SDK has none, so a silent network would hang
 * the app forever. Without throwOnRequestTimeout the SDK only logs a warning and keeps waiting.
 */
const DEFAULT_REQUEST_HANDLER = Object.freeze({
  connectionTimeout: 5000,
  requestTimeout: 5000,
  throwOnRequestTimeout: true,
});

/** Longest one request may take in total, with every retry, in milliseconds. */
const REQUEST_DEADLINE = 30000;

/**
 * Shortest allowed background refresh interval, in milliseconds. Refreshing more often than
 * this would spend the account-wide SSM quota for little benefit.
 */
const MIN_REFRESH_INTERVAL = 1000;

/** Longest delay a Node timer accepts, in milliseconds (about 24.8 days). It runs a longer one every 1 ms. */
const MAX_REFRESH_INTERVAL = 2147483647;

/**
 * How long after a successful refresh by name the same name is not fetched again, in milliseconds.
 * An app that refreshes on every 401 would otherwise spend the account-wide SSM quota when a key is really wrong.
 */
const NAMED_REFRESH_GAP = 5000;

/** Prefix of override env variables when `envOverrides: true`: "mysql-host" -> CONFIG_OVERRIDE_MYSQL_HOST. */
const DEFAULT_ENV_OVERRIDE_PREFIX = "CONFIG_OVERRIDE_";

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
  SECRETS_BATCH_SIZE,
  SECRET_MAX_NAME_LENGTH,
  SECRET_DATA_TYPES,
  SSM_MAX_NAME_LENGTH,
  SSM_MAX_DEPTH,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_CLIENT_CONFIG,
  DEFAULT_REQUEST_HANDLER,
  REQUEST_DEADLINE,
  MIN_REFRESH_INTERVAL,
  MAX_REFRESH_INTERVAL,
  NAMED_REFRESH_GAP,
  DEFAULT_ENV_OVERRIDE_PREFIX,
  SSM_DATA_TYPES,
};
