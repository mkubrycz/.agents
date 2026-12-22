H=$HOME/.claude
[ -d "$H" ] || { echo "  skip: $H not found"; exit 0; }
L=$AGENTS/harness/claude
OWNED_SKILLS="synced"

link "$L/CLAUDE.md" "$H/CLAUDE.md"
link "$AGENTS/modules" "$H/modules"
link_skills "$H/skills" "$AGENTS/skills" "$L/skills"
prune_links "$H"
merge_settings "$L/settings.json" "$H/settings.json"
report_skills linked "$H/skills"
