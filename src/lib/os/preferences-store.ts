import { writable, get } from 'svelte/store';
import {
	PREFERENCES_CODE_MAX_VERSION,
	PREFERENCES_DEFAULTS,
	type Preferences
} from '../types/preferences.js';
// Shared merge primitives — one source of truth with the server PATCH handler
// (src/lib/server/user-preferences.ts) so client-optimistic and server-
// authoritative merges cannot diverge.
import { deepMerge, isPlainObject, PROTO_POLLUTION_KEYS } from '../preferences-merge.js';

/**
 * User preferences store — the per-user persistent root.
 *
 * Local optimistic state + localStorage cache. Server persistence lives in the
 * sync controller (./preferences-sync.ts), which hydrates this store from the
 * `user_preferences` table on login and writes local changes back via debounced
 * PATCH. (Earlier scaffold notes referenced a `users.preferences jsonb` column;
 * the shipped design uses a separate profile-shaped `user_preferences` table.)
 *
 * Subscribers re-render on every change. Writes save through to storage on
 * every mutation EXCEPT when versionError is set (downgrade-protection mode):
 * in that case the store boots with defaults so the UI works, but writes are
 * suppressed so the user's actual stored data is preserved untouched until
 * they update the app.
 *
 * Schema versioning (eng-review Lock 3):
 *  - Stored payload carries a `schemaVersion` field
 *  - Load runs forward migrations sequentially up to PREFERENCES_CODE_MAX_VERSION
 *  - Refuse-to-load if storedVersion > codeMax (user opened an old build with
 *    newer-shape prefs in localStorage); throws PreferencesVersionError so the
 *    UI can show a clear "Update the app" message instead of silently
 *    downgrading and losing data.
 *  - When the version error fires, write-through is suppressed so the booted
 *    defaults DO NOT overwrite the user's preserved storage. Without this, the
 *    auto-subscribe save callback would clobber the very data the version
 *    check was trying to protect.
 */

const storyId = typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('story');
const STORAGE_KEY = storyId ? `btw:preferences:${storyId}` : 'btw:preferences';

// Records which signed-in user the cached blob in STORAGE_KEY belongs to, so the
// first-login reconcile (preferences-sync.ts) can tell "this browser's prefs are
// mine / unclaimed" from "these are a different user's, do not import them"
// (codex P1). Kept in a SEPARATE key, not inside the synced blob, so it never
// reaches the server or the merge/diff paths. Absent = legacy/anonymous cache.
const OWNER_KEY = `${STORAGE_KEY}:owner`;

// PROTO_POLLUTION_KEYS, isPlainObject, and deepMerge now live in
// ../preferences-merge.js (shared with the server PATCH handler) and are
// imported above. Re-exported via __testing__ for the existing test surface.

/**
 * Forward migrations from version N → N+1. Add an entry here when bumping
 * PREFERENCES_CODE_MAX_VERSION. Each migration receives the deserialized old
 * payload and MUST return a plain object (not null, not a primitive). Throws
 * are caught and logged; a failed migration causes load to fall back to
 * defaults rather than killing the app.
 */
export const MIGRATIONS: Record<number, (old: unknown) => unknown> = {
	2: (v1) => ({
		...(v1 as object),
		schemaVersion: 2,
		appearance: { theme: 'dark' as const, accentColor: '#c8942a' }
	}),
	3: (v2) => ({
		...(v2 as object),
		schemaVersion: 3,
		// Slice 7: editor.linkPreviewEnabled controls the [[Name]] chip
		// preview pane below textareas. Default true so existing users
		// see the feature on first load after upgrade.
		editor: { linkPreviewEnabled: true }
	}),
	4: (v3) => ({
		// Settings customization Phase 1: adds appearance.{entityTypeColors,
		// relationshipTypeColors,roleColors}. They are OPTIONAL overrides
		// (absent = use built-in --color-* default), so the migration is a
		// pure version bump — no field is seeded. deep-merge with
		// PREFERENCES_DEFAULTS (which omits the maps) preserves "absent".
		...(v3 as object),
		schemaVersion: 4
	}),
	5: (v4) => ({
		// Settings customization Phase 2: adds the `graph` (toggle defaults) and
		// `windows` (per-AppId geometry defaults) sections. Both have concrete
		// defaults in PREFERENCES_DEFAULTS, and migrateAndMerge deep-merges over
		// those defaults — so an old blob without them is filled at hydrate. The
		// migration is a pure version bump; no field is seeded here.
		...(v4 as object),
		schemaVersion: 5
	})
};

/** A subset of the Web Storage API — easy to stub in unit tests. */
export interface StorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem?(key: string): void;
}

/** Thrown when stored prefs are from a build newer than the running code. */
export class PreferencesVersionError extends Error {
	readonly storedVersion: number;
	readonly codeMaxVersion: number;
	constructor(storedVersion: number, codeMaxVersion: number) {
		super(
			`Stored preferences are version ${storedVersion}, but this build only reads up to version ${codeMaxVersion}. Update the app and reload to read your saved preferences.`
		);
		this.name = 'PreferencesVersionError';
		this.storedVersion = storedVersion;
		this.codeMaxVersion = codeMaxVersion;
	}
}

export class PreferencesMigrationError extends Error {
	constructor() {
		super('This version could not update your saved settings. Update the app and reload to try again.');
	}
}

/** Returns the ambient localStorage if present, else null (SSR / private browsing). */
function detectBrowserStorage(): StorageLike | null {
	if (typeof window === 'undefined') return null;
	try {
		return window.localStorage ?? null;
	} catch {
		return null;
	}
}

let _storage: StorageLike | null = detectBrowserStorage();

/**
 * Test-only hook. Naming convention: leading-underscore exports are internal
 * and must not be imported by app code. Sub-branch reviews enforce this.
 */
export function __setStorageForTesting(s: StorageLike | null): void {
	_storage = s;
}

/** The user id the cached prefs belong to, or null if unclaimed/unavailable. */
export function getStoredOwner(storage: StorageLike | null = _storage): string | null {
	if (!storage) return null;
	try {
		return storage.getItem(OWNER_KEY);
	} catch {
		return null;
	}
}

// Until sync verifies this tab's writer, only trust the owner at startup.
export const startingOwner = getStoredOwner();
export const preferenceWriter = writable<string | null>(null);

// Only the accepted server snapshot can take over another tab's copy.
let accepted: Preferences | null = null;
export function acceptPreferences(value: Preferences) {
	accepted = get(preferenceWriter) ? value : null;
	try { preferences.set(value); } finally { accepted = null; }
}

/** Parse JSON without throwing. Returns null on any failure. */
function safeParse(raw: string | null): unknown {
	if (raw == null) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/**
 * Run forward migrations on a parsed payload and deep-merge over
 * PREFERENCES_DEFAULTS. The shared core for BOTH the localStorage load path
 * AND the server-hydrate path (T4) — a server blob at an older schemaVersion
 * MUST be migrated the same way a stored one is, instead of being applied raw
 * (codex outside-voice).
 *
 * Returns defaults for a null/non-object payload. Throws
 * PreferencesVersionError when schemaVersion exceeds the running build's code
 * max (downgrade protection — an older client must not write a newer blob's
 * shape back over the server's data). A failed step must also stop writes.
 */
export function migrateAndMerge(parsed: unknown): Preferences {
	if (!isPlainObject(parsed)) return structuredClone(PREFERENCES_DEFAULTS);

	const storedVersion =
		typeof parsed.schemaVersion === 'number' ? (parsed.schemaVersion as number) : 0;

	if (storedVersion > PREFERENCES_CODE_MAX_VERSION) {
		throw new PreferencesVersionError(storedVersion, PREFERENCES_CODE_MAX_VERSION);
	}

	let current: unknown = parsed;
	let reachedVersion = storedVersion;
	for (let v = storedVersion; v < PREFERENCES_CODE_MAX_VERSION; v++) {
		const migrate = MIGRATIONS[v + 1];
		if (!migrate) {
			// No migration registered for this step — gap in the chain. Don't
			// claim we reached code-max when we didn't.
			break;
		}
		let next: unknown;
		try {
			next = migrate(current);
		} catch {
			throw new PreferencesMigrationError();
		}
		if (!isPlainObject(next)) throw new PreferencesMigrationError();
		current = next;
		reachedVersion = v + 1;
	}

	const merged = deepMerge(structuredClone(PREFERENCES_DEFAULTS), current);
	return { ...merged, schemaVersion: reachedVersion };
}

/**
 * Read the persisted preferences from `storage`, migrate, and deep-merge with
 * PREFERENCES_DEFAULTS. Returns defaults when storage is null/empty/malformed.
 * Propagates PreferencesVersionError from migrateAndMerge (downgrade protection).
 */
export function loadFromStorage(storage: StorageLike | null = _storage): Preferences {
	const { prefs, error } = initialLoad(storage);
	if (error instanceof PreferencesVersionError) throw error;
	return prefs;
}

const saveWarning = 'Could not save settings in this browser. Allow site storage or free up space, then try again.';
export const storageWarning = writable<string | null>(null);

/** Preserve the first damaged copy before replacing it, never just on opening Settings. */
export function saveToStorage(
	prefs: Preferences,
	storage: StorageLike | null = _storage
): void {
	if (!storage) {
		if (typeof window !== 'undefined') storageWarning.set(saveWarning);
		return;
	}
	try {
		if (getCacheError(storage)) return;
		const writer = get(preferenceWriter) ?? startingOwner;
		const owner = storage.getItem(OWNER_KEY);
		if (owner !== null && owner !== writer && prefs !== accepted) return;
		const raw = storage.getItem(STORAGE_KEY);
		const parsed = safeParse(raw);
		if (raw !== null && !isPlainObject(parsed)) {
			const backup = `${STORAGE_KEY}:unreadable`;
			if (storage.getItem(backup) === null) storage.setItem(backup, raw);
		}
		if (writer && owner !== writer) storage.setItem(OWNER_KEY, writer);
		try { storage.setItem(STORAGE_KEY, JSON.stringify(prefs)); }
		catch (error) {
			if (writer && owner !== writer) {
				if (owner === null) storage.removeItem?.(OWNER_KEY);
				else storage.setItem(OWNER_KEY, owner);
			}
			throw error;
		}
		storageWarning.set(null);
	} catch {
		storageWarning.set(saveWarning);
	}
}

// Keep the local read failure separate: a successful server read says nothing
// about whether this build understands the browser's copy.
function initialLoad(storage: StorageLike | null = _storage) {
	try {
		const raw = storage?.getItem(STORAGE_KEY) ?? null;
		return { prefs: migrateAndMerge(safeParse(raw)), error: null };
	} catch (e) {
		const error = e instanceof PreferencesVersionError || e instanceof PreferencesMigrationError
			? e : new Error('Could not read settings in this browser. Allow site storage and reload.');
		return { prefs: structuredClone(PREFERENCES_DEFAULTS), error };
	}
}

const _initial = initialLoad();
let cacheError = _initial.error;
// Another tab can upgrade the cache between this tab's startup and any save.
export function getCacheError(storage: StorageLike | null = _storage) {
	const { error } = initialLoad(storage);
	if (error && storage === _storage) {
		cacheError = error;
		versionError.set(error);
	}
	return storage === _storage ? cacheError : error;
}

/**
 * The reactive preferences store. Subscribers re-render on every update. See
 * `versionError` and the subscribe-to-self gate below for write-through rules.
 */
export const preferences = writable<Preferences>(_initial.prefs);

/** A failed local or server upgrade blocks write-through of fallback defaults. */
export const versionError = writable<Error | null>(cacheError);

/**
 * Subscribe-to-self pattern: every set/update writes through. Two guards:
 *  - Skip the very first synchronous fire (Svelte writables call subscribe
 *    callbacks immediately with the current value). Without this, opening any
 *    page would re-write defaults to storage, clobbering data from another
 *    tab or from an older app build.
 *  - Skip when versionError is set (downgrade protection). Writing defaults
 *    in that state would destroy the very data the version check exists to
 *    preserve.
 */
let _initialSaveSkipped = false;
preferences.subscribe((p) => {
	if (!_initialSaveSkipped) {
		_initialSaveSkipped = true;
		return;
	}
	if (get(versionError) !== null) return;
	saveToStorage(p);
});

/** Set a single top-level preference key, preserving the rest of the shape. */
export function setPreference<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
	preferences.update((p) => ({ ...p, [key]: value }));
}

/** Read a single top-level preference key without subscribing. */
export function getPreference<K extends keyof Preferences>(key: K): Preferences[K] {
	return get(preferences)[key];
}

/**
 * Test-only. Re-runs load and resets both stores plus the initial-save guard.
 * Use after swapping storage in a unit test that needs to observe the load
 * path against a fresh stub.
 */
export function __reloadFromStorageForTesting(): void {
	const { prefs, error } = initialLoad();
	cacheError = error;
	storageWarning.set(null);
	_initialSaveSkipped = false;
	preferences.set(prefs);
	versionError.set(error);
	// Re-arm the subscribe-to-self gate so the manual `set` above doesn't
	// trigger an unwanted save. The first subscribe-fire after this reset
	// will be the one we want to skip.
}

// Re-export internals for direct testing without going through the singleton.
// Naming is leading-underscore by convention; app code must not import these.
export const __testing__ = {
	STORAGE_KEY,
	deepMerge,
	safeParse,
	isPlainObject,
	PROTO_POLLUTION_KEYS
};