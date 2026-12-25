import mara from '$lib/assets/springtide/mara.webp';
import ivo from '$lib/assets/springtide/ivo.webp';
import nell from '$lib/assets/springtide/nell.webp';
import letter from '$lib/assets/springtide/letter.webp';
import span from '$lib/assets/springtide/span.webp';
import alarm from '$lib/assets/springtide/alarm.webp';
import keys from '$lib/assets/springtide/keys.webp';
import windmill from '$lib/assets/springtide/windmill.webp';
import keep from '$lib/assets/springtide/keep.webp';
import mill from '$lib/assets/springtide/mill.webp';
import bridge from '$lib/assets/springtide/bridge.webp';
import bell from '$lib/assets/springtide/bell.webp';
import gate from '$lib/assets/springtide/gate.webp';
import millSmall from '$lib/assets/springtide/mill-small.webp';
import bridgeSmall from '$lib/assets/springtide/bridge-small.webp';
import bellSmall from '$lib/assets/springtide/bell-small.webp';
import gateSmall from '$lib/assets/springtide/gate-small.webp';

// A self-contained example, never a reference to a signed-in writer's story.
export const people = [
	{
		name: 'Mara', role: 'Courier', portrait: mara, object: letter, alias: 'The Red Finch',
		motive: 'Save the mills before the king can take them.',
		bio: 'Mara grew up grinding flour on the west bank. Today she carries a forged royal decree, and the only person who can prove it is inside the citadel.',
		note: 'She knows the old mill road by heart, even in the dark.'
	},
	{
		name: 'Ivo', role: 'Gatekeeper', portrait: ivo, object: keys, alias: 'Keeper of the East Gate',
		motive: 'Keep his oath without losing his home.',
		bio: 'Ivo holds every key to the citadel. His family still lives above the mill, but he has sworn to close the gates at the first sound of the bell.',
		note: 'The narrow brass key opens the postern beside the river.'
	},
	{
		name: 'Nell', role: 'Bell ringer', portrait: nell, object: alarm, alias: 'The Lark',
		motive: 'Get a warning to her sister across the river.',
		bio: 'From the tower, Nell can see both banks. She and Mara learned a private language of bells long before anyone trusted Nell with the rope.',
		note: 'One toll means the watch is coming. Two means run.'
	}
];

export const scenes = {
	letter: { name: 'The letter', image: mill, small: millSmall, detail: letter, alt: 'Mara reads the sealed letter in the open doorway of a windmill.' },
	crossing: { name: 'The crossing', image: bridge, small: bridgeSmall, detail: span, alt: 'Mara in her red cloak crosses the stone arches above the river.' },
	alarm: { name: 'The alarm', image: bell, small: bellSmall, detail: alarm, alt: 'Swallows burst out of the tower as the bronze bell swings.' },
	gate: { name: 'The gate', image: gate, small: gateSmall, detail: keys, alt: 'Mara holds out the letter to Ivo beneath the stone archway.' }
};
export type Scene = keyof typeof scenes;

// Pins register to the three landmarks on each painting, not to the viewport.
export const places = [
	{ name: 'West Mills', art: windmill, day: [431, 446], night: [427, 453], detail: 'Three windmills feed both banks. The decree would give all three to the Crown.' },
	{ name: 'Highbridge', art: span, day: [664, 409], night: [663, 412], detail: 'The only road across the river narrows to a single cart’s width here.' },
	{ name: 'Citadel', art: keep, day: [859, 337], night: [853, 341], detail: 'Every gate answers to the bell tower. A hidden postern opens onto the river.' }
];

export function sceneText(scene: Scene, early: boolean, allies: boolean) {
	switch (scene) {
		case 'letter': return 'The king’s seal is real. The signature underneath it isn’t.';
		case 'alarm': return early ? 'Nell rings the warning while Mara is still at the mills.' : 'Nell pulls the bell rope. Mara is already on the far bank.';
		case 'crossing': return early ? 'The watch is coming. Mara runs the length of Highbridge.' : 'Mara crosses Highbridge before the watch hears a sound.';
		case 'gate': return allies
			? (early ? 'The gate is barred. Ivo lets Mara in through the postern.' : 'Ivo waves Mara through before the gate swings shut.')
			: (early ? 'The gate is barred. Ivo points the watch toward Mara.' : 'Ivo takes the letter and shuts the gate in Mara’s face.');
	}
}
