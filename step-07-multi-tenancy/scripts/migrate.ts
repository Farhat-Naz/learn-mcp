// Applies the numbered SQL files in db/migrations/, in order, and records
// which ones ran in a schema_migrations table — so re-running this script
// only ever applies new files, never repeats one. Runs as a plain Node
// script against the database directly, not inside the Worker: migrations
// are a one-off operation on the schema, not something that belongs on the
// request path.
//
// Usage:
//   node --env-file=.dev.vars scripts/migrate.ts
//     Migrates the shared database only (MIGRATION_DATABASE_URL).
//   node --env-file=.dev.vars scripts/migrate.ts --targets MIGRATION_DATABASE_URL,ACME_MIGRATION_DATABASE_URL
//     Migrates the shared database AND an enterprise tenant's own
//     dedicated database in one run — prompt 4's "same numbered migrations
//     applied to both." Each name is an env var holding that database's
//     own owner-role connection string (set in .dev.vars, never committed);
//     this script never invents or guesses one.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "db", "migrations");

function parseTargets(argv: string[]): string[] {
  const flagIndex = argv.indexOf("--targets");
  if (flagIndex === -1) return ["MIGRATION_DATABASE_URL"];
  const value = argv[flagIndex + 1];
  if (!value || value.startsWith("--")) {
    throw new Error("--targets requires a comma-separated list of env var names, e.g. --targets MIGRATION_DATABASE_URL,ACME_MIGRATION_DATABASE_URL");
  }
  return value.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
}

// Migrations are DDL (CREATE TABLE/ROLE/POLICY, GRANT/REVOKE) — the
// connector role created in 0005_connector_role.sql deliberately can't do
// any of that on the shared database, and the same is true of whatever
// role an enterprise tenant's own Worker binding connects as — so every
// target here is an *owner*-role connection string, never the role the
// Worker itself uses at runtime.
async function migrateOneTarget(envVarName: string): Promise<void> {
  const databaseUrl = process.env[envVarName];
  if (!databaseUrl) {
    throw new Error(
      `${envVarName} is not set. Run with \`node --env-file=.dev.vars scripts/migrate.ts\`, ` +
        "or add this variable to .dev.vars for an enterprise tenant's own database.",
    );
  }

  console.log(`=== ${envVarName} ===`);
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

async function main() {
  const targets = parseTargets(process.argv.slice(2));
  for (const target of targets) {
    await migrateOneTarget(target);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
