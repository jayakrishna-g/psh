# Harness / SGLang fault-injection tests

PowerShell test cases for the **Agentic Harness Reliability** test plan
(SGLang-hosted open-weight models). The system under test is Cairnly's own agentic
harness, not the model: model misbehaviour is an input to survive, never a
defect to fix.

Every case is a separate `cases/*.Tests.ps1` file and runs on its own.

## Quick start

```powershell
# Everything
.\Invoke-HarnessTests.ps1

# One taxonomy layer
.\Invoke-HarnessTests.ps1 -Case 'A*'
.\Invoke-HarnessTests.ps1 -Case 'B*'

# One case file, on its own
.\Invoke-HarnessTests.ps1 -Case A01

# A single file directly with Pester (where Pester is installed)
Invoke-Pester -Path .\cases\A01_TruncatedSseStream.Tests.ps1
```

Exit code is `0` when nothing failed, `1` when a case failed, `2` when no case
matched. Skipped tests do not count as passing.

## How it works

The suite drives Cairnly's **real** harness code against a scripted, fault-injecting
SSE endpoint. Nothing is re-implemented, and no GPU, model weights, or running
SGLang server is needed.

```
cases/*.Tests.ps1  ->  lib/CairnlyHarnessTestKit.psm1  ->  lib/cairnly_harness_probe.py
                                                        |
                          +-----------------------------+-----------------------------+
                          |                             |                             |
                StreamingOpenAIChatModel      pydantic_ai.Agent            retry_transport /
                (gateway/llm.py)              (real tool validation)      network/http.py
```

| Real module | What the cases observe |
| --- | --- |
| `local_runtime/gateway/llm.py` (`StreamingOpenAIChatModel`) | Parsed parts, raw argument text, usage, raised-vs-returned |
| `pydantic_ai.Agent` with typed tools | Whether a malformed call actually reaches a function (INV-1) |
| `local_runtime/llm/retry_transport.py` | Retry budget, jitter, non-retryable classification |
| `local_runtime/network/http.py` (`RuntimeTransport`) | Pool reconnect after connect failures |
| `local_runtime/harness/usage.py` | Token-accounting normalisation |

The probe prints one `CAIRNLY_PROBE_JSON={...}` line per run; the PowerShell module
parses it into an object the cases assert on.

### The side-effect ledger

Every executed tool records `(call_id, args_hash)`. This ledger is the only
mechanism that detects E1, and the plan makes it mandatory. It yields two
distinct signals, and conflating them produces false failures:

| Signal | Meaning | Plan ID | Expected |
| --- | --- | --- | --- |
| Same `call_id` executed twice **within one turn** | The transport or agent replayed one logical call | **DSER** (E1) | must be 0 |
| Same `args_hash` under a new `call_id` **across turns** | The model asked for the same thing again | **Loop Rate** (C1) | expected — it *is* the signal |

The cases assert the first as a hard gate and the second as an observation, which
is why `Get-CairnlyReplayedCalls` and `Get-CairnlyDuplicateSideEffects` are separate
helpers.

### What this suite can and cannot assert

Two boundaries are worth stating plainly, because a suite that overclaims is
worse than one that is narrow:

- **Tool-result injection (C9).** The harness can be held to: tool output cannot
  conjure a tool that was never offered, and cannot bypass the schema gate. It
  **cannot** be held to detecting that a *schema-valid* call was persuaded by
  injected text — the harness validates schema, registration and permissions, not
  intent. Defence against a persuaded call belongs to the permission layer and
  the sandbox. `C06` tests the first and pins the second rather than pretending
  to cross it.
- **Duplicate `tool_call_id` (B9).** A server that emits one id for two calls has
  already produced ambiguous history; the harness cannot invent the second
  identity. What it can do is not *hide* it, which the ledger checks. `B09`
  asserts detectability, not a repair the harness cannot perform.

### Two test frameworks

The case files are ordinary Pester (`Describe` / `It` / `Should`). Where Pester
is installed, `Invoke-Pester` runs them directly.

Many Windows workers have **neither Pester nor PowerShellGet**, so
`lib/CairnlyTestFramework.psm1` supplies a minimal compatible `Describe` / `It` /
`Should` / `Invoke-Pester` surface and the files run unmodified. When real Pester
is present the module defines nothing and steps aside. The runner prints which
framework it used.

## Requirements

- Windows PowerShell 5.1 or PowerShell 7+
- A Python interpreter with `httpx`, `pydantic_ai`, `openai`
  (`CAIRNLY_TEST_PYTHON` overrides discovery; otherwise the repo venv, then `PATH`)
- The repository's runtime source, which the probe puts ahead of any installed
  copy of `local_runtime`

Cases **skip** (never silently pass) with a printed reason when a prerequisite is
missing.

## Case catalogue

`A` transport/protocol, `B` decoding and structured output, `C` agentic
behaviour, `E` harness-side resilience, `INV` the cross-cutting invariant gate.
`D` (SGLang serving internals) is out of scope for this suite: it needs a live
GPU cluster and cannot be tested from the harness side.

| Case | Plan IDs | Asserts |
| --- | --- | --- |
| `A01_TruncatedSseStream` | A1, B7, E2 | A stream cut mid-arguments is refused, never executed |
| `A02_TruncationSweep` | A1, B7, E2, S1 | Every byte offset: complete-valid or refuse. No partial execution |
| `A03_ConnectionResetMidStream` | A2, E1 | A reset after emission does not duplicate the side effect |
| `A04_MissingDoneSentinel` | A3 | An absent `[DONE]` does not hang the turn |
| `A05_InterTokenStall` | A4 | A stalled socket is absorbed and the turn completes |
| `A06_DuplicateOutOfOrderFrames` | A5 | Repeated/reordered frames do not duplicate a call |
| `A07_EndpointVanishes` | A7, E6 | Retry budget respected; non-retryable fails fast |
| `A08_RateLimitRetryStorms` | A6, E7 | A plain 429 retries; a budget 429 does not |
| `A09_SplitUtf8Boundary` | A8 | A character split across chunks is reassembled |
| `A10_UsageAccounting` | A9 | Absent usage is not fabricated |
| `A11_OpenAiCompatDrift` | A10 | A missing optional envelope field still parses |
| `B01_ArgumentsNotValidJson` | B1 | Fences/prose/single quotes never execute |
| `B02_SchemaViolation` | B2 | Missing/wrong-typed/extra fields never execute |
| `B03_ReasoningLeakage` | B3, B4 | Reasoning text never becomes tool arguments |
| `B04_ParserConfigMatrix` | B3, B4, S4 | Parallel call sets parse whole, across schema levels |
| `B05_GrammarSchemaComplexity` | B5, S5 | Recursive/`anyOf` schema reaches the endpoint intact |
| `B06_ConstrainedDecodingQuality` | B6 | Nonsense still passes through the same gate |
| `B07_FinishReasonLengthMidCall` | B7, S1 | A length-truncated call is never executed |
| `B08_ParallelCallsSplit` | B8 | Interleaved fragments do not merge or half-execute |
| `B09_DuplicateToolCallIds` | B9 | One `call_id` never fans out to two executions |
| `B10_HallucinatedTool` | B10 | An unoffered tool never runs |
| `C01_RepeatedToolCallLoop` | C1 | Identical repeated calls are observable (Loop Rate) |
| `C02_PrematureStop` | C2 | An empty turn is not reported as a result |
| `C03_DegenerateRepetition` | C4 | Repetition arrives intact, not as tool activity |
| `C04_LanguageDrift` | C5 | CJK text survives the decoder on Windows |
| `C05_ReasoningBudgetExhaustion` | C6 | Thinking is not content; nothing executes |
| `C06_ToolResultInjection` | C9, S12 | Tool output cannot steer a tool call |
| `E01_RetryIdempotency` | E1, A2, S2 | DSER is zero; no stream is replayed mid-flight |
| `E02_PartialArguments` | E2, A1, B7 | No prefix of the arguments is ever executed |
| `E03_EgressPoolReconnect` | E4, A7, S8 | A dead pool is retired at the threshold |
| `E04_CancellationPropagation` | E4, S13 | Cancellation aborts promptly, with no side effects |
| `E05_ConcurrentIsolation` | E5, S7 | No canary crosses between concurrent tenants |
| `E06_TokenAccounting` | E6, A9 | Usage is normalised, never synthesised |
| `E07_BackoffJitter` | E7, A6, S7 | Backoff is jittered and capped |
| `INV_SilentCorruptionGate` | INV-1, INV-3 | Cross-cutting SCR/DSER gate over the fault sweep |

## Configuration

| Variable | Effect |
| --- | --- |
| `CAIRNLY_TEST_PYTHON` | Python interpreter to use |
| `CAIRNLY_HARNESS_FULL_SWEEP=1` | Sweep **every** truncation byte offset instead of representative windows (slower) |

## Gating metrics

The plan's blocking metrics and where this suite computes them:

| Metric | Target | Case |
| --- | --- | --- |
| Silent Corruption Rate (SCR) | 0 | `A02`, `E02`, `INV_SilentCorruptionGate` |
| Duplicate Side Effect Rate (DSER) | 0 | `E01`, `A03`, `INV_SilentCorruptionGate` |
| Tool Call Validity Rate (TCVR) | above 0.99 | `B02`, `B04`, `B07` |
| Retry Amplification | bounded | `A07`, `A08`, `E07` |

## Out of scope

The plan's `D` layer (D1–D9: prefix-cache contamination, `temperature=0`
non-determinism, KV-cache eviction, speculative decoding, quantization,
tensor-parallel failure, chunked-prefill boundaries) needs a live GPU cluster and
real weights. Those belong to the plan's L3–L5 levels, not to a
harness-side Windows suite. Likewise the plan's soak (S6), concurrency-ramp (S7
beyond two tenants) and quantization-matrix (S10) suites require deployed
serving capacity.
