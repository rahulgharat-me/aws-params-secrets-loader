import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as esm from "../src/index.js";
import {
  loadParameters,
  getParameter,
  hasParameter,
  refreshParameters,
  stopParameterRefresh,
  getRefreshStatus,
  createParameterStore,
  Secret,
  AwsParamsSecretsLoaderError,
  InvalidMappingError,
  ParametersNotFoundError,
  InvalidValueError,
  SecretsUnavailableError,
  LoadConflictError,
  NotLoadedError,
  UnknownParameterError,
} from "../src/index.js";

const PUBLIC_API = {
  loadParameters,
  getParameter,
  hasParameter,
  refreshParameters,
  stopParameterRefresh,
  getRefreshStatus,
  createParameterStore,
  Secret,
  AwsParamsSecretsLoaderError,
  InvalidMappingError,
  ParametersNotFoundError,
  InvalidValueError,
  SecretsUnavailableError,
  LoadConflictError,
  NotLoadedError,
  UnknownParameterError,
};

describe("public API", () => {
  it("every export works as an ESM named import", () => {
    for (const [name, value] of Object.entries(PUBLIC_API)) assert.equal(typeof value, "function", name);
  });

  it("exports exactly the documented API", () => {
    assert.deepEqual(Object.keys(esm.default).sort(), Object.keys(PUBLIC_API).sort());
  });

  it("every error class extends AwsParamsSecretsLoaderError and Error, with name and code", () => {
    const errors = [
      new InvalidMappingError(["x"]),
      new ParametersNotFoundError(["/a"]),
      new InvalidValueError([{ name: "/a", dataType: "integer", reason: "r" }]),
      new SecretsUnavailableError([{ name: "/a", reason: "r" }]),
      new LoadConflictError("m"),
      new NotLoadedError(),
      new UnknownParameterError("a"),
    ];
    for (const error of errors) {
      assert.ok(error instanceof AwsParamsSecretsLoaderError && error instanceof Error);
      assert.equal(error.name, error.constructor.name);
      assert.match(error.code, /^ERR_[A-Z_]+$/);
    }
  });

  it("the default store reports that it isn't loaded", () => {
    assert.throws(() => getParameter("x"), NotLoadedError);
    assert.throws(() => hasParameter("x"), NotLoadedError);
  });
});
