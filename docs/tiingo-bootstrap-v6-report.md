# Sanitized Tiingo bootstrap v6 report

Acquisition date: 2026-07-19
Requested range: 2010-01-01 through the last completed US session, 2026-07-17
Actual available range for every symbol: 2010-01-04 through 2026-07-17
Adjustment view persisted in the research catalog: provider-adjusted
Raw fields retained in the durable provider cache: yes

## Live acquisition

| Symbol | Calls | Response bytes | Bars | Dataset | Snapshot |
| --- | ---: | ---: | ---: | --- | --- |
| SPY | 1 | 1,098,196 | 4,159 | `ds_d060966cac0bc44fa52d4492` | `mds_6efb4c24add33d49ea8870c5` |
| QQQ | 1 | 1,080,734 | 4,159 | `ds_91b8555f4ef7249dd36865ef` | `mds_f28d2252679538ac2e0b52a6` |
| IWM | 1 | 1,082,085 | 4,159 | `ds_41660e0d017a5a3a782b314a` | `mds_4da106bedce08f967abcf7e8` |
| AAPL | 1 | 1,079,595 | 4,159 | `ds_8111bd135047ca62e075abaa` | `mds_0210b6c503511d74a6d56344` |
| MSFT | 1 | 1,072,318 | 4,159 | `ds_69bbbdacfa641953d42ded1f` | `mds_c1416446f223a004ca511e69` |
| NVDA | 1 | 1,061,213 | 4,159 | `ds_de4386c03ea9f81cc48ac479` | `mds_eccfa6855bb293aa01448ff0` |
| AMZN | 1 | 965,281 | 4,159 | `ds_441187464ab1152d51f4ed8a` | `mds_a1babab73a30511c088c8924` |
| GOOGL | 1 | 1,080,722 | 4,159 | `ds_89c5db9092470949769170ce` | `mds_04e5591a2c3bf98cd4e1f506` |
| **Total** | **8** | **8,520,144** | **33,272 cached rows** |  |  |

The dry run estimated eight calls. The live ledger records eight successful
calls, eight unique symbols, no HTTP 429, no retry, and no rate-limit hold. A
second estimate over all eight complete ranges reported zero required calls.
Cache verification passed with content hash
`d1ba5e6cecedf07150dce527f70107d86c8cacc457a2b861703ecb2596d05cba`.

## Snapshot-only research demonstration

- SPY ordinary SMA backtest: `bt_20260719181653552_eef13a10`
- Exact SPY reproduction: `bt_20260719181654725_d62a45f8`
- Repeated SPY run: `bt_20260719181655802_85d216e1`
- AAPL six-fold, four-candidate, 38-evaluation walk-forward experiment:
  `exp_20260719181657013_0aca0b57`
- Exact experiment reproduction: `exp_20260719181724475_8b79be81`
- Additional local experiment: `exp_20260719181755161_de76eb03`

The Tiingo upstream ledger was 8 before this research sequence and 8 after it.
All runs used immutable local snapshots; provider calls added: **0**.

The SPY historical return produced by this particular strategy and model was
positive. That is historical simulation evidence only and is not evidence of
future profit.

## Safety confirmation

- Automatic scheduling remained off before, during, and after bootstrap.
- No key appears in this report, API responses, snapshots, reports, or tracked
  files.
- No purchase, tier upgrade, trial, payment action, commit, push, deployment,
  or pull request occurred.
