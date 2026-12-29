// Compile-time checks of index.d.ts: `npm run typecheck` fails if these stop type-checking.
import {
  createParameterStore,
  getParameter,
  getRefreshStatus,
  loadParameters,
  refreshParameters,
  stopParameterRefresh,
  InvalidMappingError,
  SecretsUnavailableError,
  AwsParamsSecretsLoaderError,
  type ParameterMapping,
  type Secret,
} from "../index.js";

const parameters: ParameterMapping = {
  appPrefix: "billing",
  app: {
    port: { name: "port", required: true, dataType: "integer" },
    timeout: { name: "timeout", default: 30 },
    beta: "beta",
  },
  secrets: {
    "mysql-db": { name: "mysql/app", requiredKeys: ["host"] },
    stripe: { name: "stripe", dataType: "text" },
    api: "api",
  },
};

export async function usage(): Promise<number> {
  await loadParameters({
    env: "dev",
    parameters,
    refreshInterval: 60_000,
    envOverrides: true,
    clientConfig: { region: "us-east-1" },
    onChange: async (names) => names.includes("port"),
    overrides: { port: 8080 },
  });
  await refreshParameters();
  await refreshParameters("port");
  stopParameterRefresh();
  const lastSuccess: number | undefined = getRefreshStatus().lastSuccessAt?.getTime();
  if (lastSuccess === undefined) return 0;
  const port: Secret<number> = getParameter<number>("port");

  const store = createParameterStore({ clientConfig: { region: "us-east-1" }, logger: false, maxConcurrency: 5 });
  await store.load({ env: "dev", parameters });
  const keys: string[] = store.keys();
  await store.refresh();
  await store.refresh(["port", "timeout"]);
  store.stop();
  store.clear();
  await store.load({ env: "dev", parameters, offline: true, overrides: { port: "8080" } });

  const mysql = store.get<{ host: string; password: string }>("mysql-db").reveal();
  mysql.password.toUpperCase();

  try {
    store.get("missing");
  } catch (error) {
    if (error instanceof SecretsUnavailableError) error.failures.map(({ name, reason }) => `${name}: ${reason}`);
    if (error instanceof InvalidMappingError) error.problems.map((problem) => problem.toUpperCase());
    if (error instanceof AwsParamsSecretsLoaderError && error.code === "ERR_NOT_LOADED") return keys.length;
  }
  return port.reveal();
}

export const hyphenated: ParameterMapping = {
  "app-prefix": "billing",
  app: { port: { name: "port", "data-type": "integer" } },
  secrets: { "mysql-db": { name: "mysql/app", "required-keys": ["host"], "data-type": "json" } },
};

// @ts-expect-error a default can't be combined with required: true
export const invalid: ParameterMapping = { shared: { a: { name: "a", default: 1, required: true } } };

// @ts-expect-error dataType must be an SSM data type
export const badType: ParameterMapping = { shared: { a: { name: "a", dataType: "int" } } };

// @ts-expect-error a secret is always required, so it can't have a default
export const secretDefault: ParameterMapping = { secrets: { a: { name: "a", default: 1 } } };
