L=$AGENTS/harness/antigravity

add_root() {
  local dir=$1 real r
  [ -d "$dir/config" ] || return 0
  real=$(cd "$dir" && pwd -P)
  for r in "${roots[@]+"${roots[@]}"}"; do
    if [ "$r" = "$real" ]; then return 0; fi
  done
  roots+=("$real")
}

roots=()
add_root "$HOME/.gemini"
for dir in "$HOME/.t3/userdata/providers/antigravity"/*; do
  add_root "$dir"
done
if [ -n "${GEMINI_HOME:-}" ]; then
  add_root "$GEMINI_HOME"
fi

if [ "${#roots[@]}" = 0 ]; then
  echo "  skip: no Antigravity config found"
  exit 0
fi

for G in "${roots[@]}"; do
  H=$G/config
  if [ "${#roots[@]}" -gt 1 ]; then say "root: $G"; fi
  instructions "$G/AGENTS.md" "$L/AGENTS.md"
  link_skills "$H/skills" "$AGENTS/skills" "$L/skills"
  prune_links "$G"
  prune_links "$H"
  if [ -d "$G/antigravity-cli" ]; then
    merge_settings "$L/settings.json" "$G/antigravity-cli/settings.json"
  fi
  report_skills linked "$H/skills"
done
