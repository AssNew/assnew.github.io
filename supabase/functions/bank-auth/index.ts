import { Pool } from 'pg';
import { createHandler } from './handler.mjs';

const pool = new Pool({
  connectionString: Deno.env.get('SUPABASE_DB_URL'),
  max: 1,
  idleTimeoutMillis: 5000,
  connectionTimeoutMillis: 5000,
});
pool.on('error', () => console.warn('account.database.unavailable'));

Deno.serve(createHandler(pool, {
  SUPABASE_URL: Deno.env.get('SUPABASE_URL'),
  FLUXER_CLIENT_ID: Deno.env.get('FLUXER_CLIENT_ID'),
  FLUXER_CLIENT_SECRET: Deno.env.get('FLUXER_CLIENT_SECRET'),
  FLUXER_ENABLED: Deno.env.get('FLUXER_ENABLED'),
}));
