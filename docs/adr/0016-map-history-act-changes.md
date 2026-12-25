# 0016 — Keep authored map history when an act disappears

Map changes persist into later acts. Deleting the act where a writer painted must not delete the painting. This includes paint made with the playhead off (`t = 0`). Map history follows story time, not scene ownership: moving scenes as part of the delete does not move their act’s map changes to the destination.

## Rule

- Keep every authored snapshot and event, including undone rows, in order on its map. Never move the baseline (`-Infinity`). Drop automatic checkpoints under the map lock when acts change: they summarize the old order (ADR 0013).
- Reordering moves art with its act, so later acts in the new order inherit it.
- When an act disappears, keep its history just **inside the end of the preceding act**. This includes deletion of the final act. The exact story endpoint belongs to the final act; on recompute, move it just inside too. Even an append that does not trigger recompute cannot take those changes away.
- When the **first act** disappears, keep its history just **inside the start of its successor**, before that act’s opening changes. Playback shows the whole group at the exact opening. The integer itself stays free for new paint, including idle edits at zero, which play after the group.
- With **no acts left**, keep the dates. Opening the idle map still shows its latest live history; making a new first act makes those dates playable again. No snapshot is flattened into the baseline.

## Ordering and limits

Plan snapshots and events together per map. Give each distinct date its own slot and preserve ties. A snapshot wins over paint at its stored date; same-time events use creation time and ID. Only dates change, not commands, IDs, undo state or content. Park moving snapshots before placing them to satisfy the unique map/time index.

Reserve the first `2^-20` of each act for the opening. Any positive offset smaller than that plays at the opening, including an existing date in that sliver. Spread the ordered group afresh across the entire sliver on each move, rather than repeatedly halving gaps. At the other end, work back from the exclusive boundary by consecutive representable dates. Repeated cuts therefore need space proportional to the number of distinct dates, not the number of edits. If an opening cannot fit, reject the transaction rather than merge dates. Negative times are not an option: redo posts the stored event date and rejects negative values.

A checkpoint built using raw time bounds can miss an edit at the integer after an inherited snapshot. When packed and exact openings coexist, projection uses the authored log instead. Ordinary checkpoints remain usable otherwise.

Movement keeps the positions at surviving keyframes. At an opening, the last keyframe in playback order wins. Crossing a removed act can speed up movement as the same distance spans less time; movement packed into a cut can appear instantaneous.
