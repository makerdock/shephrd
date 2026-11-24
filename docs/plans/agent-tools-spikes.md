# Agent tools: Codex and Devin spikes

Answers to the Agent tools plan's **V3** (Codex) and the **Devin per-launch MCP** question (T9), for #131 (parent #127).
Checked on 2026-11-24 against the CLIs installed on the dev machine: **codex-cli 0.160.0** and **devin 3000.14.30821**.

How it was checked: `--help` output, plus three read-only commands that print what the CLI resolved and change nothing:
`codex debug prompt-input` (prints the model-visible prompt as JSON), `codex mcp list --json` (printed only through `jq`
to `{name, enabled}`, so no command, env or URL was shown), and `devin skills paths`. No config file was edited, no
`mcp enable/disable/add` ran, and no agent session was started.

## Summary

| Question | Answer | Confidence |
|---|---|---|
| Does Codex 0.160 read `~/.agents/skills`? | **Yes.** It is a user skill root next to `~/.codex/skills` | Observed |
| Does `codex -c mcp_servers.<n>.enabled=false` work on the TUI? | **Yes, for a server that is configured.** The TUI takes the same `-c` overrides, and Codex's config loader applies this one. **It is a hard error for a name that isn't configured** | Override observed through the shared loader. TUI inferred from `--help`, since no session was started |
| Does Devin take a per-launch MCP config file? | **No.** `--config <PATH>` replaces `~/.config/devin/config.json`, and nothing in `--help` says MCP servers can live there. MCP servers come from three `mcp_config` scopes, one of them per project and gitignored | From `--help` |

## V3a: Codex reads `~/.agents/skills`

`codex --help` doesn't say where skills come from. `codex debug prompt-input` renders the prompt a new session would
get, and its skills section lists the roots:

```
### Skill roots
- `r0` = `~/.codex/skills`
- `r1` = `~/.agents/skills`
- `r2` = `~/.codex/skills/.system`
- `r3` = `~/.codex/plugins/cache/openai-bundled`
...
```

84 of the listed skills point into `r1`, so they come from `~/.agents/skills`. That folder holds 92 entries, and the
gap is presumably names that `~/.codex/skills` also has. `codex features list` shows `skill_search stable true` and
`skip_host_skill_discovery under development false`. Host skill discovery is therefore on by default.

**What this means:** linking `~/.claude/skills/*` into `~/.agents/skills` (`server/src/capabilities/skills-link.ts`)
gives those skills to Codex **and** Devin at once. A skill that already exists in `~/.codex/skills` keeps that copy.

## V3b: `-c mcp_servers.<n>.enabled=false`

`codex --help`: *"If no subcommand is specified, options will be forwarded to the interactive CLI"*, and the
top-level options include `-c, --config <key=value>  Override a configuration value that would otherwise be loaded from
~/.codex/config.toml. Use a dotted path (foo.bar.baz)…`. `codex mcp list`, `codex debug` and `codex features` accept
the same flag, so `-c` is the shared config-loader override and not a separate app-server feature.

The override takes effect (output filtered to names):

```
$ codex mcp list --json | jq -c '[.[]|{name,enabled}]'
[{"name":"apify","enabled":true},…,{"name":"linear","enabled":true},…,{"name":"railway","enabled":true},…]

$ codex mcp list --json -c mcp_servers.railway.enabled=false | jq -c '[.[]|select(.name=="railway" or .name=="linear")|{name,enabled}]'
[{"name":"linear","enabled":true},{"name":"railway","enabled":false}]
```

**Gotcha: an override for a server that isn't configured fails the launch.** The dotted path creates a half-defined
server:

```
$ codex mcp list --json -c mcp_servers.nosuch.enabled=false
Error: failed to load bootstrap configuration
Caused by:
    invalid transport
    in `mcp_servers.nosuch`
```

**What this means:** a Codex Session can take one `-c mcp_servers.<name>.enabled=false` per denied server. Each name
must come from the inventory (`codex mcp list --json`) at launch time and never straight from the policy's `deny` list.
Otherwise a stale name in a Workspace's policy, such as a server the user has since removed, stops Codex from
starting. What wasn't checked: the TUI's own `/mcp` view after a launch with the override, because that needs a
session.

## Devin: no per-launch MCP config file

`devin --help`:

```
--config <PATH>
    Configuration file path
    Override the default user config file (~/.config/devin/config.json).
```

That flag swaps `config.json` (permission mode, model, verbosity and so on). MCP servers are kept in a separate file,
and `devin mcp add --help` / `devin mcp disable --help` list its scopes:

```
-s, --scope <SCOPE>
    - local:   Local project config, not committed (.devin/mcp_config.local.json)
    - project: Project-level config (.devin/mcp_config.json)
    - user:    User-level config (~/.config/devin/mcp_config.json)
    [default: local]
```

No flag or env var in `--help` points a launch at another `mcp_config` file. One correction to the plan: `devin mcp
disable` is **not** global, because it defaults to `--scope local`, which is per project. `--help` doesn't say whether
`config.json` passed through `--config` may also hold `mcpServers`. Finding out would need a launch.

Skills (`devin skills paths`):

```
User skills (global):
  ~/.config/devin/skills/<skill-name>/SKILL.md
  ~/.config/cognition/skills/<skill-name>/SKILL.md
  ~/.agents/skills/<skill-name>/SKILL.md
Project skills:
  .devin/skills/<skill-name>/SKILL.md
  .cognition/skills/<skill-name>/SKILL.md
  .agents/skills/<skill-name>/SKILL.md
```

**What this means for enforcement:** no per-launch file exists. The nearest lever is the **local** scope. A Session
runs in its own worktree, so Shephrd could write `<worktree>/.devin/mcp_config.local.json` before launch, either
through `devin mcp disable <name> --scope local` run in that worktree or by writing the file itself. That file is
uncommitted by design and is scoped to that one Session's folder. Two open questions should be settled before this is
built:
1. Does a local-scope `disable` override a server defined at user scope? `--help` doesn't say.
2. A Session that runs in the repo root rather than a worktree would write into the user's checkout.

Until then, Devin stays at "inventory and drift warnings", as the plan says. Devin already reads `~/.agents/skills`, so
the skills link covers Devin's skills without any Devin-specific work.
