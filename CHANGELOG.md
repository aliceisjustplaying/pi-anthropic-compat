# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.0.30] - 2026-12-12

### Changed

- Require Pi `>=1.10.0 <1.11.0`.

## [0.0.29] - 2026-12-11

### Changed

- Require Pi `>=1.9.1 <1.10.0`.

## [0.0.28] - 2026-12-10

### Changed

- Require Pi `>=1.9.0 <1.10.0`.

## [0.0.27] - 2026-12-05

### Changed

- Require Pi `>=1.8.0 <1.9.0`.

### Fixed

- In `/anthropic-settings`, typing a shifted character such as an uppercase letter or `:` while
  the settings list has focus now starts a search. Terminals without the Kitty keyboard protocol,
  such as xterm, tmux, the VS Code terminal, GNOME Terminal, and Apple Terminal, send these keys
  as xterm `modifyOtherKeys` sequences, which the menu ignored.

## [0.0.26] - 2026-12-05

### Added

- Add the file-only `endpoints` setting. It lists the Anthropic Messages endpoints where native
  compaction runs, keyed by URL, with the models known to support it and whether to ask the
  endpoint's Models API about other models. The built-in entry configures `https://api.anthropic.com`
  with live checks, and a configuration file can replace it. A model listed for its endpoint skips
  the Models API request before each native compaction.
- Serve native compaction for every Anthropic Messages provider whose base URL matches a
  configured endpoint, not only Pi's `anthropic` provider. A second `models.json` provider at
  `https://api.anthropic.com` with its own API key now works next to a Claude subscription login.
  A gateway that forwards native compaction, such as an OpenCode Console connection to an
  Anthropic key, works once configured. The extension wraps such a provider's requests from the
  first request that uses it, including a request sent while Pi is still starting the session.

### Changed

- Drop the built-in list of supported model IDs. The Models API now decides for every model on
  `https://api.anthropic.com` that the configuration does not list, so a new Claude model works
  without a new release. A model the Models API reports as unsupported, such as Haiku 4.5, now
  shows a warning when native compaction is enabled, and Pi's ordinary compaction runs.

## [0.0.25] - 2026-11-28

### Changed

- Require Pi `>=1.7.0 <1.8.0`.

## [0.0.24] - 2026-11-26

### Changed

- Require Pi `>=1.6.1 <1.7.0`.

### Fixed

- Record a request as a native compaction boundary only after Anthropic accepts it. Pi 1.6.1 also
  reports failed and retried attempts to extensions, so a strict tool set Anthropic rejected, or a
  request that failed, was recorded as if Anthropic had accepted it.

## [0.0.23] - 2026-11-20

### Changed

- Require Pi `>=1.6.0 <1.7.0`.

## [0.0.22] - 2026-11-10

### Changed

- Require Pi `>=1.5.2 <1.6.0`. Pi 1.5.2 reaches Claude Fable 5.2 with a Claude subscription login,
  so remove the `user-agent` override that 0.0.21 asked you to add to `models.json`.

## [0.0.21] - 2026-11-10

### Added

- Native compaction supports Claude Fable 5.2 (`claude-fable-5-2`). With a Claude subscription
  login, Pi 1.5.1 needs a `user-agent` override in `models.json` to reach the model. The README
  shows it.

## [0.0.20] - 2026-11-10

### Changed

- Require Pi `>=1.5.1 <1.6.0`.

### Fixed

- Keep-tail compaction no longer cancels with "No recorded safe boundary satisfies native tail
  retention" in a session whose strict tool set Anthropic rejected two or more turns earlier.
  Pi 1.5.1 sends such turns non-strict without another attempt, so they carry no rejection
  diagnostic. The extension now reads the downgrade from the last recorded request, summarizes
  the full history, and warns, as it does after a rejected turn.
- After a native compaction, turns no longer send one rejected request before Pi gives up on
  Anthropic message threads for the session. Anthropic does not continue a thread over a signed
  summary, so the extension sends these turns complete from the start.

## [0.0.19] - 2026-11-04

### Changed

- Require Pi `>=1.5.0 <1.6.0`.

## [0.0.18] - 2026-10-31

### Added

- A `summaryInstructions` configuration setting replaces the default summary guidance in every
  native summary request, including automatic compaction. Guidance from `/compact <instructions>`
  follows it. The limit of 16,000 characters now applies to the whole instruction text.

## [0.0.17] - 2026-10-25

### Fixed

- A session that starts with a `!` shell command no longer loses its prompt cache and the
  thinking of earlier responses when a tool is added or removed, for example when
  pi-compact-assistant adds `compact`. Pi puts that command ahead of the prompt, so its Anthropic
  provider sent the prompt inside the conversation and the full tool list in `tools` on every
  request. The extension now moves the prompt first, and Pi keeps `tools` fixed and defines later
  tools inline. Keep-tail compaction no longer cancels in such sessions. Sessions that already
  received a response keep their order until their next compaction.
- The native summary request no longer drops a tool added mid-conversation. It treated the tool
  as hidden because it was missing from the request's `tools`, so the summary request diverged
  from the turns at that point.
- A native summary request after a finished response, as with `/compact` between turns, now
  reads the conversation from the prompt cache. Pi set no cache breakpoint on a final response,
  so the request read only the cached tools and system prompt and billed the conversation as
  uncached input.

## [0.0.16] - 2026-10-22

### Added

- Publish the reason for every cancelled native compaction on the shared `pi.events` channel
  `compaction:cancelled` as `{ source: "pi-anthropic-compat", reason }`. Pi reports only
  "Compaction cancelled", so extensions that request compaction, such as pi-compact-assistant,
  can now tell the model why.

## [0.0.15] - 2026-10-22

### Fixed

- A session no longer fails every request after compaction with "tool_addition/tool_removal
  references unknown tool" when a tool was removed before compaction. Anthropic records the
  removal in the signed summary, and the extension now declares the removed tool again so the
  summary can remove it. Sessions already compacted by 0.0.14 recover on their next request.
- Native compaction no longer fails on Anthropic's transient HTTP 529 `compaction_unavailable`
  error. It retries up to 3 times after 2, 4, and 8 seconds, or after the server's `retry-after`
  delay up to 60 seconds, as Pi does for its own compaction, and shows a warning before each
  retry.
- Compaction failure messages now name Anthropic's error type and error code, such as
  `HTTP 529 overloaded_error, compaction_unavailable`, instead of only the HTTP status.

## [0.0.14] - 2026-10-22

### Fixed

- Compaction no longer fails with "Resolve pending tool calls before native compaction" after
  you interrupt a response while it streams a tool call. Pi never sends such an interrupted or
  failed response, so its unanswered tool call no longer blocks every later compaction in the
  session.

## [0.0.13] - 2026-10-22

### Changed

- Require Pi `>=1.4.0 <1.5.0`.

## [0.0.12] - 2026-10-17

### Changed

- Require Pi `>=1.3.0 <1.4.0`.

## [0.0.11] - 2026-10-15

### Changed

- Require Pi `>=1.2.0 <1.3.0`.

### Fixed

- Full-history compaction no longer fails with "Too many strict tools" or another strict
  tool limit while Pi's turns succeed through its non-strict retry. It sends
  `strict: "prefer"` tools non-strict after such a turn and retries a rejected summary request
  once without them, as Pi does. With **Native tail tokens** set, these sessions compact the full
  history and show a warning, because retained messages cannot replay behind the changed tools.
- Record the system instructions, tools, and request boundary only for the request Anthropic
  accepted. A turn Pi retried no longer records the rejected attempt as well.

## [0.0.10] - 2026-10-08

### Added

- Native full-history and retained-message compaction for Claude Haiku 5.5
  through the direct Claude API. The live model capability check still applies.

### Changed

- Require Pi `>=1.1.0 <1.2.0`. Restart Pi after upgrading its runtime.
  If the last compaction kept recent messages, set Native tail tokens to `0`
  and compact the full conversation before upgrading Pi.

## [0.0.9] - 2026-10-02

### Changed

- Require Pi 1.0.0 or newer. Restart Pi after upgrading its runtime.
  If the last compaction kept recent messages, set Native tail tokens to `0`
  and compact the full conversation before upgrading Pi. Changes to prompt text
  and tool declarations can invalidate retained history, even when thinking is off.

## [0.0.8] - 2026-10-01

### Fixed

- Declare the tools the turns sent in native compaction under Pi codemode's
  `only` mode. Summary requests rebuilt the tools from the transcript, which
  still lists the tools codemode hides from turn requests. Full-history
  summaries missed the prompt cache, and keep-tail compaction always cancelled.
- Resume sessions whose saved `/anthropic-settings` values include a setting a later
  version removed or no longer accepts. Those fields are skipped instead of failing
  the whole record at session start.

### Changed

- Require Pi 0.99.1 or newer. The extension refuses to load on an older Pi.

## [0.0.7] - 2026-09-30

### Added

- Native on-demand compaction and retained-message replay for
  `claude-sonnet-5-5`. Sonnet 5.5 requires Pi 0.99.1's model catalog.

### Changed

- Validate releases against Pi 0.99.1. Pi 0.87.0 and newer remain supported.

## [0.0.6] - 2026-09-25

### Fixed

- Separate menu sections with blank rows, using compact spacing on short terminals.
- Align setting names on the left and values in a stable column on the right.
  Render the search placeholder in muted gray instead of ordinary input text.
  Keep Save and Discard hints visible in narrow terminals.
- Align settings with the Codex menu: Enter changes values, Ctrl+S saves and
  applies drafts, and Escape discards unapplied drafts. Search no longer prevents
  changing settings.
- Save only changed overrides, preserve inheritance and external edits, and
  report conflicting saves without overwriting them.

### Added

- Apply to session without changing configuration files. Reopening settings shows
  active session values, including after reload, restart, or resume.
  Ctrl+S can save session-only changes later.
- Numeric editors with presets and custom values, configuration-source labels,
  inherited-value resets, and keyboard, focus, and mouse support.

## [0.0.5] - 2026-09-23

### Added

- Native compaction and retained-history replay for Claude Opus 5.5 on Pi 0.87.1.

## [0.0.4] - 2026-09-23

### Changed

- Clarify Pi runtime selection and system-prompt patcher configuration in the packaged documentation.
  Native compaction and retained-history replay behavior are unchanged.

## [0.0.3] - 2026-09-22

### Changed

- Require Pi 0.87.0 or newer and validate against Pi 0.87.0.
- Respect Pi's message omissions and replacements when selecting recent messages to retain.

### Fixed

- Preserve mid-conversation prompt and tool updates during retained-history replay on Pi 0.87.

## [0.0.2] - 2026-09-20

### Fixed

- Load under an installed Pi package by importing the Anthropic Messages adapter through the `@earendil-works/pi-ai/compat` entry that Pi resolves for extensions, instead of an unresolvable `api/` subpath.

## [0.0.1] - 2026-09-20

### Added

- Native on-demand Anthropic compaction for manual and automatic Pi compaction on Pi 0.86.0 or newer.
- Persistent signed-summary replay, full session-history retention, and compaction usage accounting.
- Searchable `/anthropic-settings` menu with session changes, explicit saves, and discard controls.
- Trusted project configuration, cancellation, and concurrent session/configuration change protection.
- Configurable native tail retention with verified request boundaries, exact thinking replay, and resume/fork support.
- Strict thinking-prefix enforcement for retained history and a live Fable 5.1 low-effort test with rejection controls.
- Live packaged-CLI test that exercises native compaction, replay, and resume through the shipped Pi executable.

[Unreleased]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.9...HEAD
[0.0.9]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.8...v0.0.9
[0.0.8]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.7...v0.0.8
[0.0.7]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.6...v0.0.7
[0.0.6]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/2h2d-co/pi-anthropic-compat/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/2h2d-co/pi-anthropic-compat/releases/tag/v0.0.1
