<!--
  CharacterWikiEditor — thin EntityDetail-side wrapper around
  CharacterEditorBody. Phase 1 wiki-rework slice 5.5 reaches feature
  parity with CharacterEditor by mounting the same body component
  CharacterEditor uses for its detail mode.

  EntityDetail provides the chrome (header eyebrow, name InlineEdit,
  Edit/Done toggle, popout/close, footer Delete). This shell only
  forwards the host session and entry to the shared body.
-->

<script lang="ts">
	import type { characterSession } from './character-session.js';
	import CharacterEditorBody from './CharacterEditorBody.svelte';

	interface Props {
		entityId: string;
		readOnly?: boolean;
		session: ReturnType<typeof characterSession>;
	}
	const { entityId, readOnly = false, session }: Props = $props();
</script>

<CharacterEditorBody {entityId} {readOnly} {session} />
