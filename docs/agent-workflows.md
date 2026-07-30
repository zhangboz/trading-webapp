# Coding-agent workflows

The root `lab` command is the supported automation surface for Codex and other
coding agents. It wraps the same application services used by the API and
browser, while adding discoverable contracts, explicit mutation and network
gates, database selection, compact JSON, and deep links for human inspection.

The browser remains the best place for a person to inspect a strategy, dataset,
run, experiment, or portfolio result. The CLI is the reproducible evidence path.

## First contact and acceptance

Use Node.js 22 or newer. Install from the committed npm lockfiles, inspect the
contract, and run the offline acceptance journey:

```text
npm ci
npm --silent run lab -- doctor
npm --silent run lab -- manifest
npm --silent run lab -- version
npm --silent run lab -- smoke
```

Codex Desktop may provide Node.js through its workspace dependency runtime
without putting `npm` on the terminal `PATH`. In that case, discover the bundled
Node.js path and run `<NODE_PATH> server/lab-cli.js COMMAND ...`. This executes
the exact same registry and output contracts; it does not require reading
application code. Continue to use `manifest` and `help` for discovery.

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
| A database-backed action without `--db` | Shared `data/trading.db`; confirmed mutations may run while the localhost server is active, and committed results appear after the UI refreshes. |
| A database-backed action with `--db ABSOLUTE_PATH` | The explicit database; use the same path throughout the journey. |
| An isolated action with `--db RESEARCH_PATH --catalog-db CATALOG_PATH` | Writes research state only to `RESEARCH_PATH` while reading immutable market-data catalog records from `CATALOG_PATH`. |

The shared database is the correct default only when the user asked for work
that should appear in the app. Use an explicit database for experiments,
diagnostics, and disposable agent work. Selecting a database and selecting
network behavior are independent: neither `--db` nor `--catalog-db` enables or
disables the network.

Every action that persists, queues, runs, cancels, imports, refreshes, saves, or
reproduces state requires `--yes`. The refusal without `--yes` is a safety
boundary, not an error to bypass automatically. Preview or inspect first.
Some previews and `universe plan` persist a bounded, immutable review artifact
and are marked as mutations in `manifest`; they still require `--yes`.

Database-backed read actions open the selected database read-only. They do not
write migrations, seed rows, timestamps, or bytes. Do not point `--db` or
`--catalog-db` at an unrelated file, and do not switch paths halfway through a
workflow because research IDs are local to the writable database.

### Shared native SQLite and isolated catalog reuse

The app and CLI use native SQLite with WAL journaling, short transactions, and a
bounded busy timeout. A confirmed CLI mutation can safely share
`data/trading.db` with the running localhost server. Do not stop the server for
ordinary CLI research. If a write returns a busy or locked error, report the
failure and retry only after the competing transaction has completed; never
spin indefinitely.

Use this sequence for a result that should appear in the human UI:

1. keep the localhost app running;
2. run the reviewed CLI mutation with `--yes`;
3. wait for its committed terminal state;
4. refresh the returned app hash and compare visible evidence with the CLI.

An explicit `--db` path remains independent of the app's shared research state.
When isolated work needs the shared immutable data without copying the entire
catalog, use:

```text
npm --silent run lab -- dataset resolve --symbol SPY --timeframe 1d --source-kind tiingo --db ABSOLUTE_RESEARCH_DB --catalog-db ABSOLUTE_SHARED_DB
npm --silent run lab -- backtest run --strategy sma-crossover --version latest --snapshot-id SNAPSHOT_ID --starting-cash 10000 --set fastPeriod=10 --set slowPeriod=30 --yes --db ABSOLUTE_RESEARCH_DB --catalog-db ABSOLUTE_SHARED_DB
```

The catalog attachment is read-only. Runs, experiments, reproductions, and their
evidence are written only to `--db` and therefore do not appear in the normal
shared UI. Use the same `--db` and `--catalog-db` pair for every command in that
journey.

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

## Named-universe acquisition

Use the `universe` group to acquire and freeze a reproducible multi-asset panel.
The built-in `cross-asset-etf-core-v1` definition is daily, Tiingo EOD,
provider-adjusted evidence requested from 2010-01-01 through 2026-07-28:

| Research category | Members |
| --- | --- |
| US equity | SPY, QQQ, IWM, VTI |
| International equity | EFA, EEM |
| Government and inflation bonds | TLT, SHY, TIP |
| Core and credit bonds | AGG, LQD, HYG |
| Real assets | GLD, DBC, VNQ |

BIL is a separate, optional support series for cash-proxy sensitivity context.
It is not one of the 15 research members, does not affect category-balanced
selection, and the reference panel engine does not accrue BIL returns into
strategy cash. It must carry its own immutable daily, provider-adjusted Tiingo
snapshot evidence; do not treat it as an unobserved ideal cash rate. Report that
boundary whenever BIL is selected.

The safe workflow is:

```text
npm --silent run lab -- universe list
npm --silent run lab -- universe show --universe-id cross-asset-etf-core-v1
npm --silent run lab -- universe plan --universe-id cross-asset-etf-core-v1 --from 2010-01-01 --to 2026-07-28 --mode cache-first --include-support --yes
npm --silent run lab -- universe show --acquisition-id PLAN_ID
npm --silent run lab -- universe acquire --plan-id PLAN_ID --yes --allow-network
npm --silent run lab -- universe show --acquisition-id PLAN_ID --format markdown
npm --silent run lab -- universe verify --snapshot-id UNIVERSE_SNAPSHOT_ID
```

`universe plan` contacts no provider, but it persists the exact reviewed plan
and therefore requires `--yes`. Inspect its plan hash, member/support list,
date range, cache mode, projected provider calls, projected response bytes,
hard limits, and blocking reasons. Do not run `acquire` when `canAcquire` is
false. The built-in plan rejects more than 16 projected upstream calls or more
than 64 MiB of projected response data. `universe acquire` is serialized,
resumable, and idempotent for that plan, but because it may contact Tiingo it
always requires both `--yes` and `--allow-network`. Partial failures remain
explicit; resume the same plan rather than silently creating a different one.

After acquisition, `universe verify` must match every immutable member and
support snapshot. Retain and report the universe definition ID/hash, acquisition
plan ID/hash, universe snapshot ID/hash, member snapshot IDs/hashes, coverage,
adjustment status, and partial failures. A complete-looking ticker list is not
proof of complete coverage. Never replace a missing real-provider series with
synthetic demo data.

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

## Backtest, experiment, panel, and portfolio groups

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

### Preregistered panel walk-forward

`panel-walk-forward` fits one global parameter choice across the named universe
using exact common daily sessions. Before previewing it, write a falsifiable
hypothesis and a decision rule that says what evidence would justify continuing,
revising, or rejecting the idea. Both texts are hashed into the immutable spec;
do not edit them after seeing results.

The guided defaults are:

| Setting | Default |
| --- | ---: |
| Rolling training window | 756 common sessions |
| Validation window | 252 common sessions |
| Step | 252 common sessions |
| Locked test | 504 common sessions |
| Objective | Category-balanced median member excess return |
| Selection execution profile | Baseline |
| Cost-stress execution profile | Conservative |

Hard workload caps are 20 candidates, 12 folds, and 5,000 member evaluations.
Candidate selection first maximizes category-balanced median excess return, then
prefers broader member benchmark wins, lower category-balanced maximum drawdown,
and canonical parameter order. Those tie-breakers are deterministic.

Use the immutable universe snapshot returned by acquisition:

```text
npm --silent run lab -- experiment preview --strategy sma-crossover --version latest --type panel-walk-forward --universe-snapshot-id UNIVERSE_SNAPSHOT_ID --hypothesis "HYPOTHESIS_TEXT" --decision-rule "DECISION_RULE_TEXT" --grid fastPeriod=5,10,20 --grid slowPeriod=30,60
npm --silent run lab -- experiment run --strategy sma-crossover --version latest --type panel-walk-forward --universe-snapshot-id UNIVERSE_SNAPSHOT_ID --hypothesis "HYPOTHESIS_TEXT" --decision-rule "DECISION_RULE_TEXT" --grid fastPeriod=5,10,20 --grid slowPeriod=30,60 --yes
npm --silent run lab -- experiment status --experiment-id EXPERIMENT_ID
npm --silent run lab -- experiment report --experiment-id EXPERIMENT_ID --format markdown
npm --silent run lab -- experiment report --experiment-id EXPERIMENT_ID --format html
npm --silent run lab -- experiment reproduce --experiment-id EXPERIMENT_ID --wait --yes
```

Use `--cash-proxy BIL` only when the user wants BIL included as
`risk-context-only` support evidence. It does not change zero-yield cash
accounting. Omit the option for the legacy-compatible zero-yield cash behavior.

Lead the result report with:

- category-balanced median excess return and member benchmark-win breadth;
- locked-test evidence before in-sample or fold-selection detail;
- category and member excess returns, drawdown, and Sharpe;
- parameter-selection stability across folds;
- baseline versus conservative cost sensitivity;
- exclusions, coverage problems, warnings, and exact strategy/universe/spec
  hashes.

Always state that panel medians and breadth are cross-sectional summaries of
separate member backtests. They are not a portfolio return, a capital-allocation
rule, or an investment recommendation.

When an action accepts multiple runs, repeat the option:

```text
--run-id RUN_1 --run-id RUN_2 --run-id RUN_3
```

Do not supply a comma-separated string or a JSON array unless the manifest
explicitly declares that representation.

## Human inspection

Successful JSON responses may contain an app route or URL. When the user wants a
human point of view:

1. use the shared database when the result should appear in the normal app;
2. leave the native-SQLite localhost server running during the confirmed CLI
   action;
3. after the action commits, refresh the returned route;
4. confirm that the visible source label, snapshot evidence, parameters,
   warnings, metrics, and state agree with the CLI result.

An isolated `--db` result does not appear in the normal shared UI, even when it
reads shared data through `--catalog-db`. Do not imply otherwise.

Do not expose the server on a LAN or public interface merely to make inspection
easier. The ordinary single-user APIs do not provide account authentication.

## Required final report

Every completed agent research journey must state:

1. **Action:** the lab commands or workflow performed and whether any state was
   saved, queued, cancelled, refreshed, or reproduced.
2. **Execution mode:** shared, explicit, or temporary database; the exit code
   and final structured state; whether a read-only `--catalog-db` was attached;
   whether the result is visible in the app.
3. **Network:** whether network access was authorized and whether provider
   requests were actually made; for cache work, the requested cache mode and
   request count.
4. **Data truth:** synthetic demo, user CSV, or real provider; provider,
   adjustment status, dataset/revision ID, snapshot ID/hash, symbol, timeframe,
   range, and material quality warnings.
5. **Strategy/spec:** immutable strategy ID/version and source/AST hashes, or
   the portfolio/experiment spec identity; for a universe, definition,
   acquisition-plan, and snapshot IDs/hashes; for a panel, the preregistered
   hypothesis and decision rule; normalized non-secret parameters, starting
   cash, costs, engine/language version, and relevant limits.
6. **Outcome:** run or experiment IDs, terminal state, objective and principal
   metrics, plus failures, cancellations, exclusions, or scoped warnings. For
   panel work, report breadth, category-balanced and per-category excess,
   locked-test risk, parameter stability, and cost sensitivity without calling
   the cross-sectional summary a portfolio return.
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
