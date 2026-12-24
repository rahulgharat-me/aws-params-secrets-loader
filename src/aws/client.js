"use strict";

/**
 * Creates and instruments the SSM client.
 * @module aws/client
 */

const { DEFAULT_CLIENT_CONFIG, LOG_PREFIX } = require("../constants");

const THROTTLE_MIDDLEWARE_NAME = "ssmRuntimeConfigThrottleLogger";

/** Clients that already have the throttle logger, so it is added once per client. */
const instrumentedClients = new WeakSet();

/**
 * The AWS SDK, loaded on first use so that importing this package never loads it.
 * @returns {typeof import("@aws-sdk/client-ssm")}
 */
function loadSdk() {
  return require("@aws-sdk/client-ssm");
}

/**
 * Create an SSMClient. Region and credentials come from `clientConfig`, or else from the
 * SDK's default chain (environment, AWS_PROFILE, SSO, IAM roles).
 * @param {import("@aws-sdk/client-ssm").SSMClientConfig} [clientConfig]
 * @returns {import("@aws-sdk/client-ssm").SSMClient}
 */
function createClient(clientConfig = {}) {
  const { SSMClient } = loadSdk();
  return new SSMClient({ ...DEFAULT_CLIENT_CONFIG, ...clientConfig });
}

/** @param {any} error */
function isThrottlingError(error) {
  return error?.name === "ThrottlingException" || error?.$metadata?.httpStatusCode === 429;
}

/**
 * Log a warning on every throttled attempt. The middleware runs inside the SDK retry loop,
 * so each retry is reported. Clients without a middleware stack (test doubles) are skipped.
 * @param {{ middlewareStack?: any }} client
 * @param {import("../logger").Logger} logger
 */
function addThrottleLogging(client, logger) {
  if (!client.middlewareStack || instrumentedClients.has(client)) return;
  instrumentedClients.add(client);

  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (error) {
        if (isThrottlingError(error)) {
          logger.warn(`${LOG_PREFIX} Throttled on ${context.commandName}, retrying: ${error.message}`);
        }
        throw error;
      }
    },
    { step: "finalizeRequest", priority: "low", name: THROTTLE_MIDDLEWARE_NAME }
  );
}

module.exports = { loadSdk, createClient, addThrottleLogging };
