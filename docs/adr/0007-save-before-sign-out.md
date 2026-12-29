# Save before signing out

Sign-out revokes a browser-wide session. Component-local busy flags cannot protect writes after a window closes, and notifying other tabs after revocation is too late to save their drafts.

Notes and Settings track outstanding mutations in a shared store. Failed writes block sign-out until the user acknowledges them in Account; non-idempotent requests are not automatically replayed. Notes drafts and rejected preference patches retain their existing retry behavior. Acknowledging a paused map clears the notice, not its queue (ADR 0017). Every participating tab checks for unconfirmed map changes before releasing its lock: the writer can still retry or reload then, but not after revocation.

Each mounted workspace holds its own named Web Lock. Sign-out broadcasts a save request, blocks editing in each participating tab, and snapshots both held and pending participant locks. Tabs persist a successful-save acknowledgement before releasing their locks; a tab disappearing without acknowledgement cancels sign-out. A failed or unresponsive tab cancels sign-out; editing resumes only after outstanding saves settle; an exclusive coordinator lock prevents simultaneous sign-out attempts. Successful revocation broadcasts navigation to login and replaces history entries.

Validation includes two authenticated Firefox tabs with pending edits, a rejected remote save followed by retry, a Settings mutation surviving window closure, session revocation, and protected navigation after logout.

The watchdog covers both saving and session revocation, and cancels the auth fetch on timeout. Once revocation has been dispatched, failures close every workspace and show an unconfirmed-sign-out notice at login; they never resume cached workspaces because the session may already be revoked. Preference reconciliation must finish before the save barrier is released. Browsers without the required coordination APIs can still open the workspace; sign-out explains how to reopen it in a supported secure context.

The coordinator records its phase before sending the revocation request. If that tab closes or crashes, surviving tabs read the phase before resuming; dispatched or confirmed revocation closes their workspaces instead. The record contains only an attempt ID and phase.

Workspace registration runs behind the coordinator lock and reruns the existing authentication-only app layout load before rendering, covering documents loaded before revocation but mounted after its broadcast. Acknowledgements contain only workspace/attempt IDs and are removed after each attempt.

Cancellation waits for lock reacquisition before restoring editing. A terminal newer-schema preference state permits sign-out only when its pending queue is empty; it never writes a downgrade.

Startup callbacks retain their mount lifetime, and lock callbacks retain their workspace identity, so navigation away and back cannot register stale work or release a new mount’s lock.
