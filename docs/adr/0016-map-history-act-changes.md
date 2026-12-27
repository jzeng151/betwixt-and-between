# 0016 — Keep authored map history when acts change

Deleting an act must not delete its snapshots, paint or movement. This includes paint made with the playhead off (`t = 0`). Map history follows story time, not scene ownership. Moving scenes during deletion does not move their act’s map changes to the destination.

## Where the history goes

- **First act:** subtract one from the dates of that act and all earlier history. Changes before zero have already happened when playback starts. They belong to no act, so inserting, appending or reordering never moves them. Zero and a scrub just above zero are different dates, in ordinary numeric order.
- **Middle or final act:** keep its changes just inside the end of the preceding act, after that act’s own changes and before the next opening. A later append cannot take them away.
- **Only act:** the first-act rule applies, including its endpoint. With no acts left, the idle map shows the latest live history. A new first act opens with that same picture. Nothing is flattened into the baseline.
- **Reorder:** art moves with its act, so later acts in the new order inherit it. The exact story end belongs to the last act. Before appending, move any saved endpoint just inside the old last act, including dates saved by older builds.

## Ordering and playback

Plan snapshots and events together per map, including undone rows. Preserve exact ties: a snapshot wins at its own date, and same-time events still use creation time and ID. Walk distinct dates from latest to earliest. If two dates round together, put the earlier one at the next lower representable number. This also keeps an ending strictly below the next opening. Park moving snapshots at distinct unused dates before placing any of them to satisfy the unique map/time index.

The baseline stays at `-Infinity` in storage. The anchors API sends `-Number.MAX_VALUE` so JSON cannot turn it into `null`, which compares like zero. Only act changes create negative dates. An inherited snapshot can be edited in place or removed. Redo must name the exact undone event (`redoOf`) on its original map at its inherited date, with the same kind, payload and source. If a snapshot would hide the edit, the undo must also have happened after the snapshot was taken. Identical new paint is not a replay. Checkpoints summarize the old order, so discard them under the map lock and let painting rebuild them (ADR 0013).

## Open maps

Each page of map history carries its act order from the same database snapshot. A client sends that order back with dated writes. Act changes lock the story, then every map in ID order before writing, even for the first act. After locking the map, a dated write checks the current order and refuses a mismatch without changing anything. Older clients without the order keep their previous behavior.

Only a confirmed act change triggers a refresh. Keep the old picture and Redo until both events and anchors arrive for the same order. Retry reads the timeline and history again, never resubmits an edit. A stroke keeps the order from pointer-down. For grids over 256 cells, chunks saved before a cut move with the act and share one Undo; a refusal stops the rest and tells the writer what was saved.

Movement retains its positions at surviving keyframes. Shifting the first act into prehistory keeps the timing of movement across the opening. A middle or last cut compresses the removed span; movement over less time can speed up or look instantaneous.
