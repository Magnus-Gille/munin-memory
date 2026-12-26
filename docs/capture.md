# Automatic capture (draft, off by default)

`munin-capture` is a Claude Code hook that stores the messages you type as Munin
logs. It exists because agents forget to log decisions: in a small check on
2026-12-26, 24 of 45 owner decisions were missing from Munin (MUNIN-487).

It reverses an earlier decision not to store session text, so it does nothing
until the owner has approved it, `MUNIN_CAPTURE=on` is set and the hook is
installed. Nothing in this repository installs it.

## What is stored

- Only your own message, up to 2,000 characters. Never replies, tool results,
  or whole sessions.
- As a log in `captures/<repository>`, never as a status. The name comes from
  the Git remote, or `captures/general` when there is none. Nobody picks it.
- As `client-confidential`, so cloud sessions without that clearance cannot read
  it. No model reads, summarizes, or sorts the text on the way in.
- Once per session, even if the same message is sent again.

## What is skipped

- Cloud sessions, Remote Control sessions, `claude -p`, SDK runs, subagents, and
  any entry point the hook does not recognize.
- Every message that contains something that looks like a secret, including
  inside pasted text.
- Commands, machine-generated notifications, and messages under 15 characters.
- Directories in `MUNIN_CAPTURE_EXCLUDE_DIRS`, separated by `:` (`;` on Windows).
- Pasted text that Claude Code has marked, and code blocks. The rest of the
  message is kept.

## Trying it without storing anything

```bash
npm run build
echo '{"hook_event_name":"UserPromptSubmit","session_id":"s","cwd":"'"$PWD"'","prompt":"We merge after review."}' \
  | MUNIN_CAPTURE=on CLAUDE_CODE_ENTRYPOINT=cli node dist/capture-cli.js --dry-run
```

## Installing it, once approved

The hook reads the same `MUNIN_REMOTE_URL` and `MUNIN_CREDENTIALS_FILE` as the
bridge. The URL must use HTTPS or point at this computer.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "MUNIN_CAPTURE=on MUNIN_REMOTE_URL=https://munin.example.com/mcp MUNIN_CREDENTIALS_FILE=~/.config/munin/credentials.json node /path/to/munin-memory/dist/capture-cli.js",
            "async": true,
            "timeout": 30
          }
        ]
      }
    ]
  }
}
```

It never blocks a message and prints nothing that Claude would read. If Munin
cannot be reached, the message is lost and there is no retry queue.

## Known limits

- Claude Code runs the hook for scheduled tasks too, and its input does not say
  so. A `/loop` prompt is therefore stored, but only once per session.
- Pasted text that Claude Code has not marked is stored as if you wrote it.
- The accepted entry points (`cli`, `claude-desktop`, `claude-vscode`) come from
  an undocumented environment variable. A renamed one stops capture silently.
- Short answers such as "yes" are lost, because the question is not stored.
- Captured messages show up in searches from sessions that may read them.
