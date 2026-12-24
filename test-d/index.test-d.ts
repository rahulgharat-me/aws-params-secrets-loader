// Compile-time checks of index.d.ts: `npm run typecheck` fails if these stop type-checking.
import {
  createParameterStore,
  getParameter,
  loadParameters,
  refreshParameters,
  stopParameterRefresh,
  InvalidMappingError,
  SsmRuntimeConfigError,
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
};

export async function usage(): Promise<number> {
  await loadParameters({
    env: "dev",
    parameters,
    refreshInterval: 60_000,
    envOverrides: true,
    overrides: { port: 8080 },
  });
  await refreshParameters();
  stopParameterRefresh();
  const port: Secret<number> = getParameter<number>("port");

  const store = createParameterStore({ clientConfig: { region: "us-east-1" }, logger: false, maxConcurrency: 5 });
  await store.load({ env: "dev", parameters });
  const keys: string[] = store.keys();
  await store.refresh();
  store.stop();
  store.clear();
  await store.load({ env: "dev", parameters, offline: true, overrides: { port: "8080" } });

  try {
    store.get("missing");
  } catch (error) {
    if (error instanceof InvalidMappingError) error.problems.map((problem) => problem.toUpperCase());
    if (error instanceof SsmRuntimeConfigError && error.code === "ERR_NOT_LOADED") return keys.length;
  }
  return port.reveal();
}

// @ts-expect-error a default can't be combined with required: true
export const invalid: ParameterMapping = { shared: { a: { name: "a", default: 1, required: true } } };

// @ts-expect-error dataType must be an SSM data type
export const badType: ParameterMapping = { shared: { a: { name: "a", dataType: "int" } } };
