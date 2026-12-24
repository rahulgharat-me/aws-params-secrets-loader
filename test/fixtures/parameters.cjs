"use strict";

module.exports = {
  appPrefix: "billing",
  shared: { "db-host": { name: "db-host", required: true } },
  app: {
    "max-retries": { name: "max-retries", required: true },
    timeout: { name: "timeout", default: 30 },
    beta: "beta",
  },
};
