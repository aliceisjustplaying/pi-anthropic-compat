# pi-anthropic-compat

Native Anthropic compatibility for Pi, starting with signed on-demand compaction.

Requires Pi `>=1.10.0 <1.11.0` and Node.js 22.19 or newer. Releases are
validated against Pi 1.10.0. The extension refuses to load on a Pi older than
1.10.0, because Pi does not enforce the package's peer range when it installs
packages.

## Install

```sh
pi install npm:pi-anthropic-compat
```

Native compaction starts **off**. Open `/anthropic-settings`, enable it, and
press **Ctrl+S** to save and apply.
Use your existing Anthropic API key or Claude subscription login in Pi.
The extension does not manage a separate credential store.

## Compaction

With native compaction enabled, `/compact` and Pi's automatic compaction request
a signed summary from Anthropic using `compact-2026-09-04`.

The extension:

- uses Pi's Anthropic serializer and authentication;
- checks the selected model's live compaction capability before summarizing,
  unless the model is listed for its endpoint;
- preserves the complete signed block, including opaque fields;
- summarizes the full active conversation or an older range with recent messages retained;
- sends the signed block first on later Anthropic requests;
- preserves original messages in Pi's append-only session tree;
- persists the checkpoint for resume, reload, and branch navigation;
- includes summary generation in Pi's token and cost totals; and
- cancels native compaction on failure without silently switching algorithms.

Run at least one ordinary Anthropic turn before the first native compaction.
This captures the final system instructions and tool definitions after other
extensions have transformed them. The capture persists in the session, so a
resumed session does not need another turn.

Full-history compaction is the default. Set **Native tail tokens** in
`/anthropic-settings` to retain recent messages verbatim, including their signed
thinking. This extension's `keepRecentTokens` setting controls retention.
Pi's separate setting with the same name does not control the native boundary.

### Strict tool limits

Anthropic rejects a request whose strict tools exceed its limits, such as more
than 20 strict tools. Pi then retries the turn once with `strict: "prefer"` tools
non-strict and sends the session's later turns non-strict until Pi restarts. The
extension records only the request Anthropic accepted. Compaction follows Pi.
When the last recorded turn sent those tools non-strict, the summary request does
too. When Anthropic rejects a summary request for the same reason, the extension
retries it once with those tools non-strict. Such sessions compact the full
history even when **Native tail tokens** is set, and a warning says so. Retained
history replays only behind the tools it was answered with, and after a restart
Pi sends the strict tool set first again.

### Tool changes

When the summarized conversation adds or removes tools, Anthropic records their
net effect in the signed summary. A removal there names a tool that Pi no
longer declares after compaction. The extension records that tool's definition
with the summary and declares it again on every later request, and the summary
then removes it. The model is offered exactly Pi's current tools.

### Retaining recent messages

Set `keepRecentTokens` to a positive integer, such as `16000`.
The extension selects an actual earlier Anthropic request as the older range.
It sends only that range for summarization, then replays the signed summary
followed by the unchanged recent messages.

The target uses Pi's approximate message token counts. Opaque thinking is not
accurately measurable with that estimate. Retention rounds up to a safe request
boundary and can exceed the target. A retained range can start with an assistant
response rather than a complete user/assistant exchange.

If no recorded boundary satisfies the target, compaction cancels without a
summary request. Run more Anthropic turns or reduce Native tail tokens.
Existing sessions need an ordinary turn with this extension version to record
a boundary. The extension never silently substitutes full-history compaction.
The only substitution is the case under Strict tool limits, which shows a warning.

Retained history requires unchanged model, system instructions, tools, and
earlier messages. Incompatible changes stop replay before transmission.
Cache-marker movement and equivalent JSON formatting are allowed.
Pending tool calls must finish before compaction. Arbitrary messages cannot be
removed from the middle of retained history.

When thinking is enabled, keep-tail mode explicitly requests
`prefix_mismatch_behavior: "error"` instead of silently dropping invalid
thinking. Turning retention off does not discard a previously retained range.
To change system instructions or tools, first compact the whole conversation
with `keepRecentTokens: 0`, then make the change.
Do this before upgrading Pi if the last compaction kept recent messages.
Runtime upgrades can change prompt text and tool declarations, which can
invalidate retained history even when thinking is off.

Pi records the current prompt and tool declarations on every compaction entry
and leads the compacted context with that snapshot. Models that accept prompt
updates in place, such as Fable 5.1 and Opus 5, keep the original leading
prompt in earlier requests, so a prompt or tool update anywhere in the active
conversation makes the snapshot differ from the request that bound the recent
thinking. Keep-tail compaction then cancels before any summary request. Models
that receive a collapsed prompt can still retain turns made after the update.
Full-history compaction is unaffected.

Pi codemode's `only` mode hides direct tools from turn requests, but the
transcript still declares them. Summary requests leave out every current
transcript tool that the last turn request did not send, as its saved request
template records, so they declare the tools the turns sent. The template lists
the request's `tools` and the tools its messages defined inline, so a tool
added mid-conversation stays declared and the summary request repeats the
turns' messages unchanged. The retained-tail
check uses the tools Pi will send after compaction, so a tool change still
cancels keep-tail compaction before any summary request.

Pi synthesizes effort-control messages around responses from models whose
catalog entry sets `compat.supportsMidConvoEffort`: Fable 5.2, Fable 5.1, Opus 5,
Opus 5.5, Sonnet 5.5, and Haiku 5.5 in Pi 1.10.0. The extension
removes only a verified duplicate boundary instruction that was already
summarized. It preserves every instruction inside the retained range.

### Pi lifecycle

Pi still owns automatic-compaction timing, cancellation, and retry behavior.
Pi also decides whether a session is large enough to compact before invoking
extensions. Very short sessions can return “Nothing to compact.”
The extension does not change Pi's global compaction settings or intercept
`/tree` branch summarization.

Pi continues Anthropic conversations as message threads: after a reply, the next
request sends only the new messages and the server keeps the rest. Pi applies
this after the extension, so the extension still records and compacts complete
requests. Summary requests are always sent complete and read the turns' prompt
cache. Anthropic does not continue a thread over a signed summary, so the
extension sends every turn after a native compaction complete.

Turning native compaction off prevents new native summaries. Existing signed
summaries still replay until another Pi compaction replaces them.

### Models and endpoints

Native compaction serves Anthropic Messages models whose base URL matches a
configured endpoint. The default endpoint is the direct Claude API,
`https://api.anthropic.com`. The provider name does not matter, so a second
`models.json` provider at that URL with its own API key qualifies next to a
Claude subscription login.

The extension has no built-in model list. For a model the endpoint does not
list, it asks the endpoint's Models API before each native compaction. Haiku
4.5, for example, reports no support. A model listed for the endpoint skips that
request. The `endpoints` setting under [Settings](#settings) adds endpoints,
lists models, and turns live checks off.

An endpoint other than Anthropic's must forward the request body, the
`compact-2026-09-04` beta, and the signed block unchanged. OpenRouter drops the
`compaction` field, and OpenCode's managed Claude endpoints drop the beta, so
neither serves native compaction. An OpenCode Console connection to your own
Anthropic key forwards both. It has no Models API, so list its models and turn
live checks off. Models at other base URLs, unlisted models at an endpoint
without live checks, and models the Models API reports as unsupported retain
Pi's ordinary compaction behavior.

The extension wraps the Anthropic Messages requests of Pi's `anthropic`
provider from startup. It wraps another provider when a request uses a model at
a configured endpoint. The wrapper uses Pi's own Anthropic Messages client.
Providers that add their own request handling, such as Pi's `opencode` and
`cloudflare-ai-gateway`, are not supported as endpoints.

**Pi's virtual models are not supported.** Native compaction checks the
selected model, not the model that answers a request. Pi's experimental virtual models, registered with
`pi.registerVirtualModel()`, stay selected while Pi routes each request to a
physical model. With a virtual model selected, `/compact` and automatic
compaction use Pi's ordinary compaction. This holds even when the router sends
every request to a supported Anthropic model. Select that model directly to use
native compaction.

When switching to an unsupported model or provider, Pi's readable summary
remains available as ordinary context. Returning to a supported Anthropic
model restores native replay if that checkpoint is still on the active branch.

Bedrock, Google Cloud, threshold compaction, context editing, and background
compaction are not implemented.

### Failure and cost

The summary input must fit the model's context window. Compact before the
window is exhausted. An already oversized conversation may require selecting
an earlier branch rather than attempting native overflow recovery.

Pending tool calls must have results before compaction. Empty or unsigned
summaries, refusals, timeouts, aborted requests, unsupported responses, and
concurrent session changes leave the original conversation intact.

The summary request repeats the conversation the turns already cached. Pi marks
a request's last message as a cache breakpoint only when it is a user, system,
or tool-result message, so a summary request after a finished response, as with
`/compact` between turns, would read only the cached tools and system prompt.
The extension then marks the response's last text or tool-call block with Pi's
own cache setting, so Anthropic reads the turns' cached prefix. It adds no
breakpoint when Pi sent none or a request already has Anthropic's limit of four.

Anthropic answers a transient compaction failure with HTTP 529
`overloaded_error`, error code `compaction_unavailable`, and documents that the
request should be retried. The extension retries a summary request that fails
with HTTP 529, using Pi's default compaction budget: up to 3 retries after 2,
4, and 8 seconds, or after the server's `retry-after` delay up to 60 seconds.
A warning announces each retry.
The compaction timeout still bounds the whole attempt, and aborting compaction
cancels a pending retry. No other failure is retried. Failure messages name the
HTTP status, Anthropic's error type, and its error code, never the provider's
error text.

Pi reports a cancelled compaction only as "Compaction cancelled". The extension
shows its reason as an error notification and publishes it on the shared
`pi.events` channel `compaction:cancelled` as `{ source: "pi-anthropic-compat",
reason }`. The reason is a complete sentence without provider error text. An
extension that requested the compaction, such as
[`pi-compact-assistant`](https://github.com/2h2d-co/pi-compact-assistant), can
pass it on to the model.

Compaction is billed separately. Accounting uses `usage.iterations`, not the
top-level usage fields, which can be zero on a successful summary request.
Failed summary requests can still incur charges.

The extension stores final request templates, compact request-boundary hashes,
signed summaries, and retained native messages in Pi's existing session file.
It records a template and a boundary hash on every direct Anthropic turn, even
while native compaction is off, so that enabling it later can retain turns that
already happened. It does not store a complete transcript copy for every request.
It never stores authentication headers or logs raw provider error bodies.
Treat session files as private conversation data.

## Prompt order

Pi writes the system message that declares the prompt and the initial tools
when the first agent run starts. A `!` shell command run before the first
prompt is already in the session, so it comes first. Pi's Anthropic provider
then finds no leading prompt. It sends the prompt as a mid-conversation system
message and the complete current tool list in `tools` on every request. A tool
added or removed later, for example by an extension such as
pi-compact-assistant, changes `tools`. That request misses the whole prompt
cache, and Anthropic drops or, in keep-tail mode, rejects the signed thinking
of earlier responses. Keep-tail compaction also cancels in such sessions,
because the turns' prompt and tools differ from the snapshot Pi leads with
after compaction.

The extension moves that system message ahead of the shell output in every
Anthropic request of the session, whether native compaction is on or off. Pi
then sends the prompt in `system`, keeps `tools` fixed, and defines later tools
inline. The session records the move with a `pi-anthropic-compat-prompt-first`
entry, so later requests and summary requests keep the same order.

Sessions that already received a response in the original order keep it until
their next compaction, because moving the prompt would invalidate that
response's thinking. Compaction leads the context with the prompt again.

## Settings

`/anthropic-settings` provides a searchable settings list:

- **Enter** changes the selected value or opens its editor. It never implicitly saves.
- **Space** activates a result or inserts a space when search has focus.
- **Tab / Shift+Tab** move between search, results, and action controls.
- **F1** opens scrollable details, full errors, and the exact save target.
- Edits remain drafts until explicitly applied or saved.
- **Apply to session** applies drafts without writing configuration files and stays open.
- **Ctrl+S** saves and applies changes without closing.
- **Save and close** saves and applies changes, then closes on success.
- **Escape** cancels a field editor or discards unapplied drafts and closes the main menu.
  It does not undo settings already applied to the session.

Search matches labels, configuration keys, and descriptions. Numeric editors
offer presets and custom values across the complete supported range.
**Use inherited value** removes the selected override rather than copying its
current default into the file. Rows show their configuration source.
Pi's remapped selection and cancel keys are respected.

Settings are stored in `~/.pi/agent/pi-anthropic-compat.json`.
`PI_CODING_AGENT_DIR` changes that directory.

```json
{
  "enabled": false,
  "keepRecentTokens": 0,
  "maxSummaryTokens": 4096,
  "timeoutSeconds": 120
}
```

| Setting            | Accepted values            |
| ------------------ | -------------------------- |
| `enabled`          | `true` or `false`          |
| `keepRecentTokens` | Integer from 0 to 200000   |
| `maxSummaryTokens` | Integer from 1024 to 32768 |
| `timeoutSeconds`   | Integer from 10 to 600     |

`summaryInstructions` is a file-only setting. The menu does not show or change
it. Its text replaces the extension's default summary guidance, which asks
for a concise continuation summary. Its accepted values are a nonempty string of
at most 16,000 characters, or `null` for the default. Every summary request
adds the rule against tool calls after it, and `/compact <instructions>` adds
its guidance last. Ask only to select or emphasize conversation content.
Anthropic's native compaction has refused an instruction to state a fact absent
from the conversation, and a refusal cancels the compaction. A change takes
effect when a session starts or reloads.

```json
{
  "summaryInstructions": "Summarize this conversation for the assistant that will continue the work. Keep each ongoing task's wording and priority exactly as the conversation last stated them."
}
```

`endpoints` is a file-only setting. It names the Anthropic Messages endpoints
where native compaction runs, keyed by URL. The built-in value configures the
direct Claude API with live checks:

```json
{
  "endpoints": {
    "https://api.anthropic.com": { "models": [], "liveCheck": true }
  }
}
```

An entry applies to models whose base URL has the same scheme, host, and port
and whose path equals the entry's path or lies below it. The longest matching
path wins. Query and fragment are ignored on both sides. An entry replaces the
inherited entry for the same URL, including the built-in one, and leaves the
others in place. Each entry accepts:

| Field       | Accepted values             | Default |
| ----------- | --------------------------- | ------- |
| `models`    | Array of nonempty model IDs | `[]`    |
| `liveCheck` | `true` or `false`           | `true`  |

A listed model is treated as supporting native compaction without a Models API
request. An unlisted model is checked through the endpoint's Models API when
`liveCheck` is `true`, and uses Pi's ordinary compaction when it is `false`.
This example skips the live check for known Anthropic models and adds an
OpenCode Console connection to an Anthropic key:

```json
{
  "endpoints": {
    "https://api.anthropic.com": {
      "models": ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]
    },
    "https://opencode.ai/inference/custom/<connection-id>/messages": {
      "models": ["claude-opus-5-5", "claude-sonnet-5-5"],
      "liveCheck": false
    }
  }
}
```

That connection serves only `/messages`, and Pi's Anthropic client appends
`/v1/messages` to a base URL. A `models.json` provider for it therefore uses a
base URL that ends in `#`, such as
`https://opencode.ai/inference/custom/<connection-id>/messages#`. The appended
path lands in the fragment, which is not sent. A change to `endpoints` takes
effect when a session starts or reloads.

A trusted project's `.pi/pi-anthropic-compat.json` overrides global values.
The menu saves to that file when it already exists. Otherwise it saves globally.
Untrusted project configuration is ignored. Invalid configuration produces an
error instead of silently enabling native compaction.

Saving changes only edited overrides and preserves unknown keys and inherited
values. The save target stays fixed while the menu is open. Non-conflicting
external edits are preserved; conflicting edits are rejected for review.
Opening or closing without changes does not create a configuration file.
Reopening shows active session values, not freshly read file values. `*` marks
an unapplied draft. `~` marks an active session override or a value that differs
from the saved configuration. Details shows the saved value when it differs.
Ctrl+S also persists changes previously applied only to the session.
Session settings are stored as extension state entries in the Pi session,
outside model context. They survive menu closure, tree navigation, extension
reload, process restart, and switching away and back. Resuming the same session
restores its settings before provider operations. A new session, fork, or clone
has a separate identity and starts from configuration files.
Pi's `--no-session` mode cannot be resumed after exit. Pi also defers creating a
new session file until its first assistant message.

Applying and saving wait for Pi to become idle. Escape cancels a pending operation
without discarding the draft. Failures leave the menu open. If a save reaches disk
but cannot be applied to the session, the menu reports that distinction and
Ctrl+S retries application. Cooperating writers use a `.settings-lock` file.
An interrupted writer can leave a lock that requires review; locks are not
automatically deleted. External editors do not participate in that lock.
Session overrides retain their original conflict checks across menu reopenings.
Conflicting external edits remain protected after reload or restart.

The menu requires TUI mode. File configuration also works in print and RPC
modes. `/compact <instructions>` supplies additional summary guidance after
`summaryInstructions`.

## Development

```sh
mise trust
mise install
mise run init
mise run check
pi -e .
```

Keep extension loading enabled when using Anthropic. In particular, do not
disable an installed system-prompt patcher. Final provider-payload transforms
run before this extension captures system instructions and replays summaries.
Avoid another extension replacing the `anthropic` provider's stream function.

Tests use synthetic responses and real Pi session machinery without network
inference. They cover protocol validation, token accounting, configuration,
the settings menu, automatic/manual compaction, repeated summaries, durable
replay, forks, branch navigation, cancellation, and concurrent session changes.
Retained-history tests cover safe-boundary selection, token targets, thinking,
effort instructions, changed system/tools/content, and cold session resume.
Startup tests run a prompt, another extension's user message, and compaction
while an earlier extension's `session_start` handler still runs. Pi accepts
them in that window, and the extension handles them before its own
`session_start` handler has run.

`npm test` and `npm run test:live` remove an inherited `PI_PACKAGE_DIR` from
their test processes, so in-process tests read the repository Pi's own metadata.
Ordinary `pi` launches are unaffected.

Live tests make billed Fable 5.2, Fable 5.1, Opus 5.5, Sonnet 5.5, and Haiku 5.5 requests
at `low` effort:

```sh
npm run test:live
```

They use your existing Pi Anthropic login, global context instructions, and
global prompt-patcher rules. The patcher itself is the pinned
`pi-system-prompt-patcher` development dependency. The conversations contain
synthetic facts. The SDK tests refuse to run when an inherited
`PI_PACKAGE_DIR` selects another Pi, so run them through `npm run test:live`.

The SDK tests require actual signed thinking for each model, then verify native
keep-tail compaction, unchanged replay, usage, and fact recovery. Two negative controls
must return thinking-prefix errors after deliberate system and history changes.
Low effort can omit thinking on simple tasks, so the fixture includes a
multi-step arithmetic problem. A response without thinking fails the test.
The remaining SDK and CLI tests run on each of the newest models: Fable 5.2, Opus 5.5,
Sonnet 5.5, and Haiku 5.5. Fable 5.1 runs only the retained-thinking test.
One test adds a tool mid-conversation, which Pi sends as an inline tool
definition, compacts the full history, and requires a call to the added tool afterwards.
Its summary request follows a finished response and must read everything the last turn cached.
Three tests run a shell command before the first prompt. A control without
the extension adds a tool after a thinking turn and requires a prompt-cache miss. Sending
that request again with thinking-prefix enforcement must then be rejected. With the extension, the same steps
must read the whole earlier prompt from the cache, enforced replay must succeed, and the
summary request must repeat the turns with the inline tool. A keep-tail test must retain
the signed thinking of the turn after the shell command. The control and the test with the
extension turn off Pi's Anthropic message threads, because enforced replay resends the
complete second request. The other tests keep threads on, as Pi does by default.

The CLI tests use `PI_PACKAGE_ARCHIVE` when supplied and otherwise pack the
extension locally. Each loads the archive through the shipped Pi executable in
RPC mode with an isolated agent directory and runs a turn that
reads the facts with Pi's built-in `read` tool, a native compaction, a
continuation, a restart, and a resumed continuation. Tool declarations and the
tool-call/result pair therefore pass through the summary request and replay.
Fact recall after compaction proves the signed block replayed, because the
extension withholds Pi's summary message once a checkpoint exists. The test
requires the selected Pi to match the repository's Pi development dependency.
`PI_ANTHROPIC_CLI_PATH` selects another `cli.js` to test; the default is the
repository's Pi dependency.
The CLI tests run each of the newest models with full-history and retained-message
compaction, with both past Anthropic's strict tool limit, and once more starting with a
shell command, where retained-message compaction must succeed. Each model also runs
retained-message compaction through a `models.json` provider at a configured endpoint
that lists the model with live checks off. Set `PI_ANTHROPIC_LIVE_ENDPOINT` to that
provider's Pi base URL and `PI_ANTHROPIC_LIVE_ENDPOINT_KEY` to its key. The endpoint
must forward native compaction and serve the newest models. Releases use
`https://api.anthropic.com` with an Anthropic API key. Without both variables those tests
fail.
The default test suite and CI skip live tests.
Every live test reports its measured usage as a test diagnostic, also when it fails: requests
and input, cache-write, cache-read, and output tokens per provider and model, with the cost Pi
records for them. That covers every response, compaction summary, and usage entry in the
test's Pi session, and the enforced replay that Anthropic accepts. The rejected replays and
controls are not billed. Each live test file ends with totals per model and the cost per
provider. Pi prices the requests at its catalog rates. Pi's `anthropic` provider with a Claude
subscription login is not billed per token, so its figure is what the same requests would cost
at API prices.
Anthropic live runs keep normal tools, extensions, capabilities, and resource
loading enabled. Test state and prompt-patcher rules are isolated without
restricting the available tools.

Each CLI subprocess resolves its own package directory, and the SDK tests use
the repository Pi. Both test suites resolve the
global prompt-patcher rules the way the patcher does: the model-specific file
for the model under test wins over the provider file, and relative, absolute,
and `~/` references are all accepted. They copy those rules unchanged into the
isolated agent directory and write isolated patcher settings that point at the
copy. Global configuration remains unchanged.

Rules that rewrite Pi's package directory must use the patcher's
`{piPackageDir}` placeholder rather than a fixed installation path. The
placeholder resolves to the Pi under test, so the same rule matches both your
installed Pi and the repository's Pi dependency. A rule that names a fixed
installation path does not match the repository Pi, and the patcher aborts the
turn.

`npm run test:live` is the complete release validation. `scripts/test-live.ts`
runs the packaged settings tests offline, then the SDK and CLI tests against
the Pi development dependency. Live test files run sequentially to limit
concurrent requests against the same account.
Every live test reports each extension error or warning notice, extension
error, and failed response as a test diagnostic, whether the test passes or
fails. Failed responses show only their stop reason, HTTP status, and error
category, never the provider error text.
Set `PI_PACKAGE_ARCHIVE` to test a prepared archive instead of packing the
working directory. A relative path resolves from the current working
directory, which is the repository root under `npm run test:live`. All CLI runs
use that archive. An empty value, a missing path, a non-file path, or malformed
archive contents fail rather than falling back to a newly packed package.

## Release

The shared release tooling records a package digest in a signed release commit.
The tag workflow verifies that digest, attests the archive, stages it on npm,
and creates the immutable GitHub release for the tag from the same archive and
the version's `CHANGELOG.md` section (`Unreleased` for prereleases).
The npm trusted publisher permits staging only and is restricted to this
repository's `publish.yml` workflow and `npm-publish` environment. Every
release after `0.0.1` stages through that workflow with npm provenance and
requires maintainer approval on npm.

Prepare and push a release:

```sh
mise exec -- npm run release -- X.Y.Z
git push --atomic origin main vX.Y.Z
```

Before signing, the release command runs `npm run test:live` against the exact
archive built from the staged files. Missing live-test prerequisites or a failed
test stop the release before the commit and tag. The post-commit reproducibility
rebuild does not repeat the live tests.

If live validation fails, the generated version changes in `package.json` and
`package-lock.json` remain staged. No release commit or tag is created by that
failed validation. A version-update failure can leave unstaged changes, and a
signing failure leaves the staged version changes without a release commit.
The release command requires a clean worktree, so inspect the remaining changes
before retrying:

```sh
git status --short
git diff -- package.json package-lock.json
git diff --cached -- package.json package-lock.json
```

Undo only the version changes generated by the failed attempt, then stage only
those corrections. Preserve unrelated edits. Verify that `git status --short`
is empty before rerunning the release command. If unrelated work remains,
finish it separately rather than discarding it to retry the release.

After the signed release commit exists, the command still verifies the commit
signature, subject, and digest trailer, rebuilds the package from the committed
tree, and creates and checks the tag. A failure at any of those steps leaves
the local release commit on `main` and, if the tag was already created, the
local tag. Nothing has been pushed. Do not rerun the release command: it
rejects a `HEAD` that differs from `origin/main` and cannot repair the state.
Do not push the commit or tag while signature verification, the reproducibility
check, or tag verification is incomplete.
Inspect read-only first:

```sh
git status --short
git log -1 --show-signature
git tag --points-at HEAD
git diff origin/main..HEAD -- package.json package-lock.json
```

Removing the local release commit or tag changes local refs. Obtain explicit
approval after reviewing the exact refs, the failure, and a recovery path.
Never replace a published tag. Do not automate recovery in the release command.

The `.github/npm-package-files` allowlist defines the complete public package.
Do not publish credentials, test fixtures, session data, or development notes.
Stable versions use `latest`. Prereleases use their prerelease identifier.

## References

- [Anthropic native compaction](https://platform.claude.com/docs/en/build-with-claude/compaction)
- [Anthropic model capabilities](https://platform.claude.com/docs/en/api/beta/models/list)
- [Anthropic preserved-thinking contract](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking#keep-tail-compaction)
