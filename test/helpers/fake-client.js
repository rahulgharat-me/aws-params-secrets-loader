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

/**
 * A stand-in for SecretsManagerClient that serves BatchGetSecretValue from memory.
 * @param {Record<string, string | object>} secrets Full name -> SecretString, `{ SecretBinary }`,
 *   `{ ErrorCode, Message }` to fail, or `{ dropped: true }` to leave it out of the response.
 * @param {{ onSend?: (names: string[]) => unknown, pageSize?: number }} [hooks]
 */
function createFakeSecretsClient(secrets, { onSend, pageSize = 20 } = {}) {
  const calls = [];
  return {
    calls,
    async send(command) {
      const { SecretIdList, NextToken } = command.input;
      calls.push(SecretIdList);
      await onSend?.(SecretIdList);
      const start = Number(NextToken ?? 0);
      const response = { SecretValues: [], Errors: [] };
      for (const name of SecretIdList.slice(start, start + pageSize)) {
        const secret = secrets[name];
        if (secret === undefined) {
          response.Errors.push({ SecretId: name, ErrorCode: "ResourceNotFoundException", Message: "can't find" });
        } else if (secret.ErrorCode) {
          response.Errors.push({ SecretId: name, ...secret });
        } else if (!secret.dropped) {
          response.SecretValues.push({
            Name: name,
            ...(typeof secret === "string" ? { SecretString: secret } : secret),
          });
        }
      }
      if (start + pageSize < SecretIdList.length) response.NextToken = String(start + pageSize);
      return response;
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

module.exports = { createFakeClient, createFakeSecretsClient, mapping, data };
