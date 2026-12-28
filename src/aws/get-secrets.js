"use strict";

/**
 * Fetches secrets from AWS Secrets Manager in batches, with bounded concurrency.
 * @module aws/get-secrets
 */

const { LOG_PREFIX, SECRETS_BATCH_SIZE, DEFAULT_MAX_CONCURRENCY } = require("../constants");
const { chunk, runWithLimit } = require("../utils/concurrency");
const { loadSecretsSdk } = require("./client");
const { sendWithDeadline } = require("./send");

/** Fetch one batch, following NextToken: AWS may split a large response. */
async function fetchBatch(client, names) {
  const { BatchGetSecretValueCommand } = loadSecretsSdk();
  const secrets = [];
  const errors = [];
  let NextToken;
  do {
    const response = await sendWithDeadline(client, new BatchGetSecretValueCommand({ SecretIdList: names, NextToken }));
    secrets.push(...(response.SecretValues ?? []));
    errors.push(...(response.Errors ?? []));
    NextToken = response.NextToken;
  } while (NextToken);
  return { secrets, errors };
}

/** @param {{ ErrorCode?: string, Message?: string }} error */
function describeError({ ErrorCode, Message }) {
  return ErrorCode === "ResourceNotFoundException" ? "not found" : `${ErrorCode}: ${Message}`;
}

/**
 * Fetch secrets by full name.
 * @param {string[]} names Full secret names, without duplicates.
 * @param {object} options
 * @param {{ send: Function }} options.client A SecretsManagerClient, or anything with a compatible `send`.
 * @param {import("../logger").Logger} options.logger
 * @param {number} [options.maxConcurrency]
 * @returns {Promise<{ texts: Map<string, string>, unavailable: Map<string, string> }>}
 *   `texts`: full name -> secret text. `unavailable`: full name -> why there is no text. Every name is in one of them.
 */
async function getSecretsByName(names, { client, logger, maxConcurrency = DEFAULT_MAX_CONCURRENCY }) {
  const batches = chunk(names, SECRETS_BATCH_SIZE);
  logger.debug(`${LOG_PREFIX} Fetching ${names.length} secret(s) in ${batches.length} request(s)`);
  const responses = await runWithLimit(
    batches.map((batch) => () => fetchBatch(client, batch)),
    maxConcurrency
  );

  const texts = new Map();
  const unavailable = new Map();
  for (const { secrets, errors } of responses) {
    for (const { Name, SecretString } of secrets) {
      if (typeof SecretString === "string") texts.set(Name, SecretString);
      else unavailable.set(Name, "it is a binary secret, only text is supported");
    }
    for (const error of errors) unavailable.set(error.SecretId, describeError(error));
  }
  for (const name of names) {
    if (!texts.has(name) && !unavailable.has(name)) {
      unavailable.set(name, "not returned by Secrets Manager (missing, or access denied)");
    }
  }
  return { texts, unavailable };
}

module.exports = { getSecretsByName };
