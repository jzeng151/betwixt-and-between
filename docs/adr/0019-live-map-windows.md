# 0019 — Share World Map data by map, not by window

A writer can open Atlas and Coast side by side. A single loaded history let Coast take over while Atlas kept displaying a frozen picture. A separate copy per window would let two views of Atlas disagree about the next Undo.

Keep one live session per map ID in this page. Switch the whole session, not just the picker. Events and their matching anchors, Redo, regions, layer preferences and idle projection time belong to the session. Markers belong to the anchor Location because variants share placements; moves are events on the individual map. The story’s map list, entities and playhead stay shared. A window keeps its own camera, tools and navigation.

Join the destination before releasing the source. Concurrent views share one history read for the current act order. Only a current pair of replies can publish. Wait for active writes, and repeat a read overtaken by a write or retry (ADR 0017). A write finishing with no view does not refresh anchors. The next view reads the pair.

A switch releases rows, not the map’s Redo entries or last painted time. The last view invalidates reads; writes, including paused saves, keep the rows they still need until they settle. A Location keeps its placement store so a late deletion and a returning window use the same write tracking. Close the last World Map window to discard idle sessions. Minimising remembers only the selection. Confirmed deletion retires the map in every view. Story switch and sign-out load a new page.

Opening or reselecting a map refreshes regions, layer preferences and the Location’s markers for every view. A lost write reply or a change in another tab can make even a previously successful read stale. Overlapping joins share each read. Keep the last good picture and tools available through a refresh, including a failed one. The next join tries again.

A failed history pair does not count as a read for its act order. A new join retries the pair; another playback tick is not a join. If history fails or a list has no good rows to fall back on, every window showing that map offers **Try again**. It reads the failed lists and the history pair, not healthy lists. The warning clears across all views when the reads succeed.

Each part waits only for its own writes. A write that overtakes a read invalidates its reply. The last writer refreshes once if a view is waiting, or releases the rows if the last view left. A return during the write keeps the current picture. A region stays in the list until deletion is confirmed: another region may rely on it to protect their Location’s intervals. Playback joins once at look-ahead, not on each tick or on transfer.

Playback holds a reference to the destination session, not a copy of its rows. Keep the current picture until the destination is ready. Transfer the reference on a switch and release unused look-aheads on pause, pin, act order change or close.

The existing story switch and sign-out barriers still protect pending commands. This does not synchronise separate browser tabs or change which edits Undo covers.
