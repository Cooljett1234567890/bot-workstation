# Third-party notices

## rakazo — Apache-2.0

* Source: https://github.com/elie222/rakazo
* Used for: **numeric design values only** (radii ladder, control heights, type
  scale, surface colours, composer geometry, context-menu metrics). Extracted by
  reading `packages/ui-tokens/src/tokens.css`, `packages/ui-web/src/styles.css`,
  `packages/ui-web/src/components/ui/*`, `apps/web/src/pages/shell/chat/*`,
  `apps/web/src/pages/shell/composer/*`, and recorded with `src:` citations in
  `docs/design-shots/ledger.md`.
* **No source file is copied, modified, or compiled into this app.** The clone lives
  in `refs/rakazo/`, which is gitignored and never imported by `core/`, `ui/` or
  `src-tauri/`. If any rakazo file is ever derived from in future, that file must
  carry a change notice and the NOTICE below must be reproduced verbatim.

### NOTICE content carried from upstream (§4(d))

> Rakazo includes third-party code under the notices below.
>
> Importing a Grok Bot (packages/core/src/agent-import/grok-bot.ts) adapts the export
> prompt, reply repairs and export reading of OpenMausBot's shared/grok-import.ts,
> https://github.com/milind-soni/OpenMausBot, Copyright 2026 Milind Soni and
> OpenMausBot contributors, used under the Apache License, Version 2.0.
>
> That code in turn adapts the agent-importers plugin in hermes-official-plugins,
> https://github.com/NousResearch/hermes-official-plugins, Copyright (c) 2026
> Nous Research, used under the MIT License.

## openbot — PolyForm Noncommercial 1.0.0 (NOT MIT)

* Source: https://github.com/openbot-hub/openbot
* Used for: **behavioural specification only** — `resources/agent-import/grok-bot/SKILL.md`
  documents an agent-export format (name, instructions, avatar, skills, routines,
  memories) that informs the bot-import surface. No code or assets copied.
* This app is personal and noncommercial, which PolyForm permits. If it is ever
  distributed commercially, `refs/openbot/` must be deleted first.
* No UI was taken from OpenBot: its repository contains no desktop-app UI source
  (one `.tsx` file outside `apps/auth-api`, which is the marketing site).

## Reference screenshots

`refs/grokbot-reference-images/` — user-supplied screenshots used only as visual
targets. Not redistributed; the folder is a local artifact.

## Everything else

The app itself is plain Node + vanilla JS/CSS + Tauri, with these runtime pieces:
`@xterm/xterm` (MIT, vendored into `ui/vendor/`), Tauri 2 (MIT/Apache-2.0),
`pi` (the user's existing install, invoked as a subprocess).
