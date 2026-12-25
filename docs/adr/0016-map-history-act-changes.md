# 0016 — Keep authored map history when an act disappears

Map changes persist into later acts. Deleting the act where a writer painted must not delete the painting. This includes paint made with the playhead off (`t = 0`). Map history follows story time, not scene ownership: moving scenes as part of the delete does not move their act’s map changes to the destination.

## Rule

- Keep every authored snapshot and event, including undone rows, in its original order on that map. Never move the baseline (`-Infinity`). Drop automatic checkpoints under the map lock when the act order changes: they summarize the old order and can be rebuilt from history (ADR 0013).
- Surviving acts keep their fractional times. The exact story end belongs to the final act. If that act moves earlier, place its ending just before the next opening.
- Close a deleted act’s gap by packing its changes at the end of the preceding act, before the next opening. If the deleted act was last, include the new story endpoint. If it was first, pack forward from zero, before the new first act’s own changes. Repeat the same rule for successive deletes.
- With **no acts left**, keep the dates. Opening the idle map shows its latest live history as before; making a new first act makes those dates playable again. No snapshot is flattened into the baseline.

## Ordering and limits

Plan snapshots and events together per map. Give distinct times distinct adjacent floating-point positions when needed, preserving exact ties. A snapshot still wins over paint at its time; same-time events still use creation time and ID. Only dates change, not commands, IDs, undo state or content. Park moving snapshots before placing them to satisfy the unique map/time index.

The timeline has no separate slot for a cut. When several dates must fit at zero, only the earliest can be exactly zero: the others occupy successive positive doubles. Negative event dates would break redo, which posts the date back to the server. At a middle cut the packed dates occupy the last instants before the boundary. Movement keyframes keep their order and values, but interpolation across a cut spans a different duration. Exact zero-frame equivalence and identical in-between movement would require a separate ordering/time model in projection and replay, not just new dates.
