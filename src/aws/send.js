"use strict";

/**
 * Sends one AWS request with a hard deadline, so a load or refresh always settles.
 * @module aws/send
 */

const { LOG_PREFIX, REQUEST_DEADLINE } = require("../constants");

/**
 * The client's own timeouts cover each attempt. This covers everything else that could wait
 * forever: your own client without timeouts, a stalled response, or a stuck credentials provider.
 * @param {{ send: Function }} client
 * @param {object} command
 * @returns {Promise<any>} The response.
 */
async function sendWithDeadline(client, command) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${LOG_PREFIX} no answer from AWS within ${REQUEST_DEADLINE / 1000}s`);
      error.name = "TimeoutError";
      reject(error);
      controller.abort();
    }, REQUEST_DEADLINE);
  });
  try {
    return await Promise.race([client.send(command, { abortSignal: controller.signal }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { sendWithDeadline };
