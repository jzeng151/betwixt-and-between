import { sql } from 'drizzle-orm';
import { entities } from '$lib/server/db/schema.js';

// Match PostgreSQL's true spellings and unique prefixes without casting malformed data.
const blanks = ' 	\n\v\f\r';
export const isFolder = sql`lower(btrim(coalesce(${entities.data}->>'isFolder', ''), ${blanks}))
	in ('t', 'tr', 'tru', 'true', 'y', 'ye', 'yes', 'on', '1')`;
