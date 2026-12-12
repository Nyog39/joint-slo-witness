# Joint SLO Witness

**994 of 1,000 requests succeeded. 994 finished within 200 ms. Can a release agent certify that at
least 990 did both?**

It has to say **UNKNOWN**. These two possible histories give the dashboard exactly the same counts.

| Compatible history | Fast successes | Slow successes | Fast errors | Slow errors | Meets 99%? |
| --- | ---: | ---: | ---: | ---: | --- |
| Errors and slow requests are disjoint | 988 | 6 | 6 | 0 | No |
| All six errors are the slow requests | 994 | 0 | 0 | 6 | Yes |

This [Knolo](https://github.com/HiveForensics-AI/knolo-core) knowledge pack gives a release agent
three short rules, seven synthetic metric exports and a local checker. The checker constructs both
extreme histories. A reviewer can put either one through the original histogram buckets and recover
every observation. No raw traffic logs are needed.

## Try the decision first

Node.js 20 or later. These commands use only the standard library.

```sh
node gate.mjs pack.json
node gate.mjs pack.json --json
node --test test.mjs
```

| Fixture | Good requests possible | Required | Result | What changes |
| --- | ---: | ---: | --- | --- |
| [pooled](receipts.json#L299) | 988–994 | 990 | UNKNOWN | Pairing is missing |
| [disjoint](receipts.json#L398) | 988 | 990 | FAIL | One region has all six errors, the other all six slow requests |
| [overlap](receipts.json#L497) | 994 | 990 | PASS | One cohort has all six errors and all six slow requests |
| [gap](receipts.json#L596) | 985–999 | 990 | UNKNOWN | Buckets stop at 100 ms and 250 ms on either side of 200 ms |
| [exact](receipts.json#L695) | 991–996 | 991 | PASS | The integer threshold for 1,001 requests rounds up |
| [precision](receipts.json#L794) | 891712726219358306 | 891712726219358307 | FAIL | A one-request shortfall disappears in floating point |
| [mismatch](receipts.json#L893) | — | — | INVALID | Equally sized exports describe different populations |

The first three fixtures have identical pooled totals. Retaining cohort labels can decide a release
that a pooled dashboard cannot.

## Verify the pack

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run demo
npm run verify
```

The install downloads the locked dependencies. Replay then runs locally over stdio without a model,
remote service or account. It rebuilds [the embedded V5 image](pack.json#L868) byte for byte, mounts
it, issues ten exact-phrase searches and reads each result in full. It computes decisions from the
retrieved payloads, validates both witness tables and rejects a genuine receipt for the wrong
question.

| Pin | Value |
| --- | --- |
| SHA-256 | `e3a8705da633b3c33f9e717d5f1373668fdcbf3fd1277b1465405320138827e2` |
| State root | `sha256-aadcbe1342ef7b16d415cd7952219d2d26e4fa674011c2f8521732c60523e782` |

The [pack](pack.json) stores the pin, readable notes, inputs, CLI outputs and
witness reports as JSON. Only the binary V5 data uses Base64. Each object in
[receipts.json](receipts.json) is an exported bundle. Replay serializes it with
two-space indentation and a final LF to recover its original citation digest.

To check one receipt without starting a server, run the following command.
It materializes the pinned image and the selected bundle in a temporary directory,
calls both `knolo receipt verify` and `knolo receipt cite`, then prints their JSON.

```sh
node replay.mjs --receipt pooled
```

[All ten verify and cite outputs](pack.json#L335) are saved as parsed CLI JSON. [The
reports](pack.json#L557) bind each case to its bundle digest and contain the two compressed tables for
each valid input. A receipt verifies a retrieval against this image. It cannot establish real-world
telemetry coverage, prove the arithmetic or approve a deployment.

[Replay](replay.mjs) uses the files-only builder and exporter in `@knolo/box@0.1.2`, the stdio server
in `@knolo/mcp@0.2.4` and the receipt commands in `@knolo/cli@6.2.11`. It stages only the three named
notes and seven generated case notes. Skills, memory and transcripts have empty roots. Every fresh
query goes through export, verify and cite. Fresh receipts can differ in identifiers and timing. The
checked-in receipts must reproduce their saved CLI outputs exactly. To replace that evidence
intentionally in a separate working copy, run `npm run capture`.

## Use your own counters

Give `node gate.mjs input.json --json --require-pass` one object or an array like [the cases in
pack.json](pack.json#L80). With this flag the process exits nonzero unless every result passes.
Without it the command reports all four outcomes for inspection.

```json
{
  "cutoffMs": 200,
  "goal": { "numerator": "99", "denominator": "100" },
  "populations": ["blue"],
  "status": [{ "population": "blue", "total": "1000", "ok": "994" }],
  "latency": [{ "population": "blue", "total": "1000", "le": [[200, "994"]] }]
}
```

- [Population contract](pack.json#L8) — Supply a full manifest of disjoint groups. Each key must
  identify the same request set in both exports. Check interval alignment, sampling, retries and
  counter resets before use. Counts are canonical unsigned decimal strings of up to 40 digits. Target
  fractions must lie in (0, 1].
- [Sharp overlap bounds](pack.json#L31) — Each `le` pair gives an inclusive upper edge in whole
  milliseconds and a cumulative count. Edges and the cutoff range from zero through 9007199254740990.
  Remaining requests form the open tail. The checker places mass at opposite ends of every interval
  and fills successes in opposite orders.
- [Deployment decision](pack.json#L56) — Only PASS clears this objective. For UNKNOWN request a single
  joint counter of successful, on-time requests. For INVALID repair the input. For FAIL inspect the
  measured window.

The [independent checker](check.mjs) re-bins every proposed history and derives sharp limits from the
margins. [Tests](test.mjs) enumerate all 18,563 nonempty multisets of up to six requests with binary
status and integer latencies from zero through five. Four bucket layouts and five cutoffs yield 10,830
distinct observations. The observed minima and maxima must match the solver exactly. These tests cover
the finite grid. The general argument is in the bounds note.

## Origin and license

The examples are synthetic. OpenAI Codex generated and tested this pack, its code, notes and fixtures
for the entrant. The pack and repository are released under [Apache-2.0](LICENSE). No customer data,
production traces or model credentials are included.
