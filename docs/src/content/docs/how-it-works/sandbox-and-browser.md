---
title: Sandbox and browser isolation
description: How Nod's workspace and browser containers are locked down, what each part can reach, and where the limits are.
sidebar:
  order: 4
---

This page explains how Nod isolates the commands it runs and the websites it visits, and what each part of the system can and can't reach.

The short version: commands run as an unprivileged user in a workspace container. The browser runs in a separate container. Provider keys and the owner access key stay in the server process.

## Trust boundaries

```mermaid
flowchart LR
  server[Nod server<br/>provider keys · Vault]:::accent
  subgraph workspace[Workspace container]
    sandbox[Sandbox user<br/>runs Pi commands]
    cli[One user per CLI<br/>one CLI token each]
  end
  browser[Browser container<br/>Chromium · profiles]:::muted
  net([Internet])
  server -- supervised commands --> sandbox
  server -- sealed CLI run --> cli
  server -- stdin bridge --> browser
  sandbox --> net
  cli --> net
  browser --> net
```

## What each part can and can't reach

|                       | Server                           | Sandbox user              | Connected CLI user        | Browser container                                |
| --------------------- | -------------------------------- | ------------------------- | ------------------------- | ------------------------------------------------ |
| Provider keys         | Yes                              | No                        | No                        | No                                               |
| Owner access key      | Yes                              | No                        | No                        | No                                               |
| Vault values          | Yes                              | No                        | No                        | Only a value the server enters in a page         |
| A connected CLI token | Yes                              | No                        | Its own token only        | No                                               |
| Docker control        | Local socket or restricted proxy | No                        | No                        | No                                               |
| Workspace files       | Through a guarded reader         | Yes                       | Files passed as arguments | No shared mounts                                 |
| Browser profiles      | Through the bridge               | No                        | No                        | Yes                                              |
| Internet              | Yes                              | Yes, see the limits below | Yes, with the same limits | Public addresses only, signed-in pages included. |

## The workspace container

Pi's native tools (`read`, `bash`, `edit` and `write`) run inside the workspace through `WorkspaceSession.exec`. Each thread works in `/workspace/<thread ID>`. A source install mounts `NOD_DATA_ROOT/workspaces`; self-hosted and desktop runtimes use a persistent workspace volume. `/home/node` is a separate volume, so tools Pi installs persist.

The tools use the thread's Linux workspace path on every host, including Windows. The runtime converts Windows file paths before it sends file operations to the container.

- Commands run as the unprivileged `node` user, without sudo.
- A [bot](/use/bots/)'s commands run as its own Linux user, a number Nod gives it when it's created and never reuses, with `bots/<bot ID>` as its working directory and `bots/<bot ID>/.home` as its home. Its path holds only its own and system tools, not `/home/node`. `team` and `bots` are sticky folders, so no other bot can change, rename or delete a bot's note or folder. Before a bot's first command, the bot's own user checks who owns its note and folder. Nod moves aside one that another user created, and refuses the command if the bot still doesn't own them. Everyone can read them. Removing a bot stops every process its user runs and deletes its note. On a Mac source install, the workspace is a host folder where Docker doesn't enforce these permissions; the desktop app and self-hosted servers use a volume that does.
- Bash gets no host environment. It sets the owner's `TZ` when known.
- No workspace file is loaded as instructions.

Both the workspace and browser containers drop all capabilities, set `no-new-privileges` and have these limits:

| Container | Source install (`compose.yaml`)                            | Local desktop runtime                                                                                                     | Self-hosted server defaults                                |
| --------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Workspace | 8 GB memory, up to 4 CPUs, 4,096 processes                 | 2 GB memory (1 GB on 8 GB or less), 2 CPUs, 1,024 processes                                                               | 2 GB memory, no CPU limit, 512 processes                   |
| Browser   | 8 GB memory, up to 6 CPUs, 4,096 processes, read-only root | 2 GB memory (1.5 GB on 8 GB or less, or 1 GB when the VM has no compressed memory), 2 CPUs, 768 processes, read-only root | 3 GB memory, no CPU limit, 1,024 processes, read-only root |

If the desktop container engine has only one CPU, Nod sets the limit to one CPU for each container.

For source installs, `pnpm start` uses the Docker daemon's CPU count when it is lower than these caps. It also respects lower `NOD_WORKSPACE_CPUS` and `NOD_BROWSER_CPUS` values from the shell or `.env`. Direct Compose commands keep the listed defaults; set those variables when using a smaller Docker VM.

The self-hosted server reaches Docker through a restricted proxy for its workspace and browser containers. The proxy checks the complete start request, even when the Docker client sends it in parts. It then passes the command stream through a raw connection so the HTTP time limits do not stop a long command. Its Compose configuration allows separate memory limits through `NOD_WORKSPACE_MEMORY` and `NOD_BROWSER_MEMORY`.

## Command permission

Every model-issued Bash command passes the same Trust checker as app and browser actions. The runtime supplies the exact command, its actual folder and its effective time limit, including for delegates and nested calls. It waits behind an earlier app confirmation and checks Stop and application shutdown again before dispatch. The same cancellation signal reaches the command process. A failed check or a command that needs confirmation is refused. No pending shell approval is saved. A command that is allowed still passes the current turn and owner-request checks before it runs.

The checker cannot read a script from its filename. After a Trust refusal confirms that the command did not run, the model can inspect the program. It can put the full program text in a new checked command only if it contains no secrets or private data. Command records keep a redacted prefix of up to 4,000 characters. The program must not depend on its file name, path, shebang or resources relative to that file. The interpreter, flags, folder, inputs and outputs must stay the same. If the text form can change the effects, the model must not run it. All permission checks apply again. The checker must see the program text itself; command substitution keeps it hidden. A here-document must use a quoted delimiter that is not a complete line of the program.

Generated file helpers and command wrappers use an absolute shell and a fixed path of system programs. Python helpers run `/usr/bin/python3 -I`, so workspace modules and user startup files cannot replace them. Only the checked model command receives the normal path for installed tools. File reads, output capture and cleanup stay in the helper environment.

Successful commands record the Trust basis in Usage. The action target contains no command text or file content. Existing command records keep their separate redaction rules below.

The checker is a model and can make mistakes. Mutable scripts, imports and program settings can have indirect effects. This check does not inspect each network connection or prevent all data transfer. Public internet access remains available.

## The command supervisor

Every command goes through a small supervisor inside the container, in [`src/providers/docker/command.ts`](https://github.com/n8n-io/nod/blob/main/src/providers/docker/command.ts).

- It owns the command's session and signals every process in it, even ones that left the process group.
- A command also ends the processes it detached, when the command itself ends, so work it left behind never outlives it. Stop ends the whole tree the same way, and escalates to `SIGKILL` for a process that ignores the first signal.
- It enforces the timeout: 59 minutes for `bash` by default. The model can ask for longer. It also enforces an output limit. A command stopped at either limit fails with an error that names the limit and its value, such as "Workspace command output passed its 16 MB limit."
- It tells the server it's ready before the server sends the command. If Docker or the connection fails before then, the command never ran: it fails on its own with the reason, and other commands and the workspace aren't affected. The supervisor also refuses a request it can't read before running anything.
- It acknowledges when the command ends. If that acknowledgement is lost, the command fails as uncertain with the specific reason, such as the command stream closing early, and never runs again. The server cancels the other running commands, and new commands wait. From `/var/tmp`, a folder the command can't remove, a check then stops every process owned by the command's Linux user, `node` or the connected CLI's own user, including background processes earlier commands started. It spares only the container's init process, the check's own chain of parent processes, and, when init is `docker-init` or `tini`, the container's main process: the earliest started child of init. The check waits for the private computer to be ready. If the connection to Docker fails during this check, Nod can repeat the process check for up to 15 seconds. It never repeats the command. When the check confirms none remain, the workspace reopens. When it can't prove that, for example because it can't read a running process's owner or parent or the runtime is still down, the server fences the workspace with the reason. No command runs while it's fenced. The next command first runs the check again, and runs only if the check passes, so the workspace recovers without restarting Nod.

## Command output

Up to 1 MiB of output reaches Pi. Pi shows the model the tail, and codemode scripts get the whole output and the exit code. Larger output keeps its first and last 512 KiB and names the complete log in the workspace.

For the task's command view, the runtime also saves each `bash` command. It saves the exit code when available and up to the last 16,000 characters of the redacted command output. It removes known secrets and secret-shaped text from the full output before taking the tail, and records nothing when no command redactor is set. The record sits on the call's `tool_start` and `tool_complete` or `tool_failed` rows in `turn_events`, and the owner's task and Usage routes read it. Usage lists each recorded command once and loads its output on request. The CSV export includes the command, exit code, status and saved output. These records remain in the local database until all data is removed. See [Watch Nod's commands](/use/workspace/#watch-nods-commands).

Pi writes truncated output, codemode files and images, and extracted web PDFs to the server's temp folder. The runtime moves each file into the workspace's `.nod/outputs` folder and rewrites its path before the result is recorded. Automatic expiry of `.nod/outputs` is off by default (`Never`); owners can set **Saved tool outputs** to `Never`, `7 days`, `30 days`, or `90 days` in **Settings → Privacy & data** to automatically expire older raw tool outputs without affecting conversations or memory. If a chat's session file can't be read, Nod deletes nothing and tries again six hours later, because that chat may still need its outputs. See [`src/providers/pi/sandbox.ts`](https://github.com/n8n-io/nod/blob/main/src/providers/pi/sandbox.ts).

## Connected CLIs

Each connected CLI runs as its own Linux user, derived from its path ID, in group `nod-connected`. Before each run, the supervisor installs the CLI's declared source into `/var/tmp/nod-cli-<path id>`, a folder only that user can open, if it's missing. It refuses an install folder or executable that another user can write, and refuses to run if another CLI's install belongs to the same user. So one CLI can't change another's install or read its token.

The CLI then runs with an environment built from scratch: a fixed `PATH`, a private temporary `HOME` and `XDG_CONFIG_HOME`, `LANG` and the connection's credential variables. Nothing comes from the sandbox user's files or environment, so a program the model plants never receives the token. See [MCP, APIs and CLIs](/connect/mcp-api-cli/).

## The browser container

The browser is a separate trusted container. It doesn't share mounts or a network namespace with the workspace. The server drives Vercel Labs [agent-browser](https://github.com/vercel-labs/agent-browser) over a persistent multiplexed stdin bridge to a private Unix socket.

| Setting    | Value                                                                   |
| ---------- | ----------------------------------------------------------------------- |
| Display    | One headed Chromium on a private 1920x1080 virtual display              |
| Viewport   | 1440x900, with Noto fonts and software WebGL                            |
| Time zone  | The owner's saved IANA time zone, or UTC when unknown or invalid        |
| Language   | The owner's formatting locale, such as en-GB, sent as `Accept-Language` |
| HTTP cache | Under `/tmp`, outside the owner's profile                               |

The browser proxy checks all the addresses for a website. It blocks the connection if any address is private or reserved. If one public address does not respond, the proxy can connect to another address from the same lookup. It sends the request only once.

If navigation fails, Nod checks that the tab shows the requested address before it reads a partial page. For known network errors, Nod reports the Chromium error code and omits the address from the error.

### One browser, a tab per session

Nod runs one Chromium for the owner, with one profile that keeps cookies, logins and carts. Sessions share it, so two sessions on one website share its sign-in and cart. The chat, each task, each scheduled or background run and each subagent get their own window in that browser, so every session's page stays painted for screenshots and the live view. Each session has its own agent-browser session, attached to the browser over the DevTools protocol and pinned to its tab, so sessions act in parallel without touching each other's pages. All windows share the browser's network guard. Nod keeps one DevTools connection to the browser to place each session's window, track which tabs each session opened and route downloads.

- **The browser stays up.** It starts on first use and runs while Nod runs. A session's driver only attaches to it and can't start a browser of its own.
- **A session keeps its tab** for as long as it lives, except when the browser container has less than 2 GB of memory, as it does in the desktop app on computers with 8 GB or less. There, Nod keeps up to 2 live sessions and closes an unheld session that has been idle for 15 seconds when a new one opens; its last page reopens on its next step. Held sessions, busy sessions and credential entry are never evicted.
- **Tabs a page opens belong to its session.** When a page opens a popup or a new tab, the session follows it, and returns to the page that opened it when it closes. `tab_list` and `tab_switch` show only the session's own tabs.
- **The tabs close when their session ends**, such as when a task finishes or you stop it. The profile stays, so a later task on the same website is still signed in.
- **Only you erase the profile**, with **Remove all data**.
- **Downloads stay with their session.** The browser saves every download to one private folder. Nod moves each finished file to the session whose tab started it and deletes a file that no session's tab started.
- **A lost session recovers on its next step.** Before each step, Nod asks the browser which of the session's tabs are still open and checks its driver with one small read. If the driver stopped or the tabs closed, Nod gives the session a new driver in the running browser. If the browser crashed or the browser service restarted, Nod first starts the browser again with the same profile. Either way it reopens the session's last page without the query string, and then runs the step. A session that stopped during an action doesn't reopen on its own, because the action may have happened: Pi opens the website again, checks the result there and never repeats the action. A browser crash can lose sign-ins from its last 30 seconds, because Chrome saves new cookies on a timer. A restart keeps them.
- **A browser that stops answering is restarted.** When the browser can't give a session a blank tab, Nod waits up to 60 seconds for the other sessions' running steps to finish and then stops Chromium. It never does this while a session is held for you or is entering a saved value, and it does it at most once in 10 minutes. Pi is told that the browser was restarted and no page opened, and opens the website again; Nod doesn't repeat the open. The other sessions recover as after a crash: each reopens its last page on its next step, and anything typed into a page but not submitted is lost.

Pi reads the page from agent-browser's accessibility snapshot, with `@eN` references, as plain text after the page URL. A snapshot returns up to 40,000 characters with link addresses, and Pi reads the rest with an offset. After any other action, Pi gets the first 10,000 characters of the page without link addresses, which keeps each step's context small; Pi takes a snapshot when it needs more. When an action keeps the same document URL as the previous observation in the same turn, Nod returns `(page unchanged)` when nothing changed, or an incremental line diff when the changed lines stay within 65% of the page, falling back to the full text otherwise; explicit `snapshot` calls (or `full: true`) always return the full page. Pi interprets the page and chooses controls. The server also reads the selected control's form method and destination for the trust check, with the browser's own accessibility entry for that control, which says whether a link has a web address, and the page's visible text when it prepares a confirmation question. For a card payment, the browser reads the checkout page's visible text when it prepares the payment, after it enters the card and again just before it submits, and compares only the money amounts in it: those written with a currency symbol or code in the main page, not amounts inside payment frames or images or without a currency marker.

A snapshot can use a CSS selector to read one part of the page. If the selector is invalid or no element matches it, Nod gets a specific reason and can take a snapshot of the whole page or choose a valid scope. The page stays open.

Pi can run multi-step browser flows in one turn with the `browser_run` tool, which executes a short async JavaScript script in an isolated worker process with a `node:vm` context and a JSON-bridged `page` helper (`open`, `snapshot`, `click`, `fill`, `type`, `press`, `select`, `check`, `uncheck`, `hover`, `drag`, `scroll`, `back`, `forward`, `reload`, `wait`, `evaluate`, `tabList`, `tabSwitch`, `acceptDialog`, `dismissDialog`, `screenshot`). `page.evaluate` accepts either a JavaScript expression string or a function (with optional JSON-serializable arguments). Every step inside `browser_run` runs sequentially through the same trust check, origin/URL/target guards and turn lock as a direct `browser` call, skips intermediate page snapshots until the script calls `snapshot` or finishes, and pauses cleanly if a step needs the owner's approval (up to 20 steps or 60 seconds per call, after which the worker is terminated).

A browser wait takes either one condition (text to appear, a URL to match, or a page load state, with `waitMs` as its timeout) or a positive `waitMs` delay (capped at 10 seconds) without a condition. If the call omits both or supplies more than one condition, Nod gets a validation error and can correct the wait on the same page.

Browser hit tests convert viewport positions to document coordinates using the target page or frame's current scroll position. This keeps the form shown to the trust check bound to the visible control after scrolling. A hit test finds the control a click would reach. A banner or dialog over the control blocks it, and Nod has to dismiss it first.

Every browser command has a deadline: 60 seconds, or a wait's own timeout plus 30 seconds. That leaves room for agent-browser's own 30-second limit on each browser call, so only a browser that has stopped answering misses it. A session that misses its deadline, is interrupted or doesn't close within 5 seconds has its agent-browser process killed and its tab closed. The browser and other sessions' tabs keep running. A cancelled action requires an explicit open before that session can continue. A lost bridge response still requires recovery of the application namespace because the worker may have closed it. Nod never repeats the interrupted action during recovery. While a dialog is open, the observation is the dialog, and every action except open is refused until Pi accepts or dismisses it.

The owner's profile stays on the browser container's volume when Nod replaces the container, for example after a restart. Chromium's profile lock from the old container names a host that no longer exists. Before Chromium starts, Nod removes a lock whose `<host>-<pid>` target names another host, so the profile opens again. A lock from the current container, or one Nod can't read, stays. When the browser fails to start, Pi sees that no page opened and the reason the browser gave, with Nod's internal browser paths removed. When a browser command exceeds Nod's time limit, Pi sees that fixed reason. Any other failure outside the browser's own errors shows only the generic "The workspace browser could not complete this action. Try again." message.

Known secret values (passwords, codes, card numbers and security codes) are removed from tool output and masked in screenshots; usernames and the cardholder name aren't secrets and stay visible. URL parameters that carry credentials, such as tokens and signatures, are hidden; other query parameters stay. When an action fails, Pi sees the browser's own error with known secrets removed. Pi never reads the browser profile's files. The code is in [`src/providers/agent-browser/`](https://github.com/n8n-io/nod/tree/main/src/providers/agent-browser).

## Browser handoff

When Pi needs you in the browser, it calls `browser` with `action: handoff` and a clear instruction. `sign_in` does the same when no saved login applies. Nod web shows the live tab in chat.

```mermaid
sequenceDiagram
  participant Pi
  actor You
  participant Server
  participant Browser
  Pi->>You: Instruction and live browser view
  Browser-->>You: Live JPEG frames
  You->>Server: Clicks, typing and scrolling
  Server->>Browser: Forwarded while the chat turn waits
  You->>Server: Return to Nod
  Note over Pi: Next turn takes a fresh snapshot
```

- Each handoff identifies its waiting turn and tab. Input reaches only that tab while its question stays pending. Other sessions keep their own tabs.
- The panel accepts input after the first image loads and the server confirms the handoff. An open view keeps the session active even when the page does not change. A late click or keystroke cannot reopen a closed browser.
- **Return to Nod** continues the session that asked, including a background session, without posting a message for you. Pi looks at the page to see what you did.
- The panel scrolls into view once, when its first frame arrives. While it is open, the task ledger marks its task `browserHandoff`. With the full prompt, not the compact one for small context windows, the coordinator then points you to the panel instead of forwarding a message, because a task reply closes the handoff.
- One bridge call carries frames out, newest first, and your input in. Each input is acknowledged after the browser applies it. Failures reach the view without retrying the input. Losing the connection rejects pending input and disables it until the view reconnects.
- The panel's title shows the page's protocol, host and port, taken from the browser's current address, never from Pi. The path and query stay out.
- Frames pause during credential entry. Passwords you type in the handoff join the known secrets.
- Nod keeps the last account and password you typed on a page in memory only. An account pairs with a password only when you typed it on the same origin, during this handoff and before the password. When you select **Return to Nod**, Nod takes that login from the browser and keeps it in memory for 10 minutes; the reply says only that a login can be saved and for which host. Nod saves it to Vault under that origin only when you select **Save login to Vault**, and only for HTTPS or loopback origins. The saved login then follows the [website matching](/trust/vault/#website-matching) rules.
- An init script makes every passkey request fail at once and reports no passkey support, so a sign-in doesn't open a passkey prompt that the live view can't show. Nod adds it to every tab, popup and frame before the page's own scripts run.

:::caution[Limits]
The workspace can reach public internet addresses. Source installs and self-hosted servers use a separate firewall container. By default it blocks private and reserved IPv4 addresses, including cloud metadata services, and all external IPv6 traffic. **Settings → General → Sandbox network → Allow LAN access** can explicitly allow only the RFC1918 IPv4 ranges after a risk confirmation; `NOD_WORKSPACE_LAN_ACCESS=true` or `false` in `.env` overrides that switch. Cloud metadata, loopback, multicast, and other reserved ranges stay blocked, and external IPv6 traffic stays blocked. The workspace starts only after the firewall is ready and has no permission to change its rules. Local workspace services remain available through loopback. The desktop app's local runtime also blocks private and reserved addresses and does not expose the LAN switch. The browser reaches only public addresses. Inside the browser container, Chromium runs with its own sandbox turned off; the container is the boundary.
:::

## Related resources

- [Architecture](/how-it-works/architecture/)
- [The agent runtime](/how-it-works/agent-runtime/)
- [Nod's workspace](/use/workspace/)
- [The browser](/use/browser/)
- [Security model and limits](/trust/security-model/)
