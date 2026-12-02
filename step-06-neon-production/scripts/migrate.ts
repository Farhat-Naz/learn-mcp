// Applies the numbered SQL files in db/migrations/, in order, and records
// which ones ran in a schema_migrations table — so re-running this script
// only ever applies new files, never repeats one. Runs as a plain Node
// script against the database directly, not inside the Worker: migrations
// are a one-off operation on the schema, not something that belongs on the
// request path.
//
// Usage: node --env-file=.dev.vars scripts/migrate.ts
// To migrate a different branch (e.g. the "dev" branch from the step's
// plan), set DATABASE_URL yourself before running instead of using
// --env-file.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

async function main() {
  // Migrations are DDL (CREATE TABLE/ROLE/POLICY, GRANT/REVOKE) — the
  // connector role created in 0005_connector_role.sql deliberately can't do
  // any of that, so this reads the separate owner-role variable, not the
  // DATABASE_URL the Worker itself uses.
  const databaseUrl = process.env.MIGRATION_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "MIGRATION_DATABASE_URL is not set. Run with `node --env-file=.dev.vars scripts/migrate.ts`.",
    );
  }

  // Step 6 switched the Worker itself (src/db.ts) from
  // @neondatabase/serverless to pg, since Hyperdrive's documented pattern
  // uses pg's Client over a real TCP connection, not the HTTP driver. This
  // script runs in plain Node, never inside a Worker, so it was never
  // forced onto the HTTP driver in the first place — using pg here too
  // just keeps the whole project on one Postgres driver instead of two.
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const { rows: appliedRows } = await client.query<{ filename: string }>(
      "SELECT filename FROM schema_migrations",
    );
    const applied = new Set(appliedRows.map((row) => row.filename));

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((name) => name.endsWith(".sql"))
      .sort(); // numeric prefixes (0001_, 0002_, ...) sort correctly as plain strings

    let ranCount = 0;
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip  ${file} (already applied)`);
        continue;
      }
      const contents = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      console.log(`apply ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(contents);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      ranCount++;
    }

    console.log(ranCount === 0 ? "No pending migrations." : `Applied ${ranCount} migration(s).`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
