"use strict";

module.exports = {
  appPrefix: "billing",
  shared: { "db-host": { name: "db-host", required: true, dataType: "text" } },
  app: { "max-retries": { name: "max-retries", required: true, dataType: "integer" } },
};
