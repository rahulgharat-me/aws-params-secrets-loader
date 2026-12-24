# Roadmap

Ideas agreed for later. Not part of the published package.

## Secrets Manager references

**Goal:** read AWS Secrets Manager secrets through the same mapping, so teams that keep passwords in Secrets Manager use one tool for both.

**How SSM supports it:** `GetParameters` accepts names of the form `/aws/reference/secretsmanager/<secret-id>` and returns the secret's value, decrypted ([AWS docs](https://docs.aws.amazon.com/systems-manager/latest/userguide/integration-ps-secretsmanager.html)). No new AWS API or dependency is needed.

**What has to change:**

- The mapping rules: every name is currently placed under `/<env>/`, so the reference path can't be expressed. Options:
  - a new group, e.g. `secrets: { "db-password": "prod/db/password" }` -> `/aws/reference/secretsmanager/prod/db/password`;
  - or an entry option, e.g. `{ secret: "prod/db/password" }`.
- Secret IDs are not always environment-scoped. Decide whether `env` is inserted (`<env>/db/password`) or the ID is used as written.
- Secrets are often JSON objects (`{"username": ..., "password": ...}`). Decide whether to parse them as JSON, or let the entry pick a key, e.g. `{ secret: "prod/db", key: "password" }`.
- Reference names can't be combined with SSM parameters in some calls: check batching rules before mixing them in one `GetParameters` request.
- IAM: the role needs `secretsmanager:GetSecretValue` on the secret, plus `kms:Decrypt` for customer-managed keys. Document it.
- The `check` command should report secrets the same way (found / not found, never the value).
