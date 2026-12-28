# Roadmap

Ideas for later. Not part of the published package.

## Secrets with fixed names

Secrets Manager secrets are always read from `/<env>/<name>`. Secrets that AWS creates itself, such as `rds!db-...`, have fixed names and can't be mapped yet. A `fullName` option, used exactly as written, would allow them.
