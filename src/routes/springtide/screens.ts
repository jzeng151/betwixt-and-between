import homeLight from '$lib/assets/springtide/workspace/home-light.webp';
import homeDark from '$lib/assets/springtide/workspace/home-dark.webp';
import wikiLight from '$lib/assets/springtide/workspace/wiki-light.webp';
import wikiDark from '$lib/assets/springtide/workspace/wiki-dark.webp';
import graphLight from '$lib/assets/springtide/workspace/graph-light.webp';
import graphDark from '$lib/assets/springtide/workspace/graph-dark.webp';
import timelineLight from '$lib/assets/springtide/workspace/timeline-light.webp';
import timelineDark from '$lib/assets/springtide/workspace/timeline-dark.webp';
import mapLight from '$lib/assets/springtide/workspace/atlas-light.webp';
import mapDark from '$lib/assets/springtide/workspace/atlas-dark.webp';
import boardLight from '$lib/assets/springtide/workspace/board-light.webp';
import boardDark from '$lib/assets/springtide/workspace/board-dark.webp';

// Full 1440 × 900 captures of /app using the same sample story and uploaded artwork.
export const screens = {
	home: { title: 'Home', light: homeLight, dark: homeDark,
		alt: 'The Last Crossing, with the cast, outline, places and notes arranged beneath the story title.',
		caption: 'Open a character, jump to a scene or pick up an unfinished draft.' },
	wiki: { title: 'Wiki', light: wikiLight, dark: wikiDark,
		alt: 'Mara Vale’s portrait, motivation, biography and links to Nell, Ivo and Highbridge.',
		caption: 'Open Nell’s profile or visit Highbridge from the links on Mara’s page.' },
	graph: { title: 'Story Graph', light: graphLight, dark: graphDark,
		alt: 'Mara and Nell are connected as sisters. Ivo guards the Citadel, where the bells ring.',
		caption: 'Filter out unconnected entries and drag the remaining ones into place.' },
	timeline: { title: 'Timeline', light: timelineLight, dark: timelineDark,
		alt: 'Three acts with two scenes each. The Story Player is at Highbridge, where Ivo first appears.',
		caption: 'See who’s present at Highbridge, then step forward to the alarm.' },
	atlas: { title: 'World Map', light: mapLight, dark: mapDark,
		alt: 'An imported painting of Alder Valley with three character markers and a list of map layers.',
		caption: 'Import your own map, mark where characters stand and draw regions.' },
	board: { title: 'Whiteboard', light: boardLight, dark: boardDark,
		alt: 'Three character references connected to scene illustrations and ideas on colored notes.',
		caption: 'Connect images and notes to character cards that open the original entries.' }
} as const;

export type Screen = keyof typeof screens;
