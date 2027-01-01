# Claude Code

A native model provider for Pi Roam. Pick **Claude Code (local)** in Roam to
send requests through `claude -p`. Roam owns the conversation and executes its
own tools. The Claude Code subprocess has its built-in tools disabled and sees
only an inert MCP inventory ([launch arguments](src/claude-cli.ts#L1322-L1349),
[Roam round-trip test](test/roam.test.ts#L98-L107)). The provider uses the host's
Claude Code login; it doesn't store the account's credential in Roam
([provider configuration](server.ts#L105-L128)).

It also uses `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` from the server
environment or, when unset there, from Claude Code's user `settings.json`, and
sends requests to that endpoint. An HTTP endpoint is allowed, but the token and
conversation then travel unencrypted. Anyone with **Use** access to the provider
goes through that endpoint with your token.

## Try it on an isolated Pi

1. On the Pi host, run [`scripts/check-pilot.sh --check`](scripts/check-pilot.sh).
   The pilot was built with Pi Roam 1.10.0, Node 26.15.1 and Claude Code 2.1.357.
   The plugin looks for `claude` on `PATH`, then `~/.local/bin/claude` on Unix.
   Set `PI_CLAUDE_CODE_COMMAND` in the server environment to use a different
   executable ([lookup](src/claude-cli.ts#L85-L87),
   [fallback](src/claude-cli.ts#L129-L139)).
2. As the OS user running Pi Roam, run `claude auth login` and complete Claude
   Code's browser sign-in. If you set `PI_CLAUDE_CODE_CONFIG_DIR` for the server,
   use the same path as `CLAUDE_CONFIG_DIR` when logging in. If a request says
   the OAuth session expired even though `claude auth status` says logged in,
   sign in again on the host ([config handling](src/claude-cli.ts#L156-L168),
   [login check](server.ts#L107-L113)).
3. In a **separate Pi data directory**, install this checkout as a folder
   source (`pi-roam plugin install /absolute/path/to/claude-code-roam --dir /absolute/path/to/pilot-data`;
   see `pi-roam --help`). As the Pi owner, add **Claude Code (local)** in a
   private session or workspace, not Global on a shared Pi. Anyone who gets
   **Use** access to the provider can spend the host account's quota
   ([creation gate](server.ts#L107-L113), [UI notice](web.tsx#L7-L12)).
4. In that session, select a model from **Claude Code (local)** in the model
   picker and send `Reply with exactly ROAM_OK.` Use a Haiku model for
   the initial smoke test. The models are the ones Claude Code offers the
   account, checked every four hours and by **Refresh models** in the provider's
   settings; a built-in list is shown until the first check succeeds. Roam keeps
   the prompt cache warm by default, which uses quota; turn off **Keep cache
   warm** in the same settings to stop it ([provider settings](server.ts#L46-L104)).

Anthropic determines whether requests count against plan limits or usage
credits. By default the plugin stops when it detects usage-credit billing;
that cannot undo a charge already incurred. Set your usage controls on the
Claude account if you want to prevent overage
([billing handling](src/billing.ts#L21-L57)). An error that mentions usage
credits, extra usage, a spend limit or a credit balance, or says "insufficient
balance", "insufficient funds", "credits are exhausted", "add credits" or "budget
exceeded", isn't retried: the turn stops and waits for you. So does a usage limit
that only offers usage credits. This goes by the words of the error, so one that
only names a model or path with these words stops too, and one worded otherwise
may still be retried.

## Limits

- If a turn is aborted, or its stream drops, before a tool call has ended, the
  message shows that call with empty arguments (`{}`). The tool doesn't run.
- If a session's worker is killed with SIGKILL, its `pi-roam-claude-*` folder
  stays in the temporary directory, with the system prompt, the tool list and
  the request settings in it. Delete it by hand.
- A `claude` process that doesn't end when it is killed is waited for 2 seconds,
  then left behind. While four or more such processes of one session still run,
  that session starts no more, and the error names them.

## Tests

With the matching Pi Roam package available in `node_modules` (for the 1.10.0
pilot, use the host's installed Roam package), run `npm test`. The integration
fixture tests provider dispatch, streamed text, Roam-side tool execution and
result replay, and child termination on cancellation. It doesn't sign in or
contact Anthropic ([test script](package.json#L15-L17),
[fixture](test/fixtures/claude.mjs)).

Transport adapted from [pi-claude-code](https://github.com/minhtri2710/pi-claude-code/tree/1011bac7db81ebacb614dfeb720608f1f5909edd)
under the [MIT license](LICENSE). The original Pi CLI extension is unchanged.
