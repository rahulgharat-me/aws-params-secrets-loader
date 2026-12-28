"use strict";

/**
 * Fetches parameters from SSM in batches, with bounded concurrency.
 * @module aws/get-parameters
 */

const { LOG_PREFIX, SSM_BATCH_SIZE, DEFAULT_MAX_CONCURRENCY } = require("../constants");
const { chunk, runWithLimit } = require("../utils/concurrency");
const { loadSdk } = require("./client");
const { sendWithDeadline } = require("./send");

/**
 * Fetch parameters by full SSM name.
 * @param {string[]} names Full SSM names, without duplicates.
 * @param {object} options
 * @param {{ send: Function }} options.client An SSMClient, or anything with a compatible `send`.
 * @param {import("../logger").Logger} options.logger
 * @param {number} [options.maxConcurrency]
 * @param {boolean} [options.withDecryption] Decrypt SecureStrings. Default: true. Pass false when only
 *   the metadata (such as the data type) is needed: the secret is then never downloaded in clear.
 * @returns {Promise<{ parameters: Map<string, import("@aws-sdk/client-ssm").Parameter>, missing: string[] }>}
 *   `parameters`: full name -> parameter, for every name found. `missing`: names that don't exist.
 */
async function getParametersByName(
  names,
  { client, logger, maxConcurrency = DEFAULT_MAX_CONCURRENCY, withDecryption = true }
) {
  if (names.length === 0) return { parameters: new Map(), missing: [] };
  const { GetParametersCommand } = loadSdk();
  const batches = chunk(names, SSM_BATCH_SIZE);
  logger.debug(`${LOG_PREFIX} Fetching ${names.length} parameter(s) in ${batches.length} request(s)`);

  const responses = await runWithLimit(
    batches.map(
      (batch) => () =>
        sendWithDeadline(client, new GetParametersCommand({ Names: batch, WithDecryption: withDecryption }))
    ),
    maxConcurrency
  );

  const parameters = new Map();
  const missing = [];
  for (const response of responses) {
    for (const parameter of response.Parameters ?? []) parameters.set(parameter.Name, parameter);
    missing.push(...(response.InvalidParameters ?? []));
  }
  return { parameters, missing };
}

module.exports = { getParametersByName };
