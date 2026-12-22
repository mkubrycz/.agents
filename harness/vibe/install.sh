H=${VIBE_HOME:-$HOME/.vibe}
[ -d "$H" ] || { echo "  skip: $H not found"; exit 0; }
L=$AGENTS/harness/vibe

instructions "$H/AGENTS.md" "$L/AGENTS.md"
link_skills "$H/skills" "$L/skills"
prune_links "$H"
report_skills native "$H/skills"
