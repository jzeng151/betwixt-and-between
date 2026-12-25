import { sql } from 'drizzle-orm';
import { entities } from '$lib/server/db/schema.js';

// Match PostgreSQL's true spellings and unique prefixes without casting malformed data.
export const isFolder = sql`coalesce(${entities.data}->>'isFolder', '') ~*
	'^[[:space:]]*(t|tr|tru|true|y|ye|yes|on|1)[[:space:]]*$'`;
