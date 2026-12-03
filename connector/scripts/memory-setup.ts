// Turn on the agent memory in one command: create the D1 database kay-os-agent-memory (or find it),
// bind it as MEM in wrangler.jsonc with its real id, apply migrations-memory/, and deploy.
//   node scripts/memory-setup.ts            # from connector/
//   node scripts/memory-setup.ts --dry-run  # say what would happen; change nothing
// Every Cloudflare call goes through cf.sh, so credentials come from where they always do and are
// never printed. Safe to rerun: an existing database is reused and an existing MEM entry updated.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DATABASE = "kay-os-agent-memory";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id of `name` in `wrangler d1 list --json` output, or null. */
export function findDatabaseId(listJson: string, name = DATABASE): string | null {
  const start = listJson.indexOf("[");
  if (start < 0) return null;
  let rows: unknown;
  try {
    rows = JSON.parse(listJson.slice(start, listJson.lastIndexOf("]") + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  for (const row of rows as Record<string, unknown>[]) {
    const id = row?.uuid ?? row?.database_id ?? row?.id;
    if (row?.name === name && typeof id === "string" && UUID.test(id)) return id;
  }
  return null;
}

const memBlock = (id: string) => `    {
      "binding": "MEM",
      "database_name": "${DATABASE}",
      "database_id": "${id}",
      "migrations_dir": "migrations-memory"
    }`;

/** wrangler.jsonc with MEM bound to `id`: the id replaced if MEM is there, else the entry added after LOG. */
export function patchWrangler(text: string, id: string): string {
  if (!UUID.test(id)) throw new Error(`not a database id: ${id}`);
  const existing = /("binding":\s*"MEM",\s*"database_name":\s*"kay-os-agent-memory",\s*"database_id":\s*")[^"]*(")/;
  if (existing.test(text)) return text.replace(existing, `$1${id}$2`);
  const log = /("binding":\s*"LOG",[\s\S]*?"migrations_dir":\s*"migrations"\s*\n\s*\})/;
  if (!log.test(text)) throw new Error("wrangler.jsonc has no LOG entry to put MEM after");
  return text.replace(log, `$1,\n${memBlock(id)}`);
}

type Run = (args: string[], opts?: { capture?: boolean }) => { status: number; stdout: string };

function cfRunner(cf: string): Run {
  return (args, opts = {}) => {
    const r = spawnSync(cf, args, { encoding: "utf8", stdio: opts.capture ? ["inherit", "pipe", "inherit"] : "inherit" });
    return { status: r.status ?? 1, stdout: r.stdout ?? "" };
  };
}

export function setup(options: { run: Run; wranglerPath: string; dryRun: boolean; log: (line: string) => void }): string {
  const { run, wranglerPath, dryRun, log } = options;
  const list = () => {
    const r = run(["d1", "list", "--json"], { capture: true });
    if (r.status !== 0) throw new Error("couldn't list D1 databases (is cf.sh signed in?)");
    return findDatabaseId(r.stdout);
  };

  let id = list();
  if (id) log(`1/4 ${DATABASE} exists: ${id}`);
  else if (dryRun) {
    log(`1/4 would create ${DATABASE}`);
    id = "00000000-0000-0000-0000-000000000000";
  } else {
    log(`1/4 creating ${DATABASE}`);
    if (run(["d1", "create", DATABASE]).status !== 0) throw new Error(`couldn't create ${DATABASE}`);
    id = list();
    if (!id) throw new Error(`${DATABASE} was created but isn't in the list yet; rerun this script`);
  }

  const before = readFileSync(wranglerPath, "utf8");
  const after = patchWrangler(before, id);
  if (after === before) log("2/4 wrangler.jsonc already binds MEM to it");
  else if (dryRun) log("2/4 would bind MEM in wrangler.jsonc");
  else {
    writeFileSync(wranglerPath, after);
    log("2/4 bound MEM in wrangler.jsonc (commit this change)");
  }

  if (dryRun) {
    log(`3/4 would apply migrations-memory/ to ${DATABASE} (remote)`);
    log("4/4 would deploy the connector");
    return id;
  }
  log(`3/4 applying migrations-memory/ to ${DATABASE}`);
  if (run(["d1", "migrations", "apply", DATABASE, "--remote"]).status !== 0) throw new Error("migrations failed; fix and rerun");
  log("4/4 deploying the connector");
  if (run(["deploy"]).status !== 0) throw new Error("deploy failed; fix and rerun");
  log("done: the memory tools are listed once Claude reconnects to the connector");
  return id;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const here = new URL("..", import.meta.url);
  try {
    setup({
      run: cfRunner(process.env.KAYOS_CF ?? fileURLToPath(new URL("cf.sh", here))),
      wranglerPath: fileURLToPath(new URL("wrangler.jsonc", here)),
      dryRun: process.argv.includes("--dry-run"),
      log: (line) => console.log(line),
    });
  } catch (err) {
    console.error(`memory-setup: ${(err as Error).message}`);
    process.exit(1);
  }
}
