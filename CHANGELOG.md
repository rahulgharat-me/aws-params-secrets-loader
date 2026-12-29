# Changelog

All notable changes to this package are documented here. This project follows [Semantic Versioning](https://semver.org).

## 1.1.0

- The mapping also accepts `app-prefix`, `data-type` and `required-keys`, the same as `appPrefix`, `dataType` and `requiredKeys`. The [Python package](https://github.com/rahulgharat-me/aws-params-secrets-loader-python) accepts them too, so Node.js and Python apps can share one `parameters.json`.

## 1.0.1

- A `refreshInterval` longer than a Node timer allows (about 24.8 days) is rejected. Before, it refreshed every millisecond.
- A logger that throws or rejects no longer makes a successful load or refresh fail.

## 1.0.0

First release under this name. The package was `@rahulbuilds/ssm-runtime-config` before, and was renamed because it also reads Secrets Manager.

### Moving from `@rahulbuilds/ssm-runtime-config` 1.0.0

Functions such as `loadParameters` and `getParameter` keep their names.

- Import from `@rahulbuilds/aws-params-secrets-loader`.
- Run `aws-params-secrets-loader check` instead of `ssm-runtime-config check`.
- Catch `AwsParamsSecretsLoaderError` instead of `SsmRuntimeConfigError`. Error `code`s are unchanged.
- Rename `SSM_OVERRIDE_*` env variables to `CONFIG_OVERRIDE_*`. The old ones are ignored.
- Log lines start with `[aws-params-secrets-loader]`: update any log filter or alert.

### New since `@rahulbuilds/ssm-runtime-config` 1.0.0

- AWS Secrets Manager: a `secrets` group in the mapping, read with the same `getParameter`. `{ "mysql-db": { name: "mysql/app" } }` reads `/<env>/mysql/app` and returns its JSON object as stored; `dataType: "text"` for plain text. Secrets are always required.
- `SecretsUnavailableError` lists every secret that is missing, denied or not text, with the reason.
- `secretsClient` store option. `@aws-sdk/client-secrets-manager` is an optional peer dependency, needed only with `secrets`.
- `requiredKeys` on a secret: fail the load when one of these keys is missing from its JSON.
- `aws-params-secrets-loader check` also checks secrets.
- Requests no longer hang when AWS doesn't answer: 5 seconds per attempt, 30 seconds in total. Before, one stuck refresh blocked all later ones.
- `onChange(changed)` load option: called after a refresh with the short names whose value changed.
- `loadParameters()` accepts `client`, `clientConfig` and `secretsClient`.
- `getRefreshStatus()` and `store.refreshStatus()` for health checks.
- The AWS SDK clients must be 3.521.0 or later.
- Refresh specific parameters: `refreshParameters("api-key")`, `refreshParameters(["mysql-user", "mysql-password"])` and `store.refresh(names)`, for example to pick up a rotated key after a 401. Concurrent calls share one request, and names refreshed this way less than 5 seconds ago are not fetched again.

### Also included

- `loadParameters`, `getParameter` and `hasParameter` for a process-wide store, and `createParameterStore` for independent ones.
- Short-name mapping with `shared`, `app` and `custom` groups, checked before any AWS call.
- Parameters are optional by default; `{ name, required: true }` makes a missing one fail the load. Defaults with `{ name, default }`.
- Local overrides from code (`overrides`) or env variables (`envOverrides`), converted and validated by the parameter's SSM data type, fetched without decryption. Logged as a warning.
- Offline mode (`offline: true`): no AWS calls; overrides are converted by the mapping's optional `dataType`, or kept as strings. A `dataType` that differs from SSM's is a warning on load and a problem in `check`.
- Refresh: `refreshParameters()` / `store.refresh()` download first and swap values in one step, keeping the previous values on failure. Optional background refresh with `refreshInterval`; stop with `stopParameterRefresh()` / `store.stop()`. `store.clear()` forgets everything.
- `aws-params-secrets-loader check` command to verify a mapping against SSM before a deploy, with table or JSON output and CI-friendly exit codes, and `--strict` to fail on any unset parameter.
- Conversion by SSM data type (`boolean`, `integer`, `float`, `json`; others kept as strings), with JSON deep-frozen.
- `Secret` wrapper that masks values in logs, JSON and string conversion.
- Batched, concurrency-limited fetching with adaptive retries and throttling warnings.
- Options for your own `client`, `clientConfig` (region, credentials, endpoint), `logger` and `maxConcurrency`.
- Error classes with stable `code`s: `InvalidMappingError`, `ParametersNotFoundError`, `InvalidValueError`, `LoadConflictError`, `NotLoadedError`, `UnknownParameterError`, all extending `AwsParamsSecretsLoaderError`.
- CommonJS, ES module and TypeScript support.
