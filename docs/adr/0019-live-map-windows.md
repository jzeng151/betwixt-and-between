# 0019 — Share World Map data by map, not by window

One global history froze the first map when a second opened; separate copies would let two views disagree about Undo. Share history, Redo, painted time, regions and layers by map, and markers by Location. Moves belong to the map. Each window owns its camera, tools and gestures: a refresh preserves a drag unless the target moved or disappeared, in which case the window cancels it and explains why.

Opening a map reads anchors and events together, regions, layers and markers. Overlapping openings share reads, including the wait for a slow first load; later openings pick up outside edits without hiding the picture or tools. Reselecting the current map refreshes the three lists and only uncertain history. Playback borrows the destination session at look-ahead, not on each tick or again on transfer.

Wait for the relevant writes and repeat overtaken reads (ADR 0017). Failed history reads, including checkpoint refreshes after writes, offer **Try again** in all views. An uncertain list write triggers one recovery read after pending writes settle. Before clearing scenes, confirm an uncertain list on the original map or name the Location to check in the Timeline; atomic replacement belongs to #143.

The last view releases rows once writes settle, not Redo or painted time on a switch. Closing all map windows drops idle sessions; story changes and sign-out load a new page. There is no live sync across browser tabs.
