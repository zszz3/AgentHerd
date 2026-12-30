# 06. Security

AgentHerd can approve commands on the user's machine from a phone. A mistake in AgentHerd is
a mistake with the user's shell. This spec lists the rules that keep that power bounded.

## 1. Trust boundaries

| Boundary | Rule |
| --- | --- |
| Chat app → core | Only the owner's id is accepted. Every inbound action names an existing open item; anything else is dropped. |
| Desktop / CLI → core | Unix socket with mode `600` in a directory with mode `700`, or named pipe `\\.\pipe\agentherd-<id>` on Windows. No TCP listener. |
| Device → sync server | Outgoing only; nothing listens on the computer. The server learns device ids, sizes and times, never content. It can delay or drop a message, not read or forge one ([ADR 0131](../adr/0131-the-owner-chooses-the-sync-server.md)). `http:` is accepted only for this computer. An address with `#cert=` reaches only the server with that certificate, checked before anything is sent. |
| Device → device | A message counts only when a device on this device's own list signed it. The server alone cannot add a device to that list, and a device cannot add or remove another without the server's password. The methods that pair, remove or leave are in the local API only: no message reaches them ([ADR 0132](../adr/0132-devices-pair-by-link-and-compared-digits.md)). |
| Agent → core (MCP) | The `agentherd` relay reaches `<home>/run/mcp.sock` (mode `600`; Windows: a named pipe) and must send its task's 32-byte token first; tokens die with the task. No TCP listener ([09-agent-tools.md](09-agent-tools.md)). |
| Core → agent configs | Exporters write only their own block, after a backup; a rule is never widened. |
| Renderer → main → core | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`. The preload exposes typed methods only. |
| Agent commands → rules | Command normalization preserves Windows `\` paths, strips `.exe`/`.cmd`/`.bat`/`.ps1`/`.com` suffixes, escalates on unexpanded `%VAR%` references, unwraps Windows `cmd` / `%COMSPEC%` / `powershell` / `pwsh` shell invocations (including UTF-16LE `-EncodedCommand`, escalating unreadable stdin/malformed wrappers, piped `Remove-Item`, and `{ ... }` blocks mentioning deletes) in mass-delete checks, looks inside the same shells for steps that leave the computer and for the owner's deny rules, and guards Windows downloaders, shells/interpreters (`cmd`, `powershell`, `pwsh`, `cscript`, `wscript`, `mshta`, `iwr`, `irm`, `iex`, `certutil`, `bitsadmin`), credential/registry exports (`cmdkey`, `vaultcmd`, `reg`), elevation (`runas`, `gsudo`, `Start-Process -Verb RunAs`), and recursive deletes (`rd`, `del`, `erase`, `Remove-Item`). |
| Herder model → decisions | Model output is data. It is parsed against a schema; on a parse error the item is escalated. The guard list runs before any model. |
| Agent content → Herder prompt | Agent output (commands, files, transcripts) is untrusted. It is quoted as data in prompts and can never change rules or mode. |
| Task-copy Git push → remote | The policy applies to detected ACP Git push requests for the entire task-copy session, regardless of the command's directory. The original push is denied. AgentHerd can publish only from inside the copy through this approval, using a clean commit without the owner's uncommitted files, ignored local settings or snapshot history ([ADR 0111](../adr/0111-a-task-push-publishes-a-clean-branch.md)). The policy does not isolate filesystem access. |

### Mailbox scripts and readers

A script preview executes with the owner's privileges. Only an owner turn or the local
owner's setup flow may request it. Before preview or recurring work, run the guard check
and ask the owner through an existing decision channel. A guard hit permits only a single
owner-confirmed execution. A denial, unanswered card or stale decision grants nothing.
These cards cannot be approved from the chat when they are local, nor from another device, which
never sees them. A preview never authorizes the recurring job.

The host readers use a fixed URL without redirects or a direct absolute directory.
Windows may expand a short name or change the case of a path. When the spelling changes,
check the original directory or script and its parents for symbolic links and junctions.
Prefer them to arbitrary commands. A command is **not sandboxed**. A recurring approval
covers the command, directory, platform, interval and action. For recognized literal
script arguments the file is checked for changes. Shell expressions and transitive
dependencies cannot be fully inspected. A changed or unreadable pinned file requires a
new review. Pausing revokes future execution. Results from a superseded revision are
discarded. Already running commands can still have effects. See
[ADR 0133](../adr/0133-mailbox-checks-and-receipts.md).

## 2. Secrets

- App Secret, model keys and the owner's Composio API key (`composio`, 09-agent-tools §3) live in
  `<home>/secrets.json`, mode 600 inside the mode 700 `~/.agentherd` (on Windows, user-profile
  NTFS ACLs), held by the host process;
  the UI can replace or remove a key but never read it back. The Composio key goes only to
  Composio: never to an agent, the Herder, a card or the audit log. The guard list keeps the
  Herder from starting a task in the home; agent requests are not checked against the
  built-in guard list (ADR 0029), so the home's file permissions are what keep other accounts
  out. A home moved with `AGENTHERD_HOME` needs the same permissions (02-architecture §5). 更改 on the
  settings page sets them on the new folder and refuses a disk that cannot keep them (ADR 0134).
- Another device hears about the tasks on this computer only while the owner's switch for it is on.
  The switch is off by default and only the local API changes it; no message can. What is sent is
  redacted first (02 §8).
- With that switch on, the device can also give this computer work and answer the approvals of its
  tasks, one at a time (ADR 0137). Guard list and rules are those of any task, and no step is allowed
  beforehand. An answer counts only for the text the owner saw. What must be allowed in the chat
  channel cannot be allowed from a device, only refused. Who holds such a device unlocked can have
  code run here, also what the guard list stopped, until the owner removes it or turns the switch
  off. Each upgrade that let the switch do more turned every switch off, so the owner decides again.
- One exception is being built and is not in a release before a security review by someone other than its
  author ([ADR 0138](../adr/0138-sensitive-approvals-are-signed-on-the-phones-screen.md), proposed): a
  phone may allow one write to 企业微信 or 钉钉 with a signature. The key is not the device key. It is in
  the phone's secure hardware, needs a fingerprint or the screen lock each time, and is saved here only
  after the owner compared six digits. The signature covers the whole text shown, this computer, the
  phone, the approval and a request that is good for 5 minutes and one try. Before anything runs,
  AgentHerd looks again at both switches, the time, the signature, the login and the deny rules, and
  saves the decision. Anything that does not fit means that nothing runs. Three bad signatures in 10
  minutes, removing the phone or turning a switch off delete the key.
- This device's keys and the herd key are in `secrets.json` under `devices` (ADR 0132). The sync
  server's password is typed to make the herd, for each new device and for each removal; no computer
  keeps it and the server keeps only a salted hash. Five wrong tries make it wait, up to an hour. A pairing link holds a secret
  that works once, for 10 minutes; nobody gets in with it until the owner has compared six digits.
  Removing a device changes the herd key: it keeps what it had and cannot read what comes after.
- Logs, `herd.db`, cards and model prompts are passed through a redaction step: known secret
  formats (API keys, tokens, private keys) and values of variables whose names contain
  `KEY`, `TOKEN`, `SECRET` or `PASSWORD` are replaced with `«redacted»`.
- A card never shows full file contents. It shows the command, the path, and at most 20
  lines of diff.

## 3. Failure behavior

- Timeout, invalid model output, Herder crash: the item is escalated to the owner. AgentHerd
  never answers "allow" because of an error.
- Core stops: its ACP agent processes stop with it. Sessions that support `session/load` or
  `resume` can be reopened. Terminal sessions are not affected.
- Channel disconnected: items stay in the inbox and are sent when the channel reconnects.
- Sync server unreachable: each computer works on alone, and what it has to say waits.
- Agent configs are only written by an explicit export in the desktop app, with a backup and a
  one-click removal.

## 4. What is logged

Every decision with its source, reason, the matching rule or precedents, and the owner
action. This audit log is local and can be exported. It is never uploaded.

## 5. Out of scope

AgentHerd does not defend against an attacker who already runs code as the user. It does
not replace the agent's own sandbox.
