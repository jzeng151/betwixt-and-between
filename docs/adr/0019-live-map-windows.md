# 0019 — Share World Map data by map, not by window

A writer can open Atlas and Coast side by side. A single loaded history let Coast take over while Atlas kept displaying a frozen picture. A separate copy per window would let two views of Atlas disagree about the next Undo.

Keep one live session per map ID in this page. Switch the whole session, not just the picker. Events and their matching anchors, Redo, regions, layer preferences and idle projection time belong to the session. Markers belong to the anchor Location because variants share placements; moves are events on the individual map. The story’s map list, entities and playhead stay shared. A window keeps its own camera, tools and navigation.

Join the destination before releasing the source. Concurrent views share one history read for the current act order. Only a current pair of replies can publish. Wait for active writes, and repeat a read overtaken by a write or retry (ADR 0017). Losing the last view invalidates outstanding reads, not queued commands. Keep a map with a pending command, including a paused one, until it drains. Otherwise release its data immediately. Minimising remembers the selection, not a copy of the map. Closing another map no longer triggers a reload. A confirmed deletion retires the map in every view.

Playback holds a reference to the destination session, not a copy of its rows. Keep the current picture until the destination is ready. Transfer the reference on a switch and release unused look-aheads on pause, pin, act order change or close.

The existing story switch and sign-out barriers still protect pending commands. This does not synchronise separate browser tabs or change which edits Undo covers.
