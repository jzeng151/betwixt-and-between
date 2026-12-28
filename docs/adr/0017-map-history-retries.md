# 0017 — Retry a map change by identity

A lost reply and a lost request look the same. Even a fresh read can overtake a late request. Neither case is a reason to append the same paint twice or undo a different command.

The browser assigns a row ID to each event (including each chunk, movement and Redo) and snapshot before posting. Under the map lock, a matching row on this map is a receipt, not another write. Match stored event fields, including the stroke’s command ID. A snapshot taken from the map names its date; do not project it again on retry. Compare supplied snapshot state after normalizing it. Never replace a checkpoint by reusing its ID. A conflicting ID reveals no row. Check the receipt before applying the current location, grid and act rules to a new write. Unlinking a location cannot undo an earlier movement. An act edit can move a stored date in place: compare dates only within the same act order. If the request names an older order, return the matching row at its stored date and refresh the timeline and history. A new write must still pass ADR 0016.

Undo reserves a command at the press, including a queued gesture and excluding earlier Undo presses. Confirmed events follow creation time and ID, not story time. When another map owns the display, read this map’s history inside its queue instead. Redo captures its row and date before waiting. Neither write depends on the window staying open.

The server returns the whole command, even on retry, without changing an existing undo time or invalidating newer checkpoints twice. Only old tabs that omit the target pop the latest live command. An unseen event in another tab is not a substitute for a missing target.

An error page can replace a committed reply. Treat 5xx, timeouts and malformed replies as missing, not refusals. Treat a 4xx with the app’s error message as a refusal, except for timeouts. Sign-in (401) and throttling (429) always stop the automatic retry.

Queue writes by map. Retry a missing response once, then ask the writer. Try again resends the same bytes. Reading history waits for active writes but not a paused save. Discard reads overtaken by a retry. A refused or already undone stroke cannot pass a waiting Undo to the stroke before it. While paused, the failed write remains visible to the workspace leave guard (ADR 0007).

Windows still share the active history stores, Undo availability and the snapshot busy check. An active save on one map can delay a snapshot on another. Each window projects only its own rows; a window without the stores can show its last picture until it reloads. Returning while paused reads saved history, which may not include the pending edit. Retry state belongs to the document, not an individual map window. Reloading starts from server history; it does not cancel requests already in transit.
