# Secrets from AWS Secrets Manager

**Status:** approved 2026-12-28. Target version: 1.0.0. Replaces the Secrets Manager idea in `ROADMAP.md`.

## Why

Read Secrets Manager secrets through the same mapping and the same `getParameter` as SSM parameters, so app code doesn't depend on where a value is stored.

## Usage

```js
// parameters.js
secrets: {
  "mysql-db": { name: "mysql/app" }, // or just "mysql/app"
}

// app code
const mysql = getParameter("mysql-db").reveal();
mysql.host;
mysql.password;
```

## Rules

- **Name:** `/<env>/` is always added: `mysql/app` with env `prod` reads the secret `/prod/mysql/app`, with a leading slash.
- **Value:** the secret's JSON object is returned as stored, with the same keys, and frozen. One entry per secret; there is no option to pick a key.
- **Plain text secrets** must be marked `dataType: "text"`. Otherwise a value that isn't a JSON object is an error that never shows the value.
- **Always required:** a secret that is missing, denied, can't be decrypted, or is binary fails the load. All failing secrets are listed in one error, with the reason for each. `required: false` and `default` are mapping errors in this group.
- **Exit:** `loadParameters()` rejects and the app exits with code 1, as `main.js` does today. The package never calls `process.exit()`.
- **Name clash:** a short name used in `secrets` and any other group fails the load before any AWS call.
- **Refresh:** `refreshParameters("mysql-db")` replaces the whole secret in one step. If a refresh fails while the app is running, it rejects and the current value stays; the app keeps running.
- **Overrides and offline mode:** an override replaces the whole secret, and it isn't fetched. Offline, every secret needs an override.
- **`check` command:** reports each secret as found or failed, never its value.

## Fetching

- `BatchGetSecretValue`, 20 secrets per request, at most 3 attempts, in `src/aws/get-secrets.js`.
- `@aws-sdk/client-secrets-manager` is an optional peer dependency, loaded only when the mapping has secrets. If it isn't installed, the load fails with the install command.
- `clientConfig` applies to both clients. `secretsClient` is a new store option for passing your own.
- IAM: `secretsmanager:BatchGetSecretValue` on `*`, `secretsmanager:GetSecretValue` on each secret, and `kms:Decrypt` for customer-managed keys.

## Approaches

1. **Call Secrets Manager directly (chosen).** Reports the reason for each failing secret and has its own request quota. Costs one optional dependency.
2. Through SSM (`/aws/reference/secretsmanager/...`): no new dependency, but shares the SSM quota, and AWS doesn't clearly document errors in a mixed batch.

## Not included

- Names without the env prefix, such as the `rds!...` secrets AWS creates.
- Checking which keys exist inside a secret.
