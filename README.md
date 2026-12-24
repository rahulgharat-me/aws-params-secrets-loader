# @rahulbuilds/ssm-runtime-config

Load your app's configuration and secrets from **AWS Systems Manager (SSM) Parameter Store** once at startup, then read any value, anywhere in your code, by a short name.

```js
await loadParameters({ env: "prod", parameters });      // once, at startup
const host = getParameter("db-host").reveal();          // anywhere, synchronously
```

- **Fails fast at startup.** The whole mapping is checked before AWS is called. Every missing required parameter, invalid name or badly typed value is reported in one error, so a broken deploy stops immediately instead of failing later on a single request.
- **Typed values.** Values come back as `boolean`, `number`, objects or strings, following each parameter's SSM data type. Parsed JSON is deep-frozen so no module can change shared config.
- **Safe to log.** Every value is wrapped in a `Secret` that prints as `****` in logs, `JSON.stringify`, template strings and `console.log`. Only `.reveal()` returns the real value. Logs and error messages contain parameter names, never values.
- **Efficient.** Requests are batched 10 names at a time (the SSM maximum), run with bounded concurrency, retried with adaptive back-off on throttling, and each SSM name is fetched once even if several short names point to it.
- **Optional by default.** Parameters are optional unless you mark them `required: true`, and any parameter can have a default, so only the ones that really matter stop a startup.
- **Local overrides and offline mode.** Replace values from code or env variables during development, converted by the same data type rules. Declare data types in the mapping to run with no AWS at all.
- **Refresh without downtime.** Refresh on demand or on a timer: new values are downloaded first and swapped in at once, and the previous values stay if anything fails.
- **Pre-deploy check.** `npx ssm-runtime-config check` verifies every parameter exists and is valid, so CI catches a missing parameter before the release does.
- **No lock-in.** It uses the official AWS SDK v3 client, so every AWS credential method works, and you can pass your own client.

---

## Contents

1. [Requirements](#requirements)
2. [Install](#install)
3. [Quick start](#quick-start)
4. [How parameter names are built](#how-parameter-names-are-built)
5. [The parameters mapping](#the-parameters-mapping)
6. [Reading values](#reading-values)
7. [Data types and conversion](#data-types-and-conversion)
8. [How loading works](#how-loading-works)
9. [Refreshing values](#refreshing-values)
10. [AWS credentials](#aws-credentials)
11. [AWS region](#aws-region)
12. [Options](#options)
13. [API reference](#api-reference)
14. [Examples](#examples)
15. [Checking parameters before a deploy](#checking-parameters-before-a-deploy)
16. [IAM permissions](#iam-permissions)
17. [Logging](#logging)
18. [Errors and troubleshooting](#errors-and-troubleshooting)
19. [Limits and performance](#limits-and-performance)
20. [Security notes](#security-notes)
21. [Development](#development)
22. [License](#license)

---

## Requirements

- **Node.js 20 or later.**
- **`@aws-sdk/client-ssm` v3**, installed by your app. It is a peer dependency, so the package uses your app's copy instead of installing a second one.
- AWS credentials and a region that the SDK can find (see [AWS credentials](#aws-credentials)).
- An IAM identity allowed to read the parameters (see [IAM permissions](#iam-permissions)).

## Install

```sh
npm install @rahulbuilds/ssm-runtime-config @aws-sdk/client-ssm
```

Works with CommonJS (`require`), ES modules (`import`) and TypeScript (types are included).

---

## Quick start

### 1. Create the parameters in SSM

Parameters are organised by environment. Here the environment is `dev` and the app is called `billing`:

```sh
# Shared by several apps: /<env>/shared/...
aws ssm put-parameter --name /dev/shared/mysql-host     --type String       --value "db.internal"
aws ssm put-parameter --name /dev/shared/mysql-password --type SecureString --value "s3cr3t"

# This app only: /<env>/<appPrefix>/...
aws ssm put-parameter --name /dev/billing/max-retries --type String --data-type integer --value "3"
aws ssm put-parameter --name /dev/billing/features    --type String --data-type json    --value '{"newCheckout":true}'

# Anywhere else under the environment: /<env>/...
aws ssm put-parameter --name /dev/integrations/stripe-key --type SecureString --value "sk_test_123"
```

### 2. Describe which parameters your app reads

Create one file that lists every parameter, each under a **short name** your code will use. Parameters are optional unless marked `required: true`; mark the ones your app can't run without:

```js
// parameters.js
module.exports = {
  appPrefix: "billing",

  shared: {
    "mysql-host": { name: "mysql-host", required: true },         // -> /<env>/shared/mysql-host
    "mysql-password": { name: "mysql-password", required: true }, // -> /<env>/shared/mysql-password
  },

  app: {
    "max-retries": { name: "max-retries", default: 3 }, // -> /<env>/billing/max-retries
    "features": "features",                             // -> /<env>/billing/features (optional)
  },

  custom: {
    "stripe-key": "integrations/stripe-key", // -> /<env>/integrations/stripe-key
  },
};
```

### 3. Load once at startup, read anywhere

```js
// main.js
const { loadParameters, getParameter } = require("@rahulbuilds/ssm-runtime-config");
const parameters = require("./parameters");

async function main() {
  await loadParameters({ env: process.env.APP_ENV, parameters });

  const maxRetries = getParameter("max-retries").reveal(); // 3 (a number)
  const features = getParameter("features").reveal();      // { newCheckout: true }

  // start your server, workers, etc.
}

main().catch((error) => {
  console.error(`Startup failed: ${error.message}`);
  process.exit(1);
});
```

```js
// any other module, after startup
const { getParameter } = require("@rahulbuilds/ssm-runtime-config");

function stripeClient() {
  return new Stripe(getParameter("stripe-key").reveal());
}
```

Run it:

```sh
APP_ENV=dev AWS_PROFILE=my-profile AWS_REGION=us-east-1 node main.js
```

---

## How parameter names are built

Every SSM name starts with the environment you pass to `load` (`env`). The group a parameter is in decides the rest of the path:

| Group | You write | Full SSM name (`env = "prod"`, `appPrefix = "billing"`) | Use it for |
|---|---|---|---|
| `shared` | `"mysql-host"` | `/prod/shared/mysql-host` | Values several apps read |
| `app` | `"max-retries"` | `/prod/billing/max-retries` | Values only this app reads |
| `custom` | `"integrations/stripe-key"` or `"/integrations/stripe-key"` | `/prod/integrations/stripe-key` | Any other path under the environment |

The same mapping works in every environment: switching `env` from `dev` to `prod` switches every path, so code never contains environment names.

## The parameters mapping

```js
{
  appPrefix: "billing",   // string; required only when `app` has entries
  shared: { shortName: "ssm-name", ... },  // optional
  app:    { shortName: "ssm-name", ... },  // optional
  custom: { shortName: "path/ssm-name", ... }, // optional
}
```

**Rules.** All are checked before any AWS call, and every problem is listed in one error:

- At least one parameter in total.
- Only the keys `appPrefix`, `shared`, `app` and `custom` are allowed, so a typo such as `shard:` is caught.
- `env` and `appPrefix` are single path segments: letters, digits, `_`, `.` and `-` only.
- SSM names may use letters, digits, `_`, `.`, `-` and `/`. They must not contain `//` or end with `/`.
- In `shared` and `app`, names must not start with `/`, because the path is added for you. In `custom`, a leading `/` is optional.
- **Short names must be unique across all groups.** Two different short names may point to the same SSM name; it is fetched once.
- A full name must be at most 1011 characters and at most 15 levels deep (SSM limits).
- An entry is either the SSM name (a string) or an object `{ name, required, default, dataType }`; no other keys are allowed (see below).

### Required parameters and defaults

**Every parameter is optional by default.** A parameter that is missing in SSM simply has no value. Mark the ones your app can't run without as `required: true`: if any of them is missing, loading fails.

```js
module.exports = {
  appPrefix: "billing",
  app: {
    // Optional (the default): missing -> no value
    "beta-banner": "beta-banner",

    // Required: missing -> loading fails
    "db-password": { name: "db-password", required: true },

    // Default: missing -> 30
    "timeout-seconds": { name: "timeout-seconds", default: 30 },

    // Data type, for overrides when SSM can't be asked (see "Local overrides")
    "port": { name: "port", required: true, dataType: "integer" },
  },
};
```

| Entry | In SSM | Missing from SSM |
|---|---|---|
| `"name"` or `{ name }` | its value | `get().reveal()` is `undefined`; `has()` is `false` |
| `{ name, required: true }` | its value | **loading fails** (`ParametersNotFoundError`) |
| `{ name, default: 30 }` | its value | `30`; `has()` is `true` |

```js
getParameter("timeout-seconds").reveal(); // value from SSM, or 30

if (hasParameter("beta-banner")) {
  showBanner(getParameter("beta-banner").reveal());
}
```

- **Mark secrets and connection settings required.** Because parameters are optional by default, a typo in an SSM name, or a parameter that was never created, would otherwise give `undefined` instead of failing at startup.
- A default is used **as written** in the mapping: it isn't converted by data type, so write it as the type you want (`30`, not `"30"`). Object and array defaults are deep-frozen, like JSON values.
- A default can't be combined with `required: true`, because it would never be used.
- Optional only allows the parameter to be **missing**. If it exists but its value doesn't match its data type, loading still fails.
- The startup log lists which defaults were used and which parameters are not set, so a forgotten parameter is visible.
- `optional: true` is not an option: every parameter already is.

### Local overrides

Overrides replace the value SSM holds for some parameters, for example to point at a local database while developing. They are **off unless you pass them**.

**In code:**

```js
await loadParameters({
  env: "dev",
  parameters,
  overrides: { "mysql-host": "localhost", "port": 3307 },
});
```

**From env variables**, with `envOverrides: true`. The variable name is `SSM_OVERRIDE_` plus the short name in upper case, with other characters as `_`:

```js
await loadParameters({ env: "dev", parameters, envOverrides: true });
```

```sh
SSM_OVERRIDE_MYSQL_HOST=localhost SSM_OVERRIDE_PORT=3307 node main.js
```

Use your own prefix with a string: `envOverrides: "MYAPP_"` reads `MYAPP_MYSQL_HOST`. Overrides in code take precedence over env variables.

**Overrides follow the same data type rules as SSM values.** An override is converted and validated by the parameter's **data type in SSM**: `"3307"` for an `integer` parameter becomes `3307`, `'{"beta":true}'` for a `json` parameter becomes an object, and `"abc"` for an `integer` parameter fails the load with `InvalidValueError`. The error never shows the value. Numbers, booleans, objects and arrays passed in code are turned into the text SSM would hold first (`3307` -> `"3307"`, objects as JSON), then converted the same way.

To learn the data type, the package still asks SSM for every overridden parameter, but **without decryption**: the real secret is never downloaded, and no `kms:Decrypt` permission is needed for it. If the parameter isn't in SSM, the entry's `dataType` is used, or text if there is none.

Other rules:

- An override counts as a value, so it satisfies `required: true`.
- An override for a short name that isn't in the mapping is rejected, so a typo can't go unnoticed.
- Every load and refresh logs a **warning** naming the overridden parameters (never their values), so an override can't silently reach production:
  `[ssm-runtime-config] Using local overrides instead of SSM for: mysql-host, port`

### Offline mode

To run with **no AWS at all** (no network, no credentials), add `offline: true`:

```js
await loadParameters({
  env: "dev",
  parameters,
  offline: true,
  envOverrides: true, // and/or overrides: { ... }
});
```

Offline, SSM can't be asked for data types, so **the data type comes from the mapping**. Add `dataType` to the entries you override and want converted:

```js
app: {
  "port": { name: "port", required: true, dataType: "integer" },  // override "3307" -> 3307
  "features": { name: "features", dataType: "json" },             // override '{"a":1}' -> { a: 1 }
  "mysql-host": "mysql-host",                                     // no dataType: override stays a string
}
```

- `dataType` is **optional**. Without it, an override is kept as a string, exactly as given.
- With it, the override is converted and validated by that type, the same way as online. `dataType` accepts every SSM data type: `text`, `boolean`, `integer`, `float`, `json`, `jsonc`, `binary`, `hostname`, `email`, `url`, `ipv4-address`, `ipv6-address`, `aws:region`, `aws:account:id`, `aws:ec2:image`, `aws:ssm:integration`.
- Values come only from overrides and defaults. Anything else has no value, and a `required: true` parameter without an override fails the load.
- `refresh()` works offline too: it reads the overrides again.

**Online, SSM's data type always wins.** If a parameter's `dataType` in the mapping differs from its type in SSM, the load logs a warning and the [check command](#checking-parameters-before-a-deploy) reports it as a problem, so offline and real runs can't silently convert values differently:
`[ssm-runtime-config] dataType in the mapping differs from SSM, SSM's is used: port (mapping: integer, SSM: text)`

**Tip:** keep the mapping in its own module, as in the quick start. Loading compares the mapping by identity (see [How loading works](#how-loading-works)), and one module gives you one object.

## Reading values

`getParameter(shortName)` returns a `Secret`. Call `.reveal()` to get the value:

```js
const password = getParameter("mysql-password");

console.log(password);                  // Secret(****)
console.log(`${password}`);             // ****
JSON.stringify({ password });           // {"password":"****"}
password.reveal();                      // "s3cr3t"
```

This makes accidental leaks hard: logging a config object, sending it to an error tracker or returning it from an API shows `****`. Call `reveal()` only where the value is used, for example when passing a password to a database client, and never log what it returns.

`getParameter` **throws** in two cases, so mistakes fail loudly instead of returning `undefined`:

- loading has not finished yet;
- the short name is not in the mapping (often a typo).

Use `hasParameter(shortName)` to check whether a parameter has a value, for example one that isn't [required](#required-parameters-and-defaults).

## Data types and conversion

SSM always returns values as strings. This package converts them by each parameter's **data type**, which you set with `--data-type` when creating the parameter (default `text`).

| SSM data type | JavaScript value | Accepted values |
|---|---|---|
| `boolean` | `true` / `false` | `true`, `True`, `TRUE`, `1`, `false`, `False`, `FALSE`, `0` |
| `integer` | `number` | Signed 32-bit, no leading zeros, `+` or decimal point (`-42`, `0`, `443`) |
| `float` | `number` | Any finite number (`1.5`, `-0.25`, `1e3`) |
| `json` | object, array, number, string, `true`/`false` or `null` (deep-frozen) | Valid JSON |
| `jsonc` | `string` | Kept as written: comments need a JSONC-aware parser |
| `binary` | `string` | Kept as a string because leading zeros matter (`"0011"`) |
| `aws:account:id` | `string` | Kept as a string because it may start with `0` |
| `text`, `hostname`, `email`, `url`, `ipv4-address`, `ipv6-address`, `aws:region`, `aws:ec2:image`, `aws:ssm:integration`, and any type added later | `string` | Unchanged |

If a value doesn't match its data type, loading fails and lists every bad parameter with its type. **The value itself is never included in the error**, because it may be a decrypted secret:

```
Parameter values don't match their data type:
  /prod/billing/max-retries (integer): not a valid 32-bit integer
  /prod/billing/features (json): not valid JSON
```

`SecureString` parameters are decrypted automatically.

## How loading works

- **Once per store.** The first `load` fetches everything. Later calls, and calls made while it is still running, return the same promise, so AWS is called once even if several modules call `load`.
- **The same arguments.** A later call with a different `env`, or a different mapping object, is **rejected** rather than silently returning the first values: `Parameters already loaded for env "dev", not "prod"`.
- **Retry after failure.** If a load fails (network, permissions, a missing parameter), it is forgotten, and the next `load` call tries again.
- **All or nothing.** If any required parameter is missing, or any value is invalid, nothing is loaded and `getParameter` keeps throwing "not loaded yet".
- **Values stay the same until refreshed.** Changing a parameter in SSM doesn't affect a running process until you [refresh](#refreshing-values) or restart it.

## Refreshing values

Use this when someone may change a parameter (for example rotate a password) while your app is running.

### On demand

```js
const { refreshParameters } = require("@rahulbuilds/ssm-runtime-config");

await refreshParameters(); // or store.refresh()
```

A refresh **downloads every parameter first, then replaces all the values in one step**:

- While it downloads, `getParameter` keeps returning the previous values. There is never a moment where values are missing.
- If anything fails (network, a required parameter deleted, an invalid value), the previous values **stay in place** and the promise rejects with the same errors as `load`.
- Values switch all at once, so code never sees a mix of old and new values.
- Calls made while a refresh is running share it, so AWS is called once.
- Calling it before `load` rejects with `NotLoadedError`. Calling it while the first load is still running waits for that load.

### In the background (optional)

Background refresh is **off by default**. Turn it on with `refreshInterval`, in milliseconds (at least `1000`):

```js
await loadParameters({ env: "prod", parameters, refreshInterval: 5 * 60 * 1000 }); // every 5 minutes
```

- Each tick runs the same refresh as above. A failed tick logs a warning and keeps the previous values; the next tick tries again:
  `[ssm-runtime-config] Background refresh failed, keeping the previous values: ...`
- The timer never keeps the process alive on its own, so your app can still exit normally.
- Only the first successful `load` starts the timer; `refreshInterval` on later `load` calls is ignored.
- Stop it with `stopParameterRefresh()` (or `store.stop()`), for example during graceful shutdown. Values stay available.

**Choosing an interval.** Each refresh costs `ceil(parameters / 10)` requests, and the SSM quota is shared by every app in the account and region. Every few minutes is plenty for most apps. Avoid very short intervals across many instances.

**Values you have already used don't change by themselves.** A refresh updates what `getParameter` returns. Anything built from an earlier value, such as a database pool created with the old password, keeps using it. Read the value again where it is used, or rebuild those objects after a refresh:

```js
await store.refresh();
await pool.end();
pool = createPool(); // reads the new password with getParameter()
```

---

## AWS credentials

The package never reads credentials itself. It creates a standard AWS SDK `SSMClient`, and the SDK finds the credentials, so **every method the AWS SDK supports works**. There are three ways to provide them, from least to most code.

### 1. Default credential chain (no code)

`loadParameters()`, and any store created without `client` or `clientConfig`, use the SDK's [default credential chain](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html). It tries each source below in order and uses the first one it finds:

| # | Source | How to set it | Typical use |
|---|---|---|---|
| 1 | Environment variables | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN` | CI, Docker, Lambda (set for you) |
| 2 | IAM Identity Center (SSO) | `aws sso login --profile my-sso`, then `AWS_PROFILE=my-sso` | Developer machines |
| 3 | Shared config and credentials files | `~/.aws/credentials` and `~/.aws/config`, profile picked by `AWS_PROFILE` (default: `default`); assume-role profiles included | Local development |
| 4 | `credential_process` | A `credential_process = ...` line in a profile | External credential helpers |
| 5 | Web identity token | `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN` | EKS service accounts (IRSA), GitHub Actions OIDC |
| 6 | ECS container credentials | Set by ECS from the task role | ECS and Fargate |
| 7 | EC2 instance metadata (IMDS) | The instance profile role | EC2, Elastic Beanstalk |

Examples:

```sh
# Access keys in the environment
AWS_ACCESS_KEY_ID=AKIA... AWS_SECRET_ACCESS_KEY=... AWS_REGION=us-east-1 node main.js

# Temporary credentials in the environment (from STS, SSO or a vault)
AWS_ACCESS_KEY_ID=ASIA... AWS_SECRET_ACCESS_KEY=... AWS_SESSION_TOKEN=... AWS_REGION=us-east-1 node main.js

# A named profile from ~/.aws
AWS_PROFILE=my-profile node main.js

# SSO
aws sso login --profile my-sso && AWS_PROFILE=my-sso node main.js
```

Assume-role profile in `~/.aws/config` (the SDK assumes the role for you):

```ini
[profile base]
region = us-east-1

[profile read-config]
role_arn = arn:aws:iam::123456789012:role/read-config
source_profile = base
region = us-east-1
```

```sh
AWS_PROFILE=read-config node main.js
```

On **Lambda, ECS, EKS and EC2**, attach an IAM role to the function, task, service account or instance. No keys and no code are needed.

### 2. Explicit credentials with `clientConfig`

Pass `clientConfig` to `createParameterStore()`. It is handed straight to `new SSMClient(...)`, so `credentials`, `region` and every other [SSMClient option](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/ssm/) work.

**Access key ID and secret access key** (long-term IAM user keys):

```js
const { createParameterStore } = require("@rahulbuilds/ssm-runtime-config");

const store = createParameterStore({
  clientConfig: {
    region: "us-east-1",
    credentials: {
      accessKeyId: process.env.CONFIG_ACCESS_KEY_ID,
      secretAccessKey: process.env.CONFIG_SECRET_ACCESS_KEY,
    },
  },
});
await store.load({ env: "prod", parameters });
```

**Temporary credentials with a session token** (from STS, SSO or a vault):

```js
const store = createParameterStore({
  clientConfig: {
    region: "us-east-1",
    credentials: {
      accessKeyId: process.env.CONFIG_ACCESS_KEY_ID,
      secretAccessKey: process.env.CONFIG_SECRET_ACCESS_KEY,
      sessionToken: process.env.CONFIG_SESSION_TOKEN,
      expiration: new Date(process.env.CONFIG_EXPIRES_AT), // optional
    },
  },
});
```

Fixed credentials are never refreshed. Once a session token expires, every AWS call fails until the process restarts. Because loading happens once at startup this is usually fine, but if you reload later, use a provider function instead.

**Credentials that rotate: a provider function.** The SDK calls it when it needs credentials, and again when they are about to expire (if you return `expiration`):

```js
const store = createParameterStore({
  clientConfig: {
    region: "us-east-1",
    credentials: async () => {
      const creds = await myVault.getAwsCredentials(); // your own source
      return {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
        expiration: new Date(creds.expiresAt),
      };
    },
  },
});
```

**Built-in providers** from [`@aws-sdk/credential-providers`](https://www.npmjs.com/package/@aws-sdk/credential-providers) (`npm install @aws-sdk/credential-providers`):

```js
const {
  fromIni,
  fromSSO,
  fromTemporaryCredentials,
  fromWebToken,
  fromEnv,
} = require("@aws-sdk/credential-providers");

// A specific profile, regardless of AWS_PROFILE
createParameterStore({ clientConfig: { credentials: fromIni({ profile: "read-config" }) } });

// A specific SSO profile
createParameterStore({ clientConfig: { credentials: fromSSO({ profile: "my-sso" }) } });

// Assume a role (for example in another account), refreshed automatically
createParameterStore({
  clientConfig: {
    region: "eu-west-1",
    credentials: fromTemporaryCredentials({
      params: {
        RoleArn: "arn:aws:iam::123456789012:role/read-config",
        RoleSessionName: "billing-startup",
        DurationSeconds: 900,
      },
    }),
  },
});

// Assume a role with an MFA code
createParameterStore({
  clientConfig: {
    credentials: fromTemporaryCredentials({
      params: { RoleArn: "arn:aws:iam::123456789012:role/admin", SerialNumber: "arn:aws:iam::123456789012:mfa/me" },
      mfaCodeProvider: async () => promptForCode(),
    }),
  },
});

// Web identity token you already have (OIDC)
createParameterStore({
  clientConfig: {
    credentials: fromWebToken({ roleArn: "arn:aws:iam::123456789012:role/ci", webIdentityToken: token }),
  },
});

// Environment variables only, never files or instance roles
createParameterStore({ clientConfig: { credentials: fromEnv() } });
```

### 3. Your own `SSMClient` with `client`

For full control (a custom endpoint, a proxy, VPC endpoints, LocalStack, or a client shared with the rest of your app), create the client yourself:

```js
const { SSMClient } = require("@aws-sdk/client-ssm");
const { createParameterStore } = require("@rahulbuilds/ssm-runtime-config");

const client = new SSMClient({
  region: "us-east-1",
  credentials: { accessKeyId: "...", secretAccessKey: "...", sessionToken: "..." },
  maxAttempts: 5,
});

const store = createParameterStore({ client });
```

`client` and `clientConfig` cannot be combined. With `client`, the package's defaults (3 attempts, adaptive retry) don't apply; your client's settings are used.

### Which method should I use?

| Where the app runs | Recommended |
|---|---|
| Your laptop | `AWS_PROFILE` with SSO or a profile (method 1) |
| Lambda, ECS, Fargate, EKS, EC2 | The attached IAM role (method 1, nothing to configure) |
| GitHub Actions | OIDC role via `aws-actions/configure-aws-credentials`, which sets env variables (method 1) |
| Another cloud or on-premises | Env variables (method 1), or keys from your secrets manager via `clientConfig.credentials` (method 2) |
| Reading from another AWS account | `fromTemporaryCredentials` (method 2) |
| Tests or LocalStack | Your own `client` (method 3) |

**Never write access keys in source code or commit them.** Prefer roles, SSO and profiles. If you must use keys, keep them in environment variables or a secrets manager.

> The default `loadParameters()` / `getParameter()` store always uses the default chain (method 1). To pass `clientConfig` or `client`, use `createParameterStore()`.

## AWS region

The SDK needs a region as well as credentials. It is taken from the first of:

1. `clientConfig.region` (or your own client's region);
2. the `AWS_REGION` environment variable;
3. the `region` setting of the active profile in `~/.aws/config`.

Lambda and ECS set `AWS_REGION` for you. On EC2 and EKS, set `AWS_REGION` yourself (or pass `clientConfig.region`): the SDK does not read the region from instance metadata.

Without one, `load()` fails with `Region is missing`. Parameters live in one region, so use the region where you created them.

---

## Options

`createParameterStore(options)` accepts:

| Option | Type | Default | Description |
|---|---|---|---|
| `client` | `SSMClient` | created on first load | Your own SSM client. Cannot be combined with `clientConfig`. |
| `clientConfig` | `SSMClientConfig` | `{}` | Options for the client the package creates: `region`, `credentials`, `endpoint`, `maxAttempts`, etc. The package sets `maxAttempts: 3` and `retryMode: "adaptive"` unless you override them. |
| `logger` | object, `false` or `null` | `console` | Where progress is logged. Any object with `debug`, `info`, `warn` and/or `error` methods (missing ones are ignored). `false` or `null` turns logging off. |
| `maxConcurrency` | positive integer | `10` | How many SSM requests (of up to 10 names each) run at once. |

Creating a store never calls AWS; the client is created on the first `load`.

## API reference

### Default store

One store shared by the whole process, for the common "load at startup, read anywhere" case.

| Function | Returns | Description |
|---|---|---|
| `loadParameters(options)` | `Promise<void>` | Fetch, check and convert every mapped parameter. See [How loading works](#how-loading-works) and the load options below. |
| `getParameter(shortName)` | `Secret` | The value for a short name. A parameter that isn't set gives a `Secret` holding `undefined`. Throws if not loaded yet or not mapped. |
| `hasParameter(shortName)` | `boolean` | Whether the short name has a value (from SSM or its default). Throws if not loaded yet. |
| `refreshParameters()` | `Promise<void>` | Download again, then replace the values in one step. See [Refreshing values](#refreshing-values). |
| `stopParameterRefresh()` | `void` | Stop background refreshes. |

### Load options

`loadParameters(options)` and `store.load(options)` accept:

| Option | Type | Default | Description |
|---|---|---|---|
| `env` | `string` | required | First segment of every SSM path, e.g. `"prod"`. |
| `parameters` | mapping | required | See [The parameters mapping](#the-parameters-mapping). |
| `refreshInterval` | integer (ms, at least 1000) | off | [Background refresh](#in-the-background-optional). |
| `overrides` | `{ shortName: value }` | none | [Local overrides](#local-overrides) in code. |
| `envOverrides` | `true` or a prefix string | off | Read overrides from `SSM_OVERRIDE_<SHORT_NAME>` (or `<prefix><SHORT_NAME>`). |
| `offline` | `boolean` | `false` | [No AWS calls](#offline-mode): values from overrides and defaults only. |

These are taken from the first successful load; later calls with the same `env` and mapping share its result.

### `createParameterStore(options?)`

Returns an independent store with its own client, values and load state:

| Method | Returns | Description |
|---|---|---|
| `store.load(options)` | `Promise<void>` | Same as `loadParameters`, for this store. |
| `store.refresh()` | `Promise<void>` | Same as `refreshParameters`. |
| `store.get(shortName)` | `Secret` | Same as `getParameter`. |
| `store.has(shortName)` | `boolean` | Same as `hasParameter`. |
| `store.keys()` | `string[]` | Every short name that has a value. |
| `store.isLoaded()` | `boolean` | Whether loading has finished. Never throws. |
| `store.stop()` | `void` | Same as `stopParameterRefresh`. Values stay available. |
| `store.clear()` | `void` | Stop refreshes and forget everything, so `load` can run again with any `env` or mapping. Mainly for tests. |

### `Secret`

| Member | Description |
|---|---|
| `secret.reveal()` | The real value. |
| `String(secret)`, `` `${secret}` `` | `"****"` |
| `JSON.stringify(secret)` | `"****"` |
| `console.log(secret)`, `util.inspect` | `Secret(****)` |

`new Secret(value)` is exported so you can wrap your own sensitive values the same way.

### Errors

`SsmRuntimeConfigError`, `InvalidMappingError`, `ParametersNotFoundError`, `InvalidValueError`, `LoadConflictError`, `NotLoadedError` and `UnknownParameterError`. See [Error classes](#error-classes).

---

## Examples

### Express server

```js
const express = require("express");
const { loadParameters, getParameter } = require("@rahulbuilds/ssm-runtime-config");
const parameters = require("./parameters");

async function start() {
  await loadParameters({ env: process.env.APP_ENV, parameters });

  const app = express();
  app.get("/health", (req, res) => res.json({ ok: true }));
  app.listen(getParameter("port").reveal());
}

start().catch((error) => {
  console.error(`Startup failed: ${error.message}`);
  process.exit(1); // let the orchestrator restart or roll back the deploy
});
```

### AWS Lambda

Call `loadParameters` inside the handler. The first call in a container fetches the values; later calls reuse the result instantly. If a cold start fails, the next call retries.

```js
const { loadParameters, getParameter } = require("@rahulbuilds/ssm-runtime-config");
const parameters = require("./parameters");

exports.handler = async (event) => {
  await loadParameters({ env: process.env.APP_ENV, parameters });

  const apiKey = getParameter("stripe-key").reveal();
  // ...
};
```

Give the function's execution role the permissions in [IAM permissions](#iam-permissions). Credentials and region are set by Lambda.

### Database connection pool

```js
// db.js
const mysql = require("mysql2/promise");
const { getParameter } = require("@rahulbuilds/ssm-runtime-config");

let pool;

// Call after loadParameters() has finished
function getPool() {
  pool ??= mysql.createPool({
    host: getParameter("mysql-host").reveal(),
    user: getParameter("mysql-user").reveal(),
    password: getParameter("mysql-password").reveal(),
    database: getParameter("mysql-database").reveal(),
  });
  return pool;
}

module.exports = { getPool };
```

### TypeScript

```ts
import { loadParameters, getParameter, createParameterStore, type ParameterMapping } from "@rahulbuilds/ssm-runtime-config";

const parameters: ParameterMapping = {
  appPrefix: "billing",
  app: { "max-retries": "max-retries", features: "features" },
};

await loadParameters({ env: "prod", parameters });

const maxRetries = getParameter<number>("max-retries").reveal(); // number
const features = getParameter<{ newCheckout: boolean }>("features").reveal();
```

The type argument tells TypeScript what you expect; the real type comes from the SSM data type.

### ES modules

```js
import { loadParameters, getParameter } from "@rahulbuilds/ssm-runtime-config";
import parameters from "./parameters.js";

await loadParameters({ env: process.env.APP_ENV, parameters });
```

### Several stores in one process

For example, one store per AWS account or region:

```js
const { createParameterStore } = require("@rahulbuilds/ssm-runtime-config");

const local = createParameterStore();
const central = createParameterStore({
  clientConfig: { region: "eu-west-1", credentials: fromTemporaryCredentials({ params: { RoleArn: CENTRAL_ROLE } }) },
});

await Promise.all([
  local.load({ env: "prod", parameters: require("./parameters") }),
  central.load({ env: "prod", parameters: require("./central-parameters") }),
]);

central.get("license-key").reveal();
```

### Custom logger (pino, winston, ...)

```js
const pino = require("pino")();
const store = createParameterStore({ logger: pino }); // uses pino.debug / info / warn
```

Silence it completely:

```js
const store = createParameterStore({ logger: false });
```

### LocalStack

```js
const store = createParameterStore({
  clientConfig: {
    endpoint: "http://localhost:4566",
    region: "us-east-1",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  },
});
```

### Unit tests without AWS

Pass a fake client. It only needs a `send(command)` method that answers `GetParameters` requests:

```js
const { createParameterStore } = require("@rahulbuilds/ssm-runtime-config");

const values = {
  "/test/shared/mysql-host": { Value: "localhost", DataType: "text" },
  "/test/billing/max-retries": { Value: "1", DataType: "integer" },
};

const fakeClient = {
  async send(command) {
    const names = command.input.Names;
    return {
      Parameters: names.filter((n) => values[n]).map((n) => ({ Name: n, ...values[n] })),
      InvalidParameters: names.filter((n) => !values[n]),
    };
  },
};

const store = createParameterStore({ client: fakeClient, logger: false });
await store.load({ env: "test", parameters });
store.get("max-retries").reveal(); // 1
```

Call `store.clear()` between tests to load again.

### Rotating a password without restarting

```js
const { loadParameters, refreshParameters, getParameter } = require("@rahulbuilds/ssm-runtime-config");

await loadParameters({ env: "prod", parameters, refreshInterval: 10 * 60 * 1000 });

// Or refresh right away, e.g. from an admin endpoint or a rotation event
app.post("/admin/reload-config", async (req, res) => {
  await refreshParameters(); // previous values stay in place if this fails
  res.json({ ok: true });
});
```

See [Refreshing values](#refreshing-values).

### Graceful shutdown

```js
const { stopParameterRefresh } = require("@rahulbuilds/ssm-runtime-config");

process.on("SIGTERM", () => {
  stopParameterRefresh();
  server.close();
});
```

### Checking parameters in CI before a deploy

```yaml
# GitHub Actions
- uses: aws-actions/configure-aws-credentials@v4
  with:
    role-to-assume: arn:aws:iam::123456789012:role/ci-read-config
    aws-region: us-east-1
- run: npx ssm-runtime-config check --env prod --mapping ./parameters.js
```

See [Checking parameters before a deploy](#checking-parameters-before-a-deploy).

---

## Checking parameters before a deploy

The package includes a command that checks a mapping against SSM **without starting your app**: every required parameter must exist, every value must match its data type, and every `dataType` declared in the mapping must match SSM's. Run it in CI before deploying, so a missing parameter fails the pipeline instead of the new release.

```sh
npx ssm-runtime-config check --env prod --mapping ./parameters.js
```

```
✔ mysql-host       /prod/shared/mysql-host         hostname
✔ mysql-password   /prod/shared/mysql-password     text
✔ max-retries      /prod/billing/max-retries       integer
• timeout-seconds  /prod/billing/timeout-seconds   not in SSM, default used
• beta-banner      /prod/billing/beta-banner       not in SSM, not set
✖ stripe-key       /prod/integrations/stripe-key   NOT FOUND
✖ features         /prod/billing/features          INVALID json: not valid JSON
✖ port             /prod/billing/port              text, but the mapping says dataType "integer"

✖ 8 parameter(s): 4 found, 1 using default, 1 not set, 3 problem(s)
```

It prints short names, SSM paths and data types, **never values**.

| Option | Description |
|---|---|
| `--env <env>` | Environment, the first segment of every path. Required. |
| `--mapping <file>` | The module exporting your mapping: `.js`, `.cjs`, `.mjs` or `.json`. Required. |
| `--region <region>` | AWS region. Default: `AWS_REGION` or the profile's region. |
| `--profile <profile>` | AWS profile from `~/.aws`. Default: `AWS_PROFILE`. |
| `--strict` | Also fail when a parameter that isn't required is not in SSM. One with a default still passes. Use it if you want every mapped parameter to exist. |
| `--json` | Print the report as JSON, for scripts. |
| `-h`, `--help` | Show help. |

Credentials work exactly as for your app (see [AWS credentials](#aws-credentials)), and the check needs the same [IAM permissions](#iam-permissions).

**Exit codes:** `0` everything is fine (parameters that aren't required may be unset, unless `--strict`); `1` something is missing or invalid, or AWS failed (credentials, permissions, network); `2` wrong command or options.

**JSON output** (`--json`) is an array with one object per short name:

```json
[
  { "shortName": "max-retries", "name": "/prod/billing/max-retries", "status": "found", "dataType": "integer" },
  { "shortName": "stripe-key", "name": "/prod/integrations/stripe-key", "status": "missing" },
  { "shortName": "features", "name": "/prod/billing/features", "status": "invalid", "dataType": "json", "reason": "not valid JSON" }
]
```

`status` is one of `found`, `default` (missing, default used), `absent` (missing, not required), `missing` (missing and required) or `invalid` (value doesn't match its data type). An entry whose mapping `dataType` differs from SSM's also has `declaredDataType`, and counts as a problem.

Check every environment in one CI job:

```sh
for env in dev staging prod; do
  npx ssm-runtime-config check --env "$env" --mapping ./parameters.js || exit 1
done
```

## IAM permissions

The identity running your app needs `ssm:GetParameters` on every path it reads. For `SecureString` parameters it also needs `kms:Decrypt` on the KMS key that encrypts them.

Policy for the `billing` app in `prod` (replace the region, account ID and key ID):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadConfig",
      "Effect": "Allow",
      "Action": "ssm:GetParameters",
      "Resource": [
        "arn:aws:ssm:us-east-1:123456789012:parameter/prod/shared/*",
        "arn:aws:ssm:us-east-1:123456789012:parameter/prod/billing/*",
        "arn:aws:ssm:us-east-1:123456789012:parameter/prod/integrations/*"
      ]
    },
    {
      "Sid": "DecryptSecureStrings",
      "Effect": "Allow",
      "Action": "kms:Decrypt",
      "Resource": "arn:aws:kms:us-east-1:123456789012:key/1234abcd-12ab-34cd-56ef-1234567890ab",
      "Condition": {
        "StringEquals": { "kms:ViaService": "ssm.us-east-1.amazonaws.com" }
      }
    }
  ]
}
```

- Add one `Resource` line per path in your `custom` group.
- If SecureStrings use the AWS-managed key `alias/aws/ssm`, `kms:Decrypt` is usually already allowed for SSM, and you can leave out the second statement.
- Scope each environment's role to its own environment (`/prod/...` only for prod), so a dev deploy can never read prod secrets.
- Only `ssm:GetParameters` is used: no write, list or delete permissions are needed.

---

## Logging

By default, messages go to `console`. They contain names and counts, never values:

| Level | Message |
|---|---|
| `debug` | `[ssm-runtime-config] Fetching 12 parameter(s) in 2 request(s)` |
| `info` | `[ssm-runtime-config] Loaded 12 parameter(s): mysql-host, mysql-password, ...` |
| `info` | `[ssm-runtime-config] Loaded 12 parameter(s): ...; defaults used: timeout-seconds; not set: beta-banner` |
| `info` | `[ssm-runtime-config] Refreshed 12 parameter(s): ...` |
| `warn` | `[ssm-runtime-config] Throttled on GetParametersCommand, retrying: Rate exceeded` |
| `warn` | `[ssm-runtime-config] Background refresh failed, keeping the previous values: ...` |
| `warn` | `[ssm-runtime-config] Using local overrides instead of SSM for: ...` |
| `warn` | `[ssm-runtime-config] dataType in the mapping differs from SSM, SSM's is used: ...` |

Change or silence them with the [`logger` option](#options).

## Errors and troubleshooting

All errors are thrown from `load` (or `loadParameters`) unless noted. Exit at startup when it fails, so a broken config never serves traffic.

### Error classes

Every error this package throws extends `SsmRuntimeConfigError` (which extends `Error`) and has a stable `code`, so you can handle failures without parsing messages. All are exported. No error ever includes a parameter value.

| Class | `code` | Extra properties | Thrown when |
|---|---|---|---|
| `InvalidMappingError` | `ERR_INVALID_MAPPING` | `problems: string[]` | The mapping breaks a [rule](#the-parameters-mapping) |
| `ParametersNotFoundError` | `ERR_PARAMETERS_NOT_FOUND` | `names: string[]` (full SSM names) | Mapped parameters don't exist in SSM |
| `InvalidValueError` | `ERR_INVALID_VALUE` | `failures: { name, dataType, reason }[]` | Values don't match their data type |
| `LoadConflictError` | `ERR_LOAD_CONFLICT` | | `load` is called again with another `env` or mapping |
| `NotLoadedError` | `ERR_NOT_LOADED` | | A value is read before loading finished |
| `UnknownParameterError` | `ERR_UNKNOWN_PARAMETER` | `shortName: string` | A value is read by a short name that isn't mapped |

A bad `env`, a mapping that isn't an object, or invalid options throw a standard `TypeError`. Errors from AWS (credentials, permissions, network) are passed through unchanged from the AWS SDK.

```js
const {
  loadParameters,
  ParametersNotFoundError,
  InvalidValueError,
  SsmRuntimeConfigError,
} = require("@rahulbuilds/ssm-runtime-config");

try {
  await loadParameters({ env: process.env.APP_ENV, parameters });
} catch (error) {
  if (error instanceof ParametersNotFoundError) {
    console.error(`Create these in SSM first: ${error.names.join(", ")}`);
  } else if (error instanceof InvalidValueError) {
    for (const { name, dataType, reason } of error.failures) console.error(`${name} (${dataType}): ${reason}`);
  } else if (error instanceof SsmRuntimeConfigError) {
    console.error(`Config error ${error.code}: ${error.message}`);
  } else {
    console.error(`AWS error ${error.name}: ${error.message}`); // credentials, permissions, network
  }
  process.exit(1);
}
```

### Messages, causes and fixes

| Error message | Cause | Fix |
|---|---|---|
| `Invalid parameters mapping:` followed by a list (`InvalidMappingError`) | The mapping breaks a [rule](#the-parameters-mapping) | Fix each listed item |
| `Invalid env "..."` (`TypeError`) | `env` is empty, missing, or contains `/` or spaces | Pass a single segment such as `dev` or `prod`; check the variable is set |
| `Parameters not found: /prod/...` (`ParametersNotFoundError`) | Those `required: true` parameters don't exist in SSM in this region and account (or, offline, have no override) | Create them, fix the name in the mapping, check the region and account, or add an override |
| `override "..." is not a short name in the mapping` (`InvalidMappingError`) | An override uses a short name that isn't mapped | Fix the typo in `overrides` |
| `... (override from code)` or `(override from env variable)` in an `InvalidValueError` | An override doesn't match the parameter's data type | Fix the override value |
| `Parameter values don't match their data type:` followed by a list (`InvalidValueError`) | A value doesn't fit its SSM data type | Fix the value in SSM (see [Data types](#data-types-and-conversion)) |
| `Parameters already loaded for env "dev", not "prod"` (`LoadConflictError`) | `load` was called twice with different environments | Use one `env` per store, or `store.clear()` first |
| `Parameters already loaded with a different mapping` (`LoadConflictError`) | `load` was called twice with different mapping objects | Import the mapping from one module so every caller passes the same object |
| `Parameters not loaded yet: call loadParameters() at startup first.` (`NotLoadedError`, from `getParameter`) | A value was read before loading finished, or loading failed | `await` the load before starting the app |
| `Unknown parameter "..."` (`UnknownParameterError`, from `getParameter`) | The short name isn't in the mapping | Fix the typo, or add it to the mapping |
| `Could not load credentials from any providers` | The SDK found no credentials | See [AWS credentials](#aws-credentials); for SSO, run `aws sso login` |
| `Region is missing` | No region configured | See [AWS region](#aws-region) |
| `AccessDeniedException ... ssm:GetParameters` | The IAM identity can't read a path | See [IAM permissions](#iam-permissions) |
| `AccessDeniedException ... kms:Decrypt` | It can't decrypt a SecureString | Allow `kms:Decrypt` on the parameter's KMS key |
| `ExpiredTokenException`, `The security token included in the request is expired` | Temporary credentials or the SSO session expired | Refresh them (`aws sso login`), or use a provider that refreshes |
| `ThrottlingException` / `Rate exceeded` | Too many SSM requests in the account | Retried automatically; if it persists, lower `maxConcurrency` or stagger deploys |

To check which identity and region the SDK is using:

```sh
aws sts get-caller-identity
aws configure list
```

## Limits and performance

- **Requests:** `ceil(unique parameters / 10)`. For 30 parameters, 3 requests, sent in parallel.
- **Concurrency:** up to `maxConcurrency` requests at once (default 10), under the SSM `GetParameters` quota, which is shared by the whole account and region.
- **Retries:** 3 attempts with adaptive back-off by default, so a failing startup stops within seconds instead of hanging.
- **After loading,** reads are in-memory map lookups: no network, no async.
- SSM limits enforced before calling AWS: names up to 1011 characters and 15 levels deep.

## Security notes

- Values are held in memory inside `Secret` objects and never logged by this package. Your code can still leak a value after calling `reveal()`, so call it only at the point of use.
- Error messages never contain values. Conversion errors name the parameter and type only.
- Parsed JSON values are deep-frozen, and the store's methods are frozen, so other code can't change loaded config.
- Use `SecureString` for secrets, least-privilege IAM per environment, and roles rather than long-term keys.

## Development

```sh
npm install
npm run check          # lint, format check, type check and tests (also runs before publish)
npm test               # tests only (node:test, no AWS needed)
npm run test:coverage  # tests with a coverage report
npm run lint           # ESLint
npm run format         # Prettier, rewrites files
npm run typecheck      # checks index.d.ts against test-d/
```

Source layout:

| Path | Responsibility |
|---|---|
| `src/index.js` | Public API and the process-wide default store |
| `src/store.js` | `createParameterStore`: load once, serve values, refresh |
| `src/snapshot.js` | Fetch, check and convert; shared by the store and the CLI |
| `src/cli.js` | The `ssm-runtime-config check` command |
| `src/mapping.js` | Checks the mapping and builds full SSM names |
| `src/overrides.js` | Collects local overrides from code and env variables |
| `src/convert.js` | Converts values by SSM data type |
| `src/secret.js` | The `Secret` wrapper |
| `src/errors.js` | Error classes and codes |
| `src/logger.js` | The `logger` option |
| `src/constants.js` | SSM limits and defaults |
| `src/aws/client.js` | Creates the `SSMClient` and logs throttling |
| `src/aws/get-parameters.js` | Batched, concurrency-limited `GetParameters` calls |
| `src/utils/` | Generic helpers (concurrency, objects) |
| `index.d.ts` | TypeScript types |
| `test/` | Unit tests, one file per module |
| `test-d/` | Type tests for `index.d.ts` |

See [CHANGELOG.md](CHANGELOG.md) for release notes and [ROADMAP.md](ROADMAP.md) for planned work.

## License

MIT, see [LICENSE](LICENSE).
