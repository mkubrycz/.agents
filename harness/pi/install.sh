H=$HOME/.pi/agent
[ -d "$H" ] || { echo "  skip: $H not found"; exit 0; }
L=$AGENTS/harness/pi

link "$AGENTS/AGENTS.md" "$H/AGENTS.md"
link "$L/APPEND_SYSTEM.md" "$H/APPEND_SYSTEM.md"
link "$L/modules" "$H/modules"
link "$L/extensions" "$H/extensions"
link_skills "$H/skills" "$L/skills"
prune_links "$H"
merge_settings "$L/settings.json" "$H/settings.json"

for pkg in "$L"/extensions/*/package.json; do
  ext=$(dirname "$pkg")
  [ -d "$ext/node_modules" ] && continue
  python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); sys.exit(0 if p.get("dependencies") or p.get("devDependencies") else 1)' "$pkg" || continue
  if command -v npm >/dev/null; then say "installing dependencies in $ext"; (cd "$ext" && run npm install --no-audit --no-fund --silent)
  else say "npm not found: run npm install in $ext"; fi
done
report_skills native "$H/skills"
