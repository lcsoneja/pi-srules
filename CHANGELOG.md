# Changelog

## [1.0.0] - 2026-12-06

### Added
- `/srules` extension with Markdown presets: global `~/.pi/srules/*.md`, project `<workspace>/.pi/srules/*.md` overrides, and `override.md` tailoring.
- Stackable presets (`presetNames[]`): `/srules use` appends, `use --replace` singles, `unuse` removes; injection order is stack-first then inline.
- Multi-inline list: `/srules set` appends, `--replace` resets, `show` prints numbered rules, `remove`/`edit` by number, `save-current` promotes to `.md`.
- Starter kit of 8 short templates (`verify-always`, `brief-replies`, `plan-first`, `surgical`, `debug`, `reviewer`, `terse`, `explore`) seeded once, never overwriting user edits; `/srules seed on|off` to opt out.
- Length guardrail: warns on files over 15 lines or 150 words with per-turn token estimate.
- `/srules doctor` health check: active stack, per-file lines/words/~tok, missing/unreadable/empty detection, override status, and prompt-cache stability hash.
- Compact one-liner footer (`srules[names]+Ni Nt tok`), verbose `full` style, and `off` hidden, persisted in `~/.pi/srules/config.json`; `/srules status [on|off|full|compact]`.
- Slim Core/Advanced help and `s`/`cur`/`doc` aliases.
