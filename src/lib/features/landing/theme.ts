import { createContext } from 'svelte';

// Public pages share a choice during navigation, independent of saved story preferences.
export const [getPublicTheme, setPublicTheme] = createContext<{ night: boolean }>();
