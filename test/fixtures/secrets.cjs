"use strict";

module.exports = {
  shared: { "db-host": { name: "db-host", required: true } },
  secrets: { "mysql-db": { name: "mysql/app" }, stripe: { name: "stripe", dataType: "text" }, gone: "gone" },
};
