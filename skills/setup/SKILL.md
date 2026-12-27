---
name: setup
description: Set up marple on this machine, or check how it's doing - hook health, transcript retention, importing past sessions (optionally with agent interviews), connecting remote machines like Coder, and an overview of the recorded history per project and machine. Use right after installing marple, when adding a machine, or when the user asks what marple has recorded, marple status, or whether marple is working.
---

# Marple setup

Gets marple from "plugin installed" to "history imported, hook working, remotes syncing", and on any later run shows what's recorded. It's safe to run again: skip every step that's already fine, and change nothing the user hasn't agreed to.

## Setup

- **Plugin root:** two directories above this skill's base directory. Call it `$M` (for example `M="<base dir>/../.."`).
- **Node:** needs ≥ 22.18. If `node` isn't on PATH, try `~/.nvm/versions/node/*/bin/node`, `~/.local/share/fnm/aliases/default/bin/node` or `/opt/homebrew/bin/node`. If there's none, tell the user to install Node 22.18 or newer, and stop.

## Steps

1. **Status.** Run:
   ```bash
   node "$M/src/status.ts"
   ```
   Show a short health table, one line each: node, hook, retention, transcripts to import, remotes. Use ✓ and ✗, and keep the numbers from the JSON. Never recompute them.

2. **Hook.**
   - `hook.last_hook_record` is null: if marple was just installed, that's expected. Recording starts when a session ends, starting with this one. Otherwise, check that the plugin is enabled (`claude plugin list`).
   - `hook.node_not_found.count > 0`: the hook ran but couldn't find node. Show the time of the last failure and the places the hook looks (the list in Setup above). The fix is a node in one of them, or on the PATH that Claude Code starts with.
   - `hook.pending_inputs > 0`: step 4 retries them.

3. **Retention.** If `retention.ok` is false:
   - Explain: Claude Code deletes transcripts older than `cleanupPeriodDays` (30 when unset). Records survive, but deep dives and interviews need the transcript.
   - Estimate a year of transcripts from `transcripts.bytes` and the `oldest` → `newest` span, and tell the user the size.
   - Ask whether to set `cleanupPeriodDays` to 365 in `~/.claude/settings.json`. Only on a yes, set that one key and keep every other key:
     ```bash
     node -e 'const f=require("os").homedir()+"/.claude/settings.json",fs=require("fs");const s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};s.cleanupPeriodDays=365;fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n")'
     ```

4. **Import past sessions.** If `transcripts.new + stale + needs_summary > 0`. `transcripts.active` counts sessions still running, this one included. They aren't work to do: the hook imports each one when it ends, so never run the import for them alone.
   - Tell the user how many sessions will be imported, and the token estimate (`summary_tokens_estimate`, small Haiku calls). It takes about 2 minutes per 100 sessions.
   - Run it, without `--quiet`, so progress shows:
     ```bash
     node "$M/src/extract.ts" --all
     ```
   - Then ask whether to also **interview** past sessions. Explain that an interview resumes a copy of each old session and asks the agent for a retro: blockers, the one fix, missing knowledge, repeated rules and access issues. It's the only way to see wrong approaches and rework, but the answers are uncalibrated, and each interview re-reads the session's whole context.
     If the user says yes, run the dry run, and show the session count and the token estimate:
     ```bash
     node "$M/src/extract.ts" --all --interview [--since D] [--project P] [--min-agent-min 10] [--max N]
     ```
     Add `--yes` only after the user confirms that estimate.

5. **Remote machines.** Ask whether agents also run on other machines, such as a Coder workspace. For each machine the user names:
   1. **Get the command prefix** that runs a shell there, for example `~/.coderplex/bin/coder ssh <user>/<workspace> --`. Call it `<exec>`.
   2. **Test it, and check for the plugin.** Always send remote scripts over stdin with `bash -l -s`, because ssh-style prefixes drop the quoting of `bash -c '…'`:
      ```bash
      <exec> bash -l -s <<'EOF'
      command -v claude node
      claude plugin list 2>&1 | grep -A3 marple
      EOF
      ```
   3. **If marple isn't installed there,** tell the user plainly: *"I'll install the marple plugin on <machine> by running these two commands there"*, and show them:
      ```bash
      claude plugin marketplace add yoavaa/marple
      claude plugin install marple@marple
      ```
      Run them through `<exec> bash -l -s` only after a yes. If `claude` isn't on that machine's PATH, stop and tell the user.
   4. **Add the remote** to `~/.marple/config.json` as `{"remotes": [{"name": "<short-name>", "exec": "<exec>"}]}`. Keep the existing keys and remotes.
   5. **Pull its history:**
      ```bash
      node "$M/src/sync.ts" --remote <short-name> --backfill
      ```
      The backfill runs on the remote, so its summaries use that machine's Claude login. Report the `pulled` count, or the error.

6. **Overview.** Run `status.ts` again and show:
   - sessions per project × environment (`records.by_project_env`)
   - the date range, and the synced counts per remote
   - any warnings that remain

   End with: *"Run `/marple:report` to see KPIs, papercuts and villains."*

## When nothing needs doing

On a re-run where everything is fine, skip straight to step 6 after the health table. Don't ask the retention, interview or remote questions again unless the user asks.
