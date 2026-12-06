# srules

**Markdown-based session rules for Pi coding agent.**

Keep a private, per-session ruleset that is re-injected on every model call — without polluting chat history or getting folded into compaction summaries.

- 🎯 **One session, one posture:** `/srules use <name>` activates a `.md` preset for the current session. Stack several: `plan-first` + `terse`.
- 📄 **Plain Markdown files:** Create/edit presets in any editor. The extension reads them live on every inference — no reload needed.
- 🗂 **Global + project-local:** `~/.pi/srules/*.md` (global) with `<workspace>/.pi/srules/*.md` overrides, plus an optional `override.md` layer.
- 🛡 **Compaction-proof:** State lives in a custom session entry that never participates in history compaction; rules survive `/compact`.
- ✅ **Guardrails built in:** warns when a file exceeds 15 lines or 150 words (your own guideline), `/srules doctor` reports cost, missing files, and prompt-cache stability.

## Install

```bash
pi install npm:pi-srules
```

Then run `/reload`, followed by `/srules list`.

## Quick start

```text
/srules use plan-first      # stack a preset (append; use --replace to make it the only one)
/srules use terse           # stack a second preset
/srules set Always verify claims against tests
/srules doctor              # token estimate, missing files, cache stability
/srules show                # preset sections + numbered inline list
/srules unuse terse         # remove one preset from the stack
/srules status on           # compact one-liner footer (default); off hides, full is verbose
/srules seed off            # stop auto-seeding starter templates
```

## Commands

| Command | What it does |
|---|---|
| `/srules` | Status: active stack, enabled/paused, resolved paths, token estimate |
| `/srules list` | List presets from global + local folders (stack order marked `1.`, `2.`) |
| `/srules show [name]` | Show resolved path + full `.md` content (or active rules if omitted) |
| `/srules use [--replace] <name>` | Add a preset to the stack (`--replace`: only this one) |
| `/srules unuse <name>` | Remove a preset from the stack |
| `/srules save [--local] <name> <text>` | Save inline text as a `.md` preset (global by default) |
| `/srules save-current [--local] <name>` | Promote the current inline list to a `.md` preset |
| `/srules set [--replace] <text>` | Append a one-off inline rule (`--replace`: reset list to one) |
| `/srules remove <n>` | Remove numbered inline rule |
| `/srules edit <n> <new text>` | Replace numbered inline rule |
| `/srules status [on\|off\|full\|compact]` | Footer style: compact one-liner (default), full, or hidden |
| `/srules seed [on\|off]` | Toggle auto-seeding of starter templates |
| `/srules on` / `off` | Resume / pause injection without clearing the rule |
| `/srules delete [--local] <name>` | Delete a preset file |
| `/srules clear` | Clear active presets + inline list for this session |
| `/srules doctor` (`doc`) | Health check: stack, per-file stats, missing/unreadable, cache stability |

Aliases: `s` → `set`, `cur` → `save-current`, `doc` → `doctor`.

## Files

- Global presets: `~/.pi/srules/*.md` (auto-created; starter kit seeded on first run — disable with `/srules seed off`)
- Project overrides: `<workspace>/.pi/srules/*.md` (wins over the global preset of the same name)
- Local tailoring: `<workspace>/.pi/srules/override.md` (appended on top when non-empty; delete when the task is done)
- Config: `~/.pi/srules/config.json` (`{ statusVisible, statusStyle, seed }`)

## Starter kit

Seeded templates (short — under 150 words each): `verify-always`, `brief-replies`, `plan-first`, `surgical`, `debug`, `reviewer`, `terse`, `explore`. They seed once and never overwrite your edits.

Rule of thumb: **repo files hold permanent project facts** (stack, layout, build commands). **`srules` holds temporary session posture** — how cautious to be, how much to talk, when to stop and ask.

## Notes

- **Token cost:** rules are re-injected on every model call (including tool-result follow-ups). Keep presets short; `/srules doctor` estimates your per-turn cost.
- **Prompt cache:** injected wording/order is stable between turns; edit files only when you intend a cache miss.
- **Session scope:** active rules are per-session (restored on resume, isolated between sessions). Preset files are global/shared; use `<workspace>/.pi/srules/` for project-local variants.

## License

MIT — see `LICENSE`.
