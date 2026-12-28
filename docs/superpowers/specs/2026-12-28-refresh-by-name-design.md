# Refresh parameters by name

**Status:** approved 2026-12-28. Target version: 1.0.0.

## Why

A password or API key can be rotated while an app is running. When a call then fails with 401 or access denied, the app should re-read only that key from SSM and retry once, without downloading every parameter.

## Design

`refreshParameters(names?)` and `store.refresh(names?)` take a short name, an array of short names, or nothing (everything, as before).

- **Failure:** the current values stay and the promise rejects.
- **Several names:** replaced together, in one step.
- **Unknown short name:** rejects with `UnknownParameterError` before any AWS call. An empty array or a non-string is a `TypeError`.
- **Concurrent calls** for the same name share one request.
- **Overlapping refreshes:** a download that started earlier never overwrites a value from one that started later.
- **Gap:** a name successfully refreshed by name less than 5 seconds ago is skipped, so a key that is really wrong can't use up the account-wide SSM quota. A failed refresh doesn't start the gap. A full refresh is never skipped and doesn't start the gap. A list is skipped or shared only as a whole, so related values never get mixed versions.
- Conversion, overrides, offline mode, defaults and `required` work as in a full refresh.

## Approaches

1. **Extend the existing function (chosen).** One concept, no new export.
2. Separate `refreshParameter()`: does the same job under a second name.
3. Built-in retry wrapper: would have to guess every library's auth errors. The app does the retry.

## Not included

Rebuilding objects made from an old value, such as database pools. The app does that after the refresh.
