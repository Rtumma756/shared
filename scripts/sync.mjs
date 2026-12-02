// Sync a @shared/* package into a consuming app by vendoring its source.
// Why vendoring, not npm publish: the 12 apps are separate Vercel Hobby
// projects with no npm account and no tokens on file. The shared repo is
// the source of truth; this script copies a versioned snapshot into the
// app at lib/@shared/<pkg>/ and stamps VERSION.json { name, version, sha }
// so drift is detectable. Upgrade path when the user wants it: publish
// the packages to the npm registry and replace the vendored copies with
// real dependencies — the import specifiers (@shared/voice, @shared/genie)
// already match.
//
// Usage:
//   node scripts/sync.mjs <app-dir> [voice|genie|investing|all]
//   node scripts/sync.mjs ~/workspace/interview-prep-coach-vercel all
//   node scripts/sync.mjs ~/workspace/investeasy investing
// "all" still means voice + genie only: investing is opt-in per app, so
// an existing "all" sync never drops an engine snapshot into an app that
// does not import it. Pass a comma list for several, e.g. "voice,investing".
//
// The consuming app's tsconfig.json needs:
//   "paths": { "@shared/*": ["./lib/@shared/*/src"] }
// (Next.js honours tsconfig paths; no extra config needed.)
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = process.argv[2] ? resolve(process.argv[2]) : null;
const which = process.argv[3] ?? "all";
if (!appDir || !existsSync(join(appDir, "package.json"))) {
  console.error("Usage: node scripts/sync.mjs <app-dir> [voice|genie|investing|all]");
  process.exit(1);
}
const pkgs = which === "all" ? ["voice", "genie"] : which.split(",").map((p) => p.trim()).filter(Boolean);
for (const pkg of pkgs) {
  const src = join(repoRoot, "packages", pkg, "src");
  if (!existsSync(src)) {
    console.error(`packages/${pkg}/src does not exist yet — nothing to sync.`);
    process.exit(1);
  }
  const dest = join(appDir, "lib", "@shared", pkg);
  mkdirSync(dest, { recursive: true });
  // Clear the previous snapshot first so a renamed/removed file in the
  // shared package cannot linger as a stale copy in the app.
  rmSync(join(dest, "src"), { recursive: true, force: true });
  cpSync(src, join(dest, "src"), { recursive: true });
  const pkgJson = JSON.parse(readFileSync(join(repoRoot, "packages", pkg, "package.json"), "utf8"));
  let sha = "unknown";
  try {
    sha = execSync("git rev-parse --short HEAD", { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    // not a git checkout — leave sha unknown
  }
  writeFileSync(
    join(dest, "VERSION.json"),
    JSON.stringify({ name: pkgJson.name, version: pkgJson.version, sha, syncedAt: new Date().toISOString() }, null, 2) + "\n",
  );
  console.log(`synced @shared/${pkg} v${pkgJson.version} (${sha}) -> ${dest}`);
}
console.log("App tsconfig needs: \"paths\": { \"@shared/*\": [\"./lib/@shared/*/src\"] }");
