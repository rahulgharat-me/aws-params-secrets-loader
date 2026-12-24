"use strict";

/**
 * A stand-in for SSMClient that serves GetParameters from memory.
 * @param {Record<string, { Value: string, DataType?: string }>} data Full SSM name -> parameter.
 * @param {{ onSend?: (names: string[]) => unknown }} [hooks] Called before each response; may throw.
 */
function createFakeClient(data, { onSend } = {}) {
  const calls = [];
  return {
    calls,
    async send(command) {
      const names = command.input.Names;
      calls.push(names);
      await onSend?.(names);
      return {
        Parameters: names.filter((name) => data[name]).map((name) => ({ Name: name, DataType: "text", ...data[name] })),
        InvalidParameters: names.filter((name) => !data[name]),
      };
    },
  };
}

/** A mapping using every group (all required), and the SSM data it resolves to with env "dev". */
const mapping = Object.freeze({
  appPrefix: "billing",
  shared: { "db-host": { name: "db-host", required: true } },
  app: { "max-retries": { name: "max-retries", required: true }, flags: { name: "flags", required: true } },
  custom: { "addons-key": { name: "/addons/key", required: true } },
});

const data = Object.freeze({
  "/dev/shared/db-host": { Value: "db.internal" },
  "/dev/billing/max-retries": { Value: "3", DataType: "integer" },
  "/dev/billing/flags": { Value: '{"beta":true}', DataType: "json" },
  "/dev/addons/key": { Value: "s3cr3t" },
});

module.exports = { createFakeClient, mapping, data };
