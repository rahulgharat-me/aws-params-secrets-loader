#!/usr/bin/env node
"use strict";

/**
 * Command line: `aws-params-secrets-loader check` verifies, before a deploy, that every parameter
 * and secret in a mapping exists and has a valid value. It prints names, paths and data types,
 * never values.
 * @module cli
 */

const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { pathToFileURL } = require("node:url");
const { inspectParameters } = require("./snapshot");
const { createClient, createSecretsClient } = require("./aws/client");
const { SILENT_LOGGER } = require("./logger");

const USAGE = `Usage: aws-params-secrets-loader check --env <env> --mapping <file> [options]

Checks that every parameter and secret in the mapping exists and has a valid value.
Prints names and data types only, never values.

Options:
  --env <env>          Environment, the first segment of every path (e.g. prod)
  --mapping <file>     Module exporting the parameters mapping (.js, .cjs, .mjs or .json)
  --region <region>    AWS region (default: AWS_REGION or the profile's region)
  --profile <profile>  AWS profile from ~/.aws (default: AWS_PROFILE)
  --strict             Also fail when a parameter that isn't required is not in SSM
                       (one with a default is still fine)
  --json               Print the report as JSON
  -h, --help           Show this help

Exit codes: 0 all good, 1 problems found or AWS error, 2 wrong usage.
Parameters are optional unless the mapping marks them "required: true". Secrets are always required.`;

const OPTIONS = {
  env: { type: "string" },
  mapping: { type: "string" },
  region: { type: "string" },
  profile: { type: "string" },
  strict: { type: "boolean", default: false },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

const SYMBOL = { found: "✔", override: "✔", default: "•", absent: "•", missing: "✖", unavailable: "✖", invalid: "✖" };

/** @param {import("./snapshot").ReportEntry} entry */
function describe(entry) {
  if (entry.declaredDataType) return `${entry.dataType}, but the mapping says dataType "${entry.declaredDataType}"`;
  switch (entry.status) {
    case "found":
      return entry.source ? `secret, ${entry.dataType}` : entry.dataType;
    case "default":
      return "not in SSM, default used";
    case "override":
      return `${entry.dataType}, local override`;
    case "absent":
      return "not in SSM, not set";
    case "missing":
      return "NOT FOUND";
    case "unavailable":
      return `SECRET UNAVAILABLE: ${entry.reason}`;
    case "invalid":
      return `INVALID ${entry.dataType}: ${entry.reason}`;
  }
}

/** Load the mapping module; works for CommonJS, ES modules and JSON. */
async function loadMapping(file) {
  const fullPath = path.resolve(file);
  if (fullPath.endsWith(".json")) return JSON.parse(await readFile(fullPath, "utf8"));
  const loaded = await import(pathToFileURL(fullPath).href);
  return loaded.default ?? loaded;
}

function formatTable(report, strict) {
  const width = (key) => Math.max(...report.map((entry) => entry[key].length));
  const [shortWidth, nameWidth] = [width("shortName"), width("name")];
  return report
    .map(
      (entry) =>
        `${isProblem(entry, strict) ? "✖" : SYMBOL[entry.status]} ${entry.shortName.padEnd(shortWidth)}  ${entry.name.padEnd(nameWidth)}  ${describe(entry)}`
    )
    .join("\n");
}

/** Whether a report entry fails the check. A declared dataType that SSM disagrees with always does. */
function isProblem(entry, strict) {
  if (entry.declaredDataType) return true;
  return ["missing", "unavailable", "invalid", ...(strict ? ["absent"] : [])].includes(entry.status);
}

function summarize(report, strict) {
  const count = (statuses) => report.filter((entry) => statuses.includes(entry.status)).length;
  const problemCount = report.filter((entry) => isProblem(entry, strict)).length;
  const parts = [`${count(["found"])} found`];
  if (count(["default"])) parts.push(`${count(["default"])} using default`);
  if (count(["absent"])) parts.push(`${count(["absent"])} not set`);
  if (problemCount) parts.push(`${problemCount} problem(s)`);
  return `${problemCount ? "✖" : "✔"} ${report.length} parameter(s): ${parts.join(", ")}`;
}

/**
 * Run the CLI.
 * @param {string[]} argv Arguments after the executable and script name.
 * @param {object} [io] Overrides, for tests.
 * @param {{ send: Function }} [io.client]
 * @param {{ send: Function }} [io.secretsClient]
 * @param {(line: string) => void} [io.out]
 * @param {(line: string) => void} [io.err]
 * @returns {Promise<number>} Exit code.
 */
async function run(argv, { client, secretsClient, out = console.log, err = console.error } = {}) {
  let args;
  try {
    const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    args = { ...values, command: positionals[0] };
  } catch (error) {
    err(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    out(USAGE);
    return 0;
  }
  if (args.command !== "check" || !args.env || !args.mapping) {
    err(USAGE);
    return 2;
  }

  try {
    if (args.profile) process.env.AWS_PROFILE = args.profile;
    const mapping = await loadMapping(args.mapping);
    const clientConfig = args.region ? { region: args.region } : {};
    const { report } = await inspectParameters({
      env: args.env,
      mapping,
      client: client ?? createClient(clientConfig),
      getSecretsClient: () => secretsClient ?? createSecretsClient(clientConfig),
      logger: SILENT_LOGGER,
    });

    out(
      args.json
        ? JSON.stringify(report, null, 2)
        : `${formatTable(report, args.strict)}\n\n${summarize(report, args.strict)}`
    );
    return report.some((entry) => isProblem(entry, args.strict)) ? 1 : 0;
  } catch (error) {
    // Mapping errors, credentials, permissions, network: messages never contain values
    err(`✖ ${error.message}`);
    return 1;
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { run };
