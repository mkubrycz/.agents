H=${CODEX_HOME:-$HOME/.codex}
[ -d "$H" ] || { echo "  skip: $H not found"; exit 0; }
L=$AGENTS/harness/codex

instructions "$H/AGENTS.md" "$L/AGENTS.md"
link_skills "$H/skills" "$L/skills"
prune_links "$H"
merge_settings "$L/config.toml" "$H/config.toml"
report_skills native "$H/skills"
