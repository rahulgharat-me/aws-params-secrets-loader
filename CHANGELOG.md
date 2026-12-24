# Changelog

All notable changes to this package are documented here. This project follows [Semantic Versioning](https://semver.org).

## 1.0.0

First release.

- `loadParameters`, `getParameter` and `hasParameter` for a process-wide store, and `createParameterStore` for independent ones.
- Short-name mapping with `shared`, `app` and `custom` groups, checked before any AWS call.
- Parameters are optional by default; `{ name, required: true }` makes a missing one fail the load. Defaults with `{ name, default }`.
- Local overrides from code (`overrides`) or env variables (`envOverrides`), converted and validated by the parameter's SSM data type, fetched without decryption. Logged as a warning.
- Offline mode (`offline: true`): no AWS calls; overrides are converted by the mapping's optional `dataType`, or kept as strings. A `dataType` that differs from SSM's is a warning on load and a problem in `check`.
- Refresh: `refreshParameters()` / `store.refresh()` download first and swap values in one step, keeping the previous values on failure. Optional background refresh with `refreshInterval`; stop with `stopParameterRefresh()` / `store.stop()`. `store.clear()` forgets everything.
- `ssm-runtime-config check` command to verify a mapping against SSM before a deploy, with table or JSON output and CI-friendly exit codes, and `--strict` to fail on any unset parameter.
- Conversion by SSM data type (`boolean`, `integer`, `float`, `json`; others kept as strings), with JSON deep-frozen.
- `Secret` wrapper that masks values in logs, JSON and string conversion.
- Batched, concurrency-limited fetching with adaptive retries and throttling warnings.
- Options for your own `client`, `clientConfig` (region, credentials, endpoint), `logger` and `maxConcurrency`.
- Error classes with stable `code`s: `InvalidMappingError`, `ParametersNotFoundError`, `InvalidValueError`, `LoadConflictError`, `NotLoadedError`, `UnknownParameterError`, all extending `SsmRuntimeConfigError`.
- CommonJS, ES module and TypeScript support.
