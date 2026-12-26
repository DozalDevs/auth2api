#!/usr/bin/env bash
# STOP: this restarts the test relay. While the relay sits in Fly's ord region,
# run it only on the overseer's word (see AGENTS.md).
# Creates or replaces the hiring test's own key ("ci-actions") on the test relay and puts it in GitHub Actions.
# The key is held in memory only: never printed, never written to this computer. Run it again to replace the key.
# The relay reads the new key when its machine next starts, which this script does at the end.
set -euo pipefail

APP=dozaldevs-codex-relay-2
REPO=DozalDevs/dozaldevs-app
SECRET=AUTH2API_HIRE_TEST_KEY

# Runs on the relay: writes the ci-actions entry, with the dev key's models, and prints only the new key.
remote=$(cat <<'JS'
const fs = require("fs");
const file = "/data/config.yaml";
const lines = fs.readFileSync(file, "utf8").split("\n");
const start = lines.indexOf("api-keys:");
if (start < 0) throw new Error("no api-keys list");
const entry = (name) => {
  const from = lines.findIndex((l, i) => i > start && l === `  - name: ${name}`);
  if (from < 0) return null;
  let to = from + 1;
  while (to < lines.length && lines[to].startsWith("    ")) to += 1;
  return [from, to];
};
const dev = entry("ai-employee-dev");
if (!dev) throw new Error("no ai-employee-dev key to copy the models from");
const block = lines.slice(...dev);
const at = block.indexOf("    models:");
if (at < 0) throw new Error("the dev key lists no models");
const models = [block[at]];
for (let i = at + 1; i < block.length && block[i].startsWith("      "); i += 1) models.push(block[i]);
const old = entry("ci-actions");
if (old) lines.splice(old[0], old[1] - old[0]);
const key = `sk-${require("crypto").randomBytes(32).toString("hex")}`;
lines.splice(start + 1, 0, "  - name: ci-actions", `    key: ${key}`, ...models);
// Written beside and renamed over, so a cut session never leaves half a config.
fs.writeFileSync(`${file}.tmp`, lines.join("\n"), { mode: 0o600 });
fs.renameSync(`${file}.tmp`, file);
process.stdout.write(key);
JS
)
encoded=$(printf '%s' "$remote" | base64 | tr -d '\n')
key=$(fly ssh console -a "$APP" -C "node -e \"eval(Buffer.from('$encoded','base64').toString())\"" | tr -d '\r\n')
[[ $key =~ ^sk-[a-f0-9]{64}$ ]] || {
  echo "no new key came back from $APP, so $SECRET was not changed. Run this again before the relay next restarts." >&2
  exit 1
}
# The relay keeps using its old key until it restarts, so a failure here is fixed by running the script again.
printf '%s' "$key" | gh secret set "$SECRET" -R "$REPO" || {
  echo "GitHub did not take the key. Run this again before the relay next restarts." >&2
  exit 1
}
fly apps restart "$APP" || {
  echo "GitHub holds the new key but the relay did not restart. Restart it: fly apps restart $APP" >&2
  exit 1
}
echo "$SECRET in $REPO now holds the new ci-actions key, and $APP restarted with it"
