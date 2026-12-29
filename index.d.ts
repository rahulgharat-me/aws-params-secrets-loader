import type { SSMClient, SSMClientConfig } from "@aws-sdk/client-ssm";

/** Holds a sensitive value: prints, stringifies and serializes as "****". */
export declare class Secret<T = unknown> {
  constructor(value: T);
  /** The real value. Call at the point of use only; never log the result. */
  reveal(): T;
  toString(): "****";
  toJSON(): "****";
}

/** Every data type SSM accepts for a parameter. */
export type SsmDataType =
  | "text"
  | "aws:ec2:image"
  | "aws:ssm:integration"
  | "aws:region"
  | "aws:account:id"
  | "boolean"
  | "integer"
  | "float"
  | "binary"
  | "hostname"
  | "email"
  | "ipv4-address"
  | "ipv6-address"
  | "url"
  | "json"
  | "jsonc";

interface ParameterEntryBase {
  /** SSM name, relative to the group's path. */
  name: string;
  /**
   * The parameter's SSM data type. Optional. Used to convert an override when SSM can't be asked: offline, or
   * when the parameter isn't in SSM. Online, SSM's data type wins, and a different one here logs a warning.
   */
  dataType?: SsmDataType;
  /** Same as `dataType`. */
  "data-type"?: SsmDataType;
}

/**
 * A mapping entry with options. A plain string is the same as `{ name }`.
 * Parameters are optional unless `required: true`: a missing one has the value `undefined`, and `has()` is false.
 */
export type ParameterEntry =
  | (ParameterEntryBase & {
      /** Fail the load when the parameter is missing in SSM. Default: false. */
      required?: boolean;
    })
  | (ParameterEntryBase & {
      /** Value used when the parameter is missing in SSM. Used as-is (not converted), and frozen. */
      default: unknown;
      required?: false;
    });

/** Short name -> SSM name, or an entry with options. */
export type ParameterGroup = Record<string, string | ParameterEntry>;

/** A secret in AWS Secrets Manager. A plain string is the same as `{ name }`. Secrets are always required. */
export interface SecretEntry {
  /** Secret name, relative to /<env>/. */
  name: string;
  /** How to read the secret. "json" (the default): the JSON object as stored. "text": the text as it is. */
  dataType?: "json" | "text";
  /** Same as `dataType`. */
  "data-type"?: "json" | "text";
  /** Keys the JSON object must have (not null). If any is missing, the load fails. Default: no check. */
  requiredKeys?: readonly string[];
  /** Same as `requiredKeys`. */
  "required-keys"?: readonly string[];
  /** Always true, so it can be left out. */
  required?: true;
}

export interface ParameterMapping {
  /** This app's folder: app parameters live under /<env>/<appPrefix>/. Required when `app` is used. */
  appPrefix?: string;
  /** Same as `appPrefix`. */
  "app-prefix"?: string;
  /** Under /<env>/shared/ (used by several apps). */
  shared?: ParameterGroup;
  /** Under /<env>/<appPrefix>/ (this app only). */
  app?: ParameterGroup;
  /** Any path under /<env>/. */
  custom?: ParameterGroup;
  /** Secrets Manager secrets, under /<env>/. Needs `@aws-sdk/client-secrets-manager`. */
  secrets?: Record<string, string | SecretEntry>;
}

/** How full loads and refreshes are doing. Refreshes by name don't count. */
export interface RefreshStatus {
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  /** Failures since the last success; 0 when healthy. */
  consecutiveFailures: number;
  /** Message of the latest failure, or null when healthy. May contain AWS names and ARNs, never values. */
  lastError: string | null;
}

export interface LoadOptions {
  /** First segment of every SSM path, e.g. "dev" or "prod". */
  env: string;
  parameters: ParameterMapping;
  /**
   * Milliseconds between background refreshes, 1000 to 2147483647 (about 24.8 days). Off when omitted.
   * Only the first successful load starts the timer. A failed refresh keeps the previous values.
   */
  refreshInterval?: number;
  /**
   * Called after a refresh with the short names whose value changed, for example to rebuild a database pool.
   * The refresh waits for it. Its errors are logged and don't fail the refresh. Not called for the first load.
   */
  onChange?: (changed: string[]) => unknown;
  /** AWS settings, the same as in `createParameterStore()`. Set them here or there, not both. */
  client?: StoreOptions["client"];
  clientConfig?: StoreOptions["clientConfig"];
  secretsClient?: StoreOptions["secretsClient"];
  /**
   * Local values replacing what SSM holds, by short name. Each is converted and validated by the parameter's
   * data type in SSM, like an SSM value (`"5432"` for an integer parameter becomes `5432`); a parameter missing
   * from SSM is treated as text. Overridden parameters are fetched without decryption, only for their data type.
   * Take precedence over `envOverrides`. Every load logs a warning naming the overridden parameters.
   */
  overrides?: Record<string, string | number | boolean | object>;
  /**
   * Read overrides from env variables: `true` for `CONFIG_OVERRIDE_<SHORT_NAME>` ("mysql-host" -> CONFIG_OVERRIDE_MYSQL_HOST),
   * or a string for your own prefix. Off by default.
   */
  envOverrides?: boolean | string;
  /**
   * Make no AWS calls; no credentials needed. Values come only from `overrides`, `envOverrides` and defaults.
   * An override is converted by the entry's `dataType` when given, otherwise kept as a string.
   * A required parameter without an override fails the load. Default: false.
   */
  offline?: boolean;
}

export interface Logger {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface StoreOptions {
  /** Your own SSMClient. Default: one created on first load (region and credentials from the default chain). */
  client?: SSMClient;
  /** Your own SecretsManagerClient. Default: one created with `clientConfig` when the mapping has secrets. */
  secretsClient?: { send(command: any): Promise<any> };
  /** Config for the default clients (SSM and Secrets Manager); cannot be combined with `client`. */
  clientConfig?: SSMClientConfig;
  /** Default: console. Pass false to silence. Values are never logged, only names. */
  logger?: Logger | false | null;
  /** Max concurrent requests to each AWS service. Default: 10. */
  maxConcurrency?: number;
}

export interface ParameterStore {
  /** Fetch and convert every mapped parameter. Loads once; later calls with the same arguments share the result. */
  load(options: LoadOptions): Promise<void>;
  /**
   * Download parameters again, then replace the values in one step. Reads return the previous
   * values until then; if it fails they stay in place and the promise rejects. Rejects if never loaded.
   *
   * Pass a short name, or several, to refresh only those, for example after a 401. Names refreshed this
   * way less than 5 seconds ago are not fetched again. Rejects if a name isn't in the mapping.
   */
  refresh(names?: string | readonly string[]): Promise<void>;
  /**
   * A loaded value by short name. An optional parameter that isn't set returns a Secret holding `undefined`.
   * Throws if not loaded or not mapped.
   */
  get<T = unknown>(shortName: string): Secret<T>;
  /** Whether the short name has a value (from SSM or its default). Throws if not loaded. */
  has(shortName: string): boolean;
  /** Every short name that has a value. Throws if not loaded. */
  keys(): string[];
  /** Whether loading has finished. Never throws. */
  isLoaded(): boolean;
  /** How full loads and refreshes are doing, for health checks. Never throws. */
  refreshStatus(): RefreshStatus;
  /** Stop background refreshes. Values stay available. */
  stop(): void;
  /** Stop refreshes and forget everything, so the store can be loaded again with any env or mapping. */
  clear(): void;
}

export declare function createParameterStore(options?: StoreOptions): ParameterStore;

/** Load the process-wide default store. */
export declare function loadParameters(options: LoadOptions): Promise<void>;
/** Read from the process-wide default store. */
export declare function getParameter<T = unknown>(shortName: string): Secret<T>;
export declare function hasParameter(shortName: string): boolean;
/** Refresh the process-wide default store. See `ParameterStore.refresh`. */
export declare function refreshParameters(names?: string | readonly string[]): Promise<void>;
/** How the process-wide default store's loads and refreshes are doing. See `ParameterStore.refreshStatus`. */
export declare function getRefreshStatus(): RefreshStatus;
/** Stop the process-wide default store's background refreshes. */
export declare function stopParameterRefresh(): void;

/** Base class of every error this package throws. Check `code` to tell failures apart. */
export declare class AwsParamsSecretsLoaderError extends Error {
  readonly code:
    | "ERR_INVALID_MAPPING"
    | "ERR_PARAMETERS_NOT_FOUND"
    | "ERR_INVALID_VALUE"
    | "ERR_SECRETS_UNAVAILABLE"
    | "ERR_LOAD_CONFLICT"
    | "ERR_NOT_LOADED"
    | "ERR_UNKNOWN_PARAMETER";
}

/** The parameters mapping breaks a rule. Thrown by `load` before any AWS call. */
export declare class InvalidMappingError extends AwsParamsSecretsLoaderError {
  constructor(problems: string[]);
  readonly code: "ERR_INVALID_MAPPING";
  /** One entry per rule broken. */
  readonly problems: string[];
}

/** One or more mapped parameters don't exist in SSM. Thrown by `load`. */
export declare class ParametersNotFoundError extends AwsParamsSecretsLoaderError {
  constructor(names: string[]);
  readonly code: "ERR_PARAMETERS_NOT_FOUND";
  /** Full SSM names that were not found. */
  readonly names: string[];
}

/** One failed value conversion. Never includes the value. */
export interface ValueFailure {
  /** Full SSM name. */
  name: string;
  dataType: string;
  reason: string;
}

/** One secret that can't be read. */
export interface SecretFailure {
  /** Full secret name. */
  name: string;
  reason: string;
}

/** One or more secrets are missing, denied, or not text. Thrown by `load` and `refresh`. */
export declare class SecretsUnavailableError extends AwsParamsSecretsLoaderError {
  constructor(failures: SecretFailure[]);
  readonly code: "ERR_SECRETS_UNAVAILABLE";
  readonly failures: SecretFailure[];
}

/** One or more values don't match their data type. Thrown by `load`. */
export declare class InvalidValueError extends AwsParamsSecretsLoaderError {
  constructor(failures: ValueFailure[]);
  readonly code: "ERR_INVALID_VALUE";
  readonly failures: ValueFailure[];
}

/** `load` was called again with a different env or mapping. */
export declare class LoadConflictError extends AwsParamsSecretsLoaderError {
  constructor(message: string);
  readonly code: "ERR_LOAD_CONFLICT";
}

/** A value was read before loading finished. Thrown by `get`, `has` and `keys`. */
export declare class NotLoadedError extends AwsParamsSecretsLoaderError {
  constructor();
  readonly code: "ERR_NOT_LOADED";
}

/** A value was read by a short name that isn't in the mapping. Thrown by `get` and `refresh`. */
export declare class UnknownParameterError extends AwsParamsSecretsLoaderError {
  constructor(shortName: string);
  readonly code: "ERR_UNKNOWN_PARAMETER";
  readonly shortName: string;
}
