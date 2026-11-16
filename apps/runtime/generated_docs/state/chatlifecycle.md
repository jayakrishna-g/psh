# ChatLifecycle State Machine

This document is generated from the declarative lifecycle transition specs.

## States

| State | Meaning |
|---|---|
| `unbuilt` | Agent shell exists; heavy resources are absent. |
| `preparing` | Build or rebuild is running. |
| `idle` | Built and ready for a turn. |
| `streaming` | A turn is actively producing assistant events. |
| `waiting_for_approval` | The turn is paused for approval. |
| `stopped` | User stop is acknowledged; partial output still needs commit. |
| `persisting` | Turn output and metadata are being committed. |
| `error` | Recoverable failed lifecycle state. |
| `suspended` | Heavy resources have been released. |
| `stale` | Suspended agent is eligible for eviction. |
| `closed` | Terminal lifecycle state. |

## Diagram

Canonical diagram source: `chatlifecycle.dot`.

```dot
digraph ChatLifecycleMachine {
label=ChatLifecycleMachine;
rankdir=LR;
fontname=Helvetica;
fontsize=10;
penwidth=2.0;
splines=true;
ordering=out;
compound=true;
nodesep=0.3;
ranksep=0.3;
forcelabels=true;
node [fontname=Helvetica, fontsize=10, penwidth=2.0];
edge [fontname=Helvetica, fontsize=9, labeldistance=1.5];
subgraph __initial_1_sg {
label="";
peripheries=0;
margin=0;
__initial_1 [label="", shape=circle, style=filled, fillcolor=black, color=black, fixedsize=true, width=0.15, height=0.15, penwidth=0];
}
__initial_1 -> unbuilt [label="", minlen=1, weight=100];
subgraph cluster___atomic_1 {
label="";
peripheries=0;
margin=0;
cluster=true;
unbuilt [label="Agent shell exists; heavy resources are absent.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
preparing [label="Build or rebuild is running.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
idle [label="Built and ready for a turn.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
streaming [label="A turn is actively producing assistant events.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
waiting_for_approval [label="The turn is paused for approval.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
stopped [label="User stop is acknowledged; partial output still needs commit.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
persisting [label="Turn output and metadata are being committed.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
error [label="Recoverable failed lifecycle state.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
suspended [label="Heavy resources have been released.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
stale [label="Suspended agent is eligible for eviction.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=1];
closed [label="Terminal lifecycle state.", shape=rectangle, style="rounded, filled", fontname=Helvetica, fontsize=10, fillcolor=white, penwidth=2, peripheries=2];
}
unbuilt -> preparing [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Prepare requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
unbuilt -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
preparing -> idle [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Prepare succeeded</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
preparing -> unbuilt [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Prepare failed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
preparing -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
idle -> preparing [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Prepare requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
idle -> streaming [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Turn started</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
idle -> suspended [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Suspend requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
idle -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
streaming -> waiting_for_approval [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Approval requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
streaming -> persisting [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Turn completed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
streaming -> persisting [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Turn failed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
streaming -> stopped [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Stop requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
streaming -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
waiting_for_approval -> streaming [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Approval resolved</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
waiting_for_approval -> persisting [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Turn completed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
waiting_for_approval -> persisting [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Turn failed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
waiting_for_approval -> stopped [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Stop requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
waiting_for_approval -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
stopped -> persisting [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Stop ready to persist</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
stopped -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
persisting -> idle [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Persist succeeded</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
persisting -> error [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Persist failed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
persisting -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
error -> idle [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Error recovered</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
error -> suspended [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Suspend requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
error -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
suspended -> preparing [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Prepare requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
suspended -> stale [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Stale timeout elapsed</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
suspended -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
stale -> closed [label=<<table border="0" cellborder="0" cellspacing="0" cellpadding="0"><tr><td cellpadding="4"><font point-size="9">Close requested</font></td></tr><tr><td cellpadding="1"></td></tr></table>>, minlen=1];
}
```

When Graphviz is available locally, regenerate docs to also emit an SVG from this DOT source.

## Transitions

| Event | From | To | Description |
|---|---|---|---|
| `prepare_requested` | `unbuilt`, `idle`, `suspended` | `preparing` | A build or rebuild has been requested. |
| `prepare_succeeded` | `preparing` | `idle` | Build completed successfully and the agent is ready. |
| `prepare_failed` | `preparing` | `unbuilt` | Build failed; release resources and return to an unbuilt shell. |
| `turn_started` | `idle` | `streaming` | A user turn has started streaming. |
| `approval_requested` | `streaming` | `waiting_for_approval` | Streaming paused while awaiting tool approval. |
| `approval_resolved` | `waiting_for_approval` | `streaming` | Tool approval was resolved and streaming can resume. |
| `turn_completed` | `streaming`, `waiting_for_approval` | `persisting` | The turn ended normally and is ready to persist. |
| `turn_failed` | `streaming`, `waiting_for_approval` | `persisting` | The turn failed but partial output still needs persistence. |
| `stop_requested` | `streaming`, `waiting_for_approval` | `stopped` | The user stopped the active stream. |
| `stop_ready_to_persist` | `stopped` | `persisting` | Stopped partial output is ready to persist. |
| `persist_succeeded` | `persisting` | `idle` | Turn persistence completed successfully. |
| `persist_failed` | `persisting` | `error` | Turn persistence failed; the agent is recoverable. |
| `error_recovered` | `error` | `idle` | The recoverable error state was cleared. |
| `suspend_requested` | `idle`, `error` | `suspended` | Release heavy resources while preserving the shell. |
| `stale_timeout_elapsed` | `suspended` | `stale` | Suspended agent exceeded the stale TTL and can be evicted. |
| `close_requested` | `unbuilt`, `preparing`, `idle`, `streaming`, `waiting_for_approval`, `stopped`, `persisting`, `error`, `suspended`, `stale` | `closed` | Archive or shutdown closes the agent lifecycle terminally. |
