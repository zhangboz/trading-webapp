# Coding-agent workflows

The root `lab` command is the supported automation surface for Codex and other
coding agents. It wraps the same application services used by the API and
browser, while adding discoverable contracts, explicit mutation and network
gates, database selection, compact JSON, and deep links for human inspection.

The browser remains the best place for a person to inspect a strategy, dataset,
run, experiment, or portfolio result. The CLI is the reproducible evidence path.

## First contact and acceptance

Install from the committed npm lockfiles, inspect the contract, and run the
offline acceptance journey:

```text
npm ci
npm --silent run lab -- doctor
npm --silent run lab -- manifest
npm --silent run lab -- version
npm --silent run lab -- smoke
```

`version`, `doctor`, `manifest`, and `help` are side-effect-free: they do not
open, create, seed, or migrate a database. `doctor` reports whether optional
configuration is present but never returns an environment value. `manifest`
returns the versioned command definitions and is authoritative when prose and
an executable option ever disagree.

`smoke` creates a temporary database, disables external acquisition, exercises
the deterministic synthetic dataset and saved-strategy path, verifies and
reproduces its evidence, emits one structured result, and cleans up. It never
uses or populates the shared application database.

Use `npm --silent` so npm's wrapper output does not contaminate machine-readable
stdout. JSON is the default. Report actions can return a human-readable artifact
with `--format markdown`.

The exit-code contract is:

| Code | Meaning |
| --- | --- |
| `0` | The command completed successfully. |
| `1` | Invocation, configuration, or service failure. |
| `2` | The request was understood but was rejected by a domain check, cancelled, failed, or did not complete successfully. |

Always inspect the structured state as well as the process exit code.

## Persistence modes

| Invocation | Persistence and visibility |
| --- | --- |
| `lab doctor`, `manifest`, `help`, or `version` | No database access or mutation. |
| `lab smoke` | Temporary, offline database; cleaned up automatically. |
| `lab bootstrap --yes` | Initialize schemas, built-in strategies, and deterministic synthetic demo data without network or background scheduling. |
| A database-backed action without `--db` | Shared `data/trading.db`; the server must be stopped for mutations, and results become visible after it restarts. |
| A database-backed action with `--db ABSOLUTE_PATH` | The explicit database; use the same path throughout the journey. |

The shared database is the correct default only when the user asked for work
that should appear in the app. Use an explicit database for experiments,
diagnostics, and disposable agent work. Selecting a database and selecting
network behavior are independent: `--db` does not enable or disable the network.

Every action that persists, queues, runs, cancels, imports, refreshes, saves, or
reproduces state requires `--yes`. The refusal without `--yes` is a safety
boundary, not an error to bypass automatically. Preview or inspect first.
Some dataset previews persist a bounded review artifact and are marked as
mutations in `manifest`; they still require `--yes`.

Database-backed read actions use a disposable in-memory view. Any compatibility
schema work happens only in memory; read commands do not write migrations, seed
rows, timestamps, or bytes back to the selected database. Do not point `--db`
at an unrelated file, and do not switch database paths halfway through a
workflow because IDs are local to their database.

### One writer for the shared database

The app uses an in-memory SQL.js database and saves the complete file. The
server and CLI must never mutate `data/trading.db` concurrently. `doctor`
reports `sharedDatabaseWriter` and `sharedCliMutationReady`. When the localhost
server is reachable, shared read commands remain safe, but every shared CLI
mutation fails closed before opening the database.

Use this sequence for a result that should appear in the human UI:

1. stop the app server cleanly;
2. run the reviewed CLI mutation with `--yes`;
3. restart the server;
4. open the returned app hash.

An explicit `--db` path is independent of the app's shared database and does
not require stopping the app. To inspect it in the browser, deliberately start
the app against that same path only after the CLI process has closed it.

On a fresh checkout where `doctor` reports that the shared database does not
exist, run:

```text
npm --silent run lab -- bootstrap --yes
```

Bootstrap performs no provider request and starts no background scheduler. It
creates only the application schema, built-in strategies, and deterministic
synthetic demo dataset. It is not a substitute when the user requested real
historical data.

## Credentials, cache, and network

Do not read or reveal `.env` values. Never pass provider credentials on the
command line, write them into strategy source or experiment specs, include them
in issue text, or paste them into reports. Configuration reports may state only
whether a credential is configured.

Prefer this escalation order for market data:

1. Inspect local dataset and cache status.
2. Resolve an existing immutable snapshot.
3. Estimate missing coverage without contacting the provider.
4. Use cache-only acquisition when cached bars suffice.
5. Ask the user before any live acquisition.
6. For an authorized live Tiingo action, pass both `--yes` and
   `--allow-network`.

Representative commands are:

```text
npm --silent run lab -- dataset tiingo-cache-status
npm --silent run lab -- dataset tiingo-estimate --symbol SPY --from 2025-01-01 --to 2025-12-31 --mode cache-only
npm --silent run lab -- dataset tiingo-cache-only --symbol SPY --from 2025-01-01 --to 2025-12-31 --adjustment-status raw --yes
npm --silent run lab -- dataset tiingo-ingest --symbol SPY --from 2025-01-01 --to 2025-12-31 --adjustment-status provider-adjusted --yes --allow-network
```

The final command is the only example above authorized to contact Tiingo. An
estimate must remain dry-run, and cache-only mode must make zero provider
requests. `--allow-network` does not replace `--yes`, and `--yes` does not imply
network permission.

## Resolve data before research

Use `dataset resolve` instead of guessing dataset or snapshot identifiers:

```text
npm --silent run lab -- dataset resolve --symbol SPY --timeframe 1d --source-kind demo
npm --silent run lab -- dataset resolve --symbol SPY --timeframe 1d --source-kind tiingo
```

Source-kind aliases are:

| Requested value | Meaning |
| --- | --- |
| `demo` or `synthetic` | Bundled deterministic synthetic bars. |
| `tiingo`, `external`, or `real` | Tiingo EOD / real-provider datasets already present in the selected database. |
| `csv` | User-imported CSV datasets. |

Resolution selects existing local evidence; it does not authorize acquisition.
If the requested real dataset is unavailable, report that result and ask before
acquiring data. Never retry with `demo` unless the user explicitly accepts a
synthetic substitute.

For every selected dataset, retain and report:

- source class and provider;
- dataset and revision IDs;
- immutable snapshot ID and content hash;
- symbol, timeframe, and covered date range;
- raw, adjusted, or unknown adjustment status;
- quality status, exclusions, and warnings.

A symbol such as `SPY` does not prove that its bars are real. Only the returned
provenance and immutable snapshot evidence establish what was used.

## Strategy journey

Use one database throughout. The examples omit `--db`; they therefore operate
on the shared app database and are visible in the Strategy Workbench.

```text
npm --silent run lab -- dataset resolve --symbol SPY --timeframe 1d --source-kind demo
npm --silent run lab -- strategy list
npm --silent run lab -- strategy show --strategy sma-crossover --version 1
npm --silent run lab -- strategy validate --source-file PATH_TO_STRATEGY
npm --silent run lab -- strategy save --source-file PATH_TO_STRATEGY --yes
npm --silent run lab -- strategy run --strategy sma-crossover --version 1 --snapshot-id SNAPSHOT_ID --starting-cash 10000 --set fastPeriod=10 --set slowPeriod=30 --yes
npm --silent run lab -- strategy report --run-id RUN_ID
npm --silent run lab -- strategy report --run-id RUN_ID --format markdown
npm --silent run lab -- strategy reproduce --run-id RUN_ID --yes
```

`--set name=value` is repeatable. Let the manifest-declared option type perform
coercion and validation; do not encode a JSON object into one `--set`. Unknown,
duplicate, non-finite, fractional-integer, or out-of-range parameters must be
reported rather than silently clamped.

Saving creates an immutable strategy version. Never edit a historical version
in place. Before comparing the original and reproduction, verify that the
strategy source/AST hashes, engine version, snapshot ID/hash, normalized
parameters, starting cash, costs, date range, and timeframe agree.

## Backtest, experiment, and portfolio groups

The remaining groups follow the same contract:

```text
npm --silent run lab -- help backtest
npm --silent run lab -- backtest run --strategy sma-crossover --version latest --dataset-id DATASET_ID --set fastPeriod=10 --set slowPeriod=30 --starting-cash 10000 --yes
npm --silent run lab -- backtest show --run-id RUN_ID
npm --silent run lab -- backtest compare --run-id RUN_1 --run-id RUN_2
npm --silent run lab -- backtest report --run-id RUN_ID --format markdown
npm --silent run lab -- backtest reproduce --run-id RUN_ID --yes
npm --silent run lab -- help experiment
npm --silent run lab -- experiment preview --strategy sma-crossover --version latest --dataset-id DATASET_ID --type walk-forward --grid fastPeriod=5,10,20 --grid slowPeriod=30,60
npm --silent run lab -- experiment run --strategy sma-crossover --version latest --dataset-id DATASET_ID --type parameter-sweep --grid fastPeriod=5,10,20 --grid slowPeriod=30,60 --yes
npm --silent run lab -- portfolio example
npm --silent run lab -- portfolio run --spec-file PATH_TO_SPEC --yes
npm --silent run lab -- portfolio report --run-id RUN_ID --format markdown
npm --silent run lab -- portfolio reproduce --run-id RUN_ID --yes
```

Use `manifest` for each action's exact options. Preview an experiment before
launching it, preserve its immutable spec and snapshot evidence, poll compact
status rather than repeatedly fetching full results, and verify/reproduce
selected results.

When an action accepts multiple runs, repeat the option:

```text
--run-id RUN_1 --run-id RUN_2 --run-id RUN_3
```

Do not supply a comma-separated string or a JSON array unless the manifest
explicitly declares that representation.

## Human inspection

Successful JSON responses may contain an app route or URL. When the user wants a
human point of view:

1. use the shared database while its server is stopped, or deliberately use an
   explicit database with only one writer;
2. after the CLI process closes the database, start the normal localhost
   development server;
3. open the returned route;
4. confirm that the visible source label, snapshot evidence, parameters,
   warnings, metrics, and state agree with the CLI result.

Do not expose the server on a LAN or public interface merely to make inspection
easier. The ordinary single-user APIs do not provide account authentication.

## Required final report

Every completed agent research journey must state:

1. **Action:** the lab commands or workflow performed and whether any state was
   saved, queued, cancelled, refreshed, or reproduced.
2. **Execution mode:** shared, explicit, or temporary database; the exit code
   and final structured state; whether the result is visible in the app.
3. **Network:** whether network access was authorized and whether provider
   requests were actually made; for cache work, the requested cache mode and
   request count.
4. **Data truth:** synthetic demo, user CSV, or real provider; provider,
   adjustment status, dataset/revision ID, snapshot ID/hash, symbol, timeframe,
   range, and material quality warnings.
5. **Strategy/spec:** immutable strategy ID/version and source/AST hashes, or
   the portfolio/experiment spec identity; normalized non-secret parameters,
   starting cash, costs, engine/language version, and relevant limits.
6. **Outcome:** run or experiment IDs, terminal state, objective and principal
   metrics, plus failures, cancellations, exclusions, or scoped warnings.
7. **Evidence checks:** snapshot verification and reproduction outcome,
   including any hash or metric mismatch.
8. **Human view:** the returned app route or URL when applicable and what the
   user should inspect there.
9. **Limitations:** at minimum, whether data is synthetic or daily-only and any
   material execution, liquidity, slippage, corporate-action, tax, sample-size,
   or selection-bias limitation relevant to the conclusion.

Never include `.env` contents, credential values, authorization headers, or
admin tokens in this report.

## Related domain references

- [Trading DSL v1](strategy-language-v1.md)
- [Backtesting architecture](backtesting-architecture.md)
- [Market Data Foundation v4](market-data-foundation-v4.md)
- [Tiingo cache and free-tier controls](tiingo-free-tier-cache-v6.md)
- [Experiments and worker lifecycle](experiments.md)
