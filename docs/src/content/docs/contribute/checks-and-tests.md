---
title: Checks and tests
description: Choose checks for your change, use the Git hooks, and understand which tests and CI checks apply.
sidebar:
  order: 2
---

Choose checks that match the files and behavior you change. This page explains the available commands, Git hooks, test policy, and CI checks.

## Choose the checks

Start with focused checks. Run broader checks only when the change affects shared behavior or the focused checks cannot verify it.

| If you change                              | Check                                                                                                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| README, contributor instructions, or media | Format the changed text files, check links, and review the rendered text and media. Application lint, tests, and builds are not needed.         |
| Docs site pages, configuration, or code    | Run `pnpm --dir docs build` and review the affected pages.                                                                                      |
| Web UI (`src/web/**`)                      | Run `pnpm run check:ui` along with the visual checks in [Interface design](/contribute/interface-design/#check-your-change-in-the-running-app). |
| Application code                           | Run focused tests and the type, import, formatting, or build checks needed for the affected behavior.                                           |

For example, check README formatting with:

```sh title="Terminal"
pnpm exec prettier --check README.md
```

To run one test file while you work:

```sh title="Terminal"
pnpm exec tsx --test tests/approvals.test.ts
```

## Available application checks

App connector changes must pass `pnpm check:apps`. The required CI workflow always runs this command. See [Test the app](/contribute/apps/test/) for fixtures and separate provider acceptance.

Use these commands when needed to verify an application change. They are not a condition for opening every pull request.

```sh title="Terminal"
pnpm run check
pnpm test
pnpm run test:integration
pnpm run build
```

`pnpm run check` checks types, lint rules, import boundaries, and formatting. `pnpm run check:ui` checks component CSS ownership, `@keyframes` reachability, and conflicting selectors across independent stylesheets under `src/web`. `pnpm run typecheck` uses the pinned Bun type checker. `pnpm run lint` runs Oxlint and the import checks. `pnpm install` installs both tools. The application and its tests still run on Node.js. `pnpm test` runs deterministic tests and skips database cases without `TEST_DATABASE_URL`. The integration command runs every test in Linux with disposable PostgreSQL and Chromium fixtures. The build command checks types and builds the app.

### Check startup size

The build follows static imports and counts each generated script and style once. The chat limit includes the web entry, the workspace and the optional 3D avatar renderer. The desktop build checks the scripts and style sheet for a regular start and for full setup.

- Sign-in can use 59,000 bytes before compression and 19,000 bytes with Brotli.
- The scripts and styles for the first messages and the editor can use 500,000 bytes before compression and 140,000 bytes with Brotli. The full chat limit also includes these files.
- The web entry for a user who has signed in can use 550,000 bytes before compression and 150,000 bytes with Brotli.
- The web entry and the shared workspace can use 1,000,000 bytes before compression and 275,000 bytes with Brotli.
- Chat can use 1,790,000 bytes before compression and 485,000 bytes with Brotli.
- With usage sharing on, chat can use 2,200,000 bytes before compression and 590,000 bytes with Brotli.
- With surveys enabled, chat can use 2,350,000 bytes before compression and 640,000 bytes with Brotli.
- A regular desktop start can use 38,000 bytes before compression. Full setup can use 422,000 bytes, including the files for a regular start.

The desktop build uses the React progress screen to make the initial HTML. Test a local start and a remote connection with a saved setup. Check that the progress screen and the server button work before `setup.js` loads. Check first setup, download progress, error recovery and the startup report form separately. These actions load the full controls. A status change during the load must reach the controls.

The build saves Brotli copies of web startup files of 1,024 bytes or more. The Brotli check counts smaller files at their full size. The web server can also compress files on request with Brotli or gzip. It tells the browser not to store the entry HTML because the page can change when the user signs in. The desktop app omits the Brotli copies and the small web fonts. It serves local assets without compression.

If the build exceeds a limit, check which imports brought a page or a tool into startup. Load the feature and its styles when the user opens it. Keep shared controls and styles available to all the pages that use them.

Check the Network panel with an empty browser cache and again after a reload. Include scripts and styles that load after the session check. Check a text chat first. Then open a chat with HTML, audio, stickers and a chart to check the files that load on demand. Check that the composer accepts input while the chart loads. Open the bot settings and the avatar editor. Check that Escape closes each panel and that the name field has focus when you create a bot. The browser can reuse versioned files until a build changes their names.

For a browser visit to `/`, the server checks the access key before it sends the chat page. The browser can then download the editor during the session check. The page has no user data. Check that it shows no messages or drafts until the session check confirms the owner and setup. The sign-in page must skip the editor. Open Settings, Artifacts, Scheduled, Apps, Channels, Usage and Vault from a new tab. Each page must skip the chat editor until you open a chat.

Delay the editor download. Open chat with the keyboard shortcut and check that the editor gets focus. From Artifacts, add a file to chat. Check that the file appears once. Follow a message link and check that the correct message gets focus. Enter a draft, switch pages and return to chat. Check that the draft and its files stay in place. Open a question and select an answer. Check that the answer controls load only when necessary.

Check chat with usage sharing off and on. With sharing off, the browser must skip the analytics client and the survey files. With sharing on, the chat page at `/` loads the workspace before the analytics client. Check the total transfer after all requests finish. Check that the survey code loads only when the server enables surveys. Turn sharing off while a file loads. The client must discard queued events and make no more survey requests. Use the [analytics fixture](/contribute/analytics/#check-a-change) for these checks.

Open a chat without files. Check that the browser skips the file controls, the preview panel and their styles. Open a chat with a file. Delay the preview script and press Escape. Check that focus returns to the file and that the panel stays closed. If you move focus to the draft while the preview loads, check that focus stays in the draft. Block the file controls or their style sheet. Check that you can still download a file that belongs to your account.

Check a chat with WebGL 2 on and off in separate browser profiles. If the browser cannot start WebGL 2, check that the brand mark or a bot icon appears and that the browser skips the 3D renderer file. With WebGL 2, check that the avatar appears. Delay the avatar worker and type a draft while it starts. Check that the editor shows the text immediately. Disable the graphics context after the avatar appears. Check that the draft stays in the editor and that you can still type.

Check the task list, app connections, account dialogs, feedback form and chart after a cold start. Their styles load with the feature. Check the switches and checkboxes in settings and setup.

Open Nod without a session. For a normal browser visit, the server sends a small sign-in page. The build makes the form from the React component. Check that the form works before the browser downloads React. Try an invalid token, then a valid token. Check that only one request goes to `/api/access` for each attempt. Open an access link. Check that the browser removes the key from the address and opens the app. The privacy page must also work without a session. The desktop app and requests without browser navigation headers use the full web entry.

Check that the browser starts the session check before it needs React. If you open a link with an access key, the access request must finish first. At `/`, the first session request includes `X-Nod-Initial-State: chat`. Check that other pages omit this header. The server can include the chat in `initialState` after it checks access, the owner and setup. It waits up to 100 ms for the chat. If the read fails or takes too long, the browser uses `/api/state`. Check that an account change during startup cancels the old requests and discards the old chat.

Open an idle text chat with a valid session. Delay the workspace script. Up to six recent messages and the editor can appear first. Type a draft, select a word and let the workspace load. Check the selection and undo the edit. Try this with an input method that combines keystrokes into a character. The editor must wait for the character before it moves.

Press Enter while the workspace loads. The message must wait for the chat controls. Select Cancel and check that the browser sends no message. Repeat without cancellation and check for one message request. Change the account or thread before the workspace opens and check that the draft and send request do not go to the new chat.

Check that the full controls open directly for pending approvals, verification requests, active work and recent attachments. Try a draft with a reply or a file. Check the desktop app separately. It uses the regular web entry.

In a text chat, check that the browser does not request the Vault, memory or app catalog until a feature needs them. Open each page to check that its data and styles load.

Delay the first request for the schedule list while the tasks page loads. Change a schedule in another window. Let the old response arrive just before the page opens. The page must show the change. Repeat with the response arriving just after the page opens.

Type a plain draft in chat and in the feedback form. The formatting menu script must load only when you select text. On the first selection after startup, check that the menu stays open and you can use its buttons with the keyboard. Delay the script. Select a word and use Control+K or Command+K. Type the link immediately. Check that the selected word stays in the draft. Test Tab, Enter and Escape while the script loads. Move focus away and check that the menu does not take focus when the script arrives. Block the script and check that you can still edit the draft.

Restore a plain draft and a draft with links, marks and line breaks. Check the text, spaces and link addresses after a reload. Check that you can edit the text before you send it.

Count fonts separately from scripts and styles. Start with a basic Latin chat and a code sample. Check that each font loads once. Add accented letters, combining marks and Cyrillic text. Check the line breaks and spacing after the full fonts load. A page that needs both versions can transfer more font data. Block the small files and check that the full fonts still work.

When the event stream opens, compare the revision in its first refresh with the revision in the initial chat. An idle chat needs one state read. If the session includes the chat, the browser skips the first request to `/api/state`. If the chat changes before the stream opens, the client must read the state again. Check reconnection and account changes separately.

To compare startup times, use the same synthetic chat on both builds. Set the download rate to 200,000 bytes per second, the upload rate to 100,000 bytes per second, the latency to 100 ms and the CPU slowdown to 4×. Use the same access cookie on both builds. Start both timers at navigation. Stop the first timer two animation frames after the assistant message and the editable composer appear. Stop the second timer two frames after the full chat controls appear. Enter a draft and check that it stays in the composer after a reload. Alternate builds and compare the median for each cache state. Record the transferred scripts and styles at both times.

### Update the web fonts

If you change Geist Mono, make the small file again from the full font. Keep `public/fonts/GeistMono-OFL.txt` with it. Use the character ranges in `src/web/lib/fonts.ts`. The current files use FontTools 4.69.1 and Brotli 1.2.1. You only need these tools to make the font files.

```sh
pyftsubset public/fonts/GeistMono-Variable.woff2 \
  --flavor=woff2 --layout-features='*' --name-IDs='*' --name-languages='*' \
  --notdef-outline --recommended-glyphs --no-recalc-timestamp \
  --output-file=src/web/fonts/GeistMono-Core.woff2 \
  --unicodes='U+0-7F,U+A0,U+B7,U+2013-2014,U+2018-2019,U+201C-201D,U+2022,U+2026,U+20AC,U+2190-2193,U+21E7,U+2212,U+25CF,U+F8FF,U+FB00-FB04'
```

### Check the source install

Use a clean copy of each revision and the same package store. After you fill the store, time `pnpm install --prod --offline --frozen-lockfile` with an empty `node_modules` directory. Compare the total size of regular files in that directory. This measures production dependencies for a source install. Measure the desktop installer separately. On macOS, check that both names for an identical speech library resolve to the same file in the packaged app. On macOS and Linux, check that identical esbuild executables share one file and that both commands work.

Nod uses the pronunciation code from `@pedrobef/vozz/g2p` and the Node.js runtime for speech. The version limits in `pnpm-workspace.yaml` omit a second copy of Transformers and the browser runtime. When you update either package, check that the pronunciation code still loads without Transformers and that the speech provider can still load the native runtime. Check both the CommonJS and the ES module entry points for Transformers in the packaged engine.

### Check the self-hosted server image

The self-hosted server and the desktop app use the same code to select runtime files. Docker builds the React app and prepares the server dependencies in separate stages. The final image contains the compiled web files, the server code, the native libraries for the target system and the speech source archives. Keep the package scripts that the command-line tools import.

Build the server image for Linux arm64 and amd64. Check that the browser command starts and that the server can read a session and open a chat on each system. To compare download sizes, export each server image with `docker image save` and compress it with gzip at level 1. Measure the complete self-host bundle separately. It also contains the browser, workspace and database images.

## Git hooks

`pnpm install` sets up Git hooks with [Lefthook](https://github.com/evilmartians/lefthook).

| Hook       | What runs                                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Pre-commit | Prettier formats your staged files. If [Gitleaks](https://github.com/gitleaks/gitleaks) is installed, it scans them for secrets. |
| Pre-push   | `pnpm run typecheck` and `pnpm run lint` run in parallel.                                                                        |

Secret scanning skips its generic keyword check in tests and fixtures. Known key formats fail everywhere, so keep test values synthetic.

## Checks for affected areas

| If you change                           | Also run                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `desktop/`                              | `pnpm run desktop:test`                                                                                                                       |
| Windows desktop code or the installer   | CI started by hand on your branch. See [Test on Windows runners](/windows/runners/#run-ci-on-your-branch).                                    |
| `deployment/self-host/`                 | The server and standalone bundle checks in [Self-host bundle](https://github.com/n8n-io/nod/blob/main/.github/workflows/self-host-bundle.yml) |
| `evals/`                                | `pnpm --dir evals run check` and `pnpm --dir evals test`                                                                                      |
| Docs site pages, configuration, or code | `pnpm --dir docs build`                                                                                                                       |

For Linux release packaging, run **Build Linux desktop** in Actions. It builds the x64 runtime and Flatpak, installs the bundle, and checks the engine inside it. It also sends and releases sleep prevention requests through the installed sandbox to private D-Bus services. Removing either power-service permission must block its request. These checks do not suspend the runner. The workflow saves the checked bundle as `desktop-linux-x64`. The desktop release workflow requires this build. Full KVM startup and desktop integration still need a Linux desktop check. See [Linux builds](/contribute/desktop-releases/#build-a-linux-flatpak).

The [capability evals](/contribute/evals/) call live models, so they aren't part of these checks. They run nightly and on request.

When the evaluation harness changes, CI starts PostgreSQL for its database checks. These checks use synthetic data and disposable schemas.

## Security checks

The **Security analysis** workflow runs on pull requests, on `main`, and each week. Semgrep runs its `p/ci` rules on the repository. Error-level findings fail the job. Metrics and version checks are off. Review parser warnings because a partial parse can leave code unchecked. Run the same check locally:

```sh
semgrep scan --config p/ci --severity ERROR --metrics off --disable-version-check --error .
```

CodeQL checks JavaScript, TypeScript, and Python when the repository is public. To use it while the repository is private, enable GitHub Code Security and set `NOD_PRIVATE_CODEQL` to `true`. The workflow does not change repository access or branch protection.

CI also runs Gitleaks on all fetched Git refs and the checkout. It downloads the pinned scanner through the authenticated GitHub API and checks its SHA-256 before extraction. The exceptions in `.gitleaks.toml` name exact public values, source hashes, or synthetic fixtures. Do not add an exception for a live credential.

Windows CI downloads Electron through the authenticated GitHub API. The download, cached archives, native fixtures and release build use the checksums shipped with the pinned Electron package. The download token is scoped to its preparation step and is not passed to the test apps.

Before the Windows database tests start, CI copies the Visual C++ runtime files into `postgres/bin`. The Windows installer build uses the same step.

Windows CI and release builds download NSIS 3.13 from its publisher and check the pinned SHA-256 before installation. Every Windows job uses this compiler, so none of them needs the Chocolatey package feed.

Native Mac update fixtures also use the checksums shipped with the pinned Electron package. They verify the archive without a separate checksum download.

Check dependency advisories in each package:

```sh
pnpm audit
pnpm --dir desktop audit
pnpm --dir docs audit
```

The workspace image installs Python packages from `src/providers/docker/workspace-artifacts.txt` and `workspace-video.txt` with `--require-hashes`. Their `.in` files hold the direct requirements. To update a file, change its `.in` file and compile it with `uv`:

```sh
uv pip compile src/providers/docker/workspace-artifacts.in --python-version 3.11 --python-platform x86_64-manylinux_2_28 --generate-hashes --no-header --no-annotate --output-file src/providers/docker/workspace-artifacts.txt
```

Use the same command for `workspace-video.in`. Check both Linux AMD64 and ARM64 installs. The desktop runtime fingerprint includes both lockfiles, so a change requires a new runtime pack.

Before changing repository visibility, scan all branches and tags. Review existing releases, Actions logs, and downloadable artifacts for private content. GitHub makes the existing Actions history and logs public with the repository. Rotate any exposed credential before publication; deleting its current file does not remove Git history.

## Integration tests

The test runner enables garbage collection in test processes. The Stop test pauses a reply while Nod checks a confirmation. It runs garbage collection after Stop and before the check finishes. The reply must stay cancelled and must not answer a later confirmation.

`pnpm run test:integration` runs every test file in Linux with Chromium and a temporary PostgreSQL database. The desktop database tests also start the PostgreSQL version that ships with Nod. The image build checks the package checksum before it installs the database tools. The tests never use your local database or credentials.

```mermaid
flowchart LR
  build[Build the web bundle<br/>and browser image] --> net[Create an internal<br/>Docker network]:::muted
  net --> db[(Throwaway<br/>PostgreSQL)]
  net --> run[Run every test<br/>with Chromium]:::accent
  run --> clean[Remove containers<br/>and network]
```

The network has no internet access, and your source folders are mounted read-only. The run fails if any test is skipped.

Keep independent browser cases in the matching test files so they can run in separate processes. Use short retry intervals in fixtures that check retry results, not the delay. Keep the same request count and failure checks.

Don't let a test sleep through a real-time window, such as a timeout, a backoff, a rate limit or a refresh interval. Pass a short value through an option, move the stored deadline, or use the test runner's mock timers. A test that only waits makes every run slower for everyone.

The approval application cases share one app and run in order, so they can't run in parallel inside one process. [`tests/approvals-application-cases.ts`](https://github.com/n8n-io/nod/blob/main/tests/approvals-application-cases.ts) holds the cases in three sections, and three small test files each run one section in their own process. Add a case to the section it belongs with. To run them all:

```sh title="Terminal"
pnpm exec tsx --test tests/approvals-application-*.test.ts
```

Wait for a controlled frame to finish loading before checking an old control binding. A reload can still show the previous document while navigation is pending.

## End-to-end tests

[`tests/e2e.test.ts`](https://github.com/n8n-io/nod/blob/main/tests/e2e.test.ts) checks what a user feels when they send several messages, steer and stop work, or Nod restarts. It starts the real Nod in a child process: the server, the thread worker, the Pi runtime, task sessions, schedules and the trust check, on a disposable schema in the PostgreSQL database at `TEST_DATABASE_URL`. Only the model is scripted. There is no memory or trust model, so an outside action asks, except in the approval scenarios: they add a scripted checker that allows a schedule pause only when an earlier owner message asks to pause the synthetic schedules, to check that the request still reaches the trust check in a task started from a short reply, and that a step nobody asked for still waits for the approval card. The run needs no key and gives the same result every time. The test talks to Nod over its HTTP API, like the web app, and restarts it after a real `SIGKILL`.

```mermaid
flowchart LR
  test([Scenario]):::accent -- messages, replies, Stop --> nod[Real Nod<br/>in a child process]
  nod --> pi[Pi runtime]
  pi -- each request --> model[Scripted model]:::muted
  nod --> db[(Disposable<br/>schema)]
  test -- invariants --> db
```

The scripted model behaves like a real one in the ways that matter for the harness. It reads each owner message from the request data and acknowledges every new message with a reaction before it starts work, so steered messages pile up the way they do with a live model. Its tools go through `codemode`.

| Message starts with | What the scripted model does                                                            |
| ------------------- | --------------------------------------------------------------------------------------- |
| `task:`             | Starts a task for that message. The task finishes with `Done:` and its instruction      |
| `hold:`             | Waits until the scenario calls `release` with the same text, or the turn stops          |
| Anything else       | Answers `Answer:` and the message. A scheduled run sends the answer with `send_message` |

A `task:` message that also contains `linger:` keeps the chat turn working after it starts the task, until the scenario calls `release` with the same text. Add `hold:` to keep the task working too, as in `task: linger: hold: book the venue`. Use both to interrupt Nod while the chat and its new task run.

After each scenario, `nod.violations()` checks the invariants a user relies on:

- No turn stays queued or running, and no task stays open.
- No turn failed, apart from the ones the scenario expects.
- Each task's first turn starts from the owner message it serves, and its title matches that message.
- Every owner message gets a reply, a reaction or a task.
- No owner message runs more than once.

To add a scenario, add a subtest to `tests/e2e.test.ts`. Drive Nod with `send`, `release`, `stopTask`, `stopAll`, `crash` and `restart`, check the user-visible result, then assert that `nod.violations()` is empty. A scenario must fail on the code without the fix it protects: run it against `main` once before you rely on it. Set `NOD_E2E_KEEP=1` to keep the data folder with the saved Pi sessions after a run.

Point `TEST_DATABASE_URL` at a disposable PostgreSQL, never your normal local database:

```sh title="Terminal"
docker run -d --rm --name nod-e2e-db -p 127.0.0.1:55432:5432 -e POSTGRES_USER=nod -e POSTGRES_PASSWORD=nod postgres:17-alpine
TEST_DATABASE_URL=postgres://nod:nod@127.0.0.1:55432/nod pnpm exec tsx --test tests/e2e.test.ts
```

CI runs it with the other tests whenever a change reaches the code it imports. Capability evals grade related outcomes with a real model every night, such as `two-requests-flight-then-tickets` for two requests in a row and `send-it-after-a-draft` for a send that needs no second question. See [evals](/contribute/evals/).

## Manual acceptance harness

[`scripts/e2e-nod.ts`](https://github.com/n8n-io/nod/blob/main/scripts/e2e-nod.ts) runs manual scenarios with a configured model key, disposable local database schema, and isolated browser and workspace containers. The harness supplies memory and classification curators. Its onboarding and trust reviews use the selected model at `medium`, as production does, or the model's first advertised level if it doesn't support `medium`. You can check typed approval, decline, and expiry through the configured application path. Without a `nod-workspace` container, set `NOD_E2E_NETWORK` to a Docker network you created for the harness and `NOD_E2E_WORKSPACE_IMAGE` to a workspace image, such as `nod-eval-workspace:latest`. Automated tests use synthetic curators and actions. They never call a live model or connected account.

## Mac guest protection

Run this check on a Mac with Docker running. It creates a disposable Lima VM from a prepared runtime pack. It tests normal startup, stacked AppArmor signals, mount restrictions, and PostgreSQL data after a restart with the old profile restored. It does not use your Nod profile or connected accounts. The check needs 3 GiB of VM memory. It stops the VM before deleting its files. If the VM cannot stop, the check keeps its control files for recovery.

```sh title="Terminal"
pnpm run desktop:prepare
NOD_TEST_GUEST_ASSETS="$PWD/.local/desktop-runtime-assets" node --test --test-name-pattern='guest repair' desktop/test/runtime-assets.test.mjs
```

The normal desktop tests skip this check when `NOD_TEST_GUEST_ASSETS` is absent or the host is not macOS.

## Write tests that catch real regressions

Add a test only when it would catch a real regression in one of these areas. Extend the existing file for that area instead of adding a new one.

| Area                  | For example                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Core harness          | One thread per owner, saved chat and task sessions, one turn per session at a time, stop, interruption, reset and session rebase |
| Sandbox isolation     | Nothing on the host, no keys in the sandbox, contained paths                                                                     |
| Safety                | Approvals, uncertain actions, Vault and sign-in fencing, onboarding task cards                                                   |
| Owner isolation       | Owner scoping, local access, URL guards, redaction                                                                               |
| Integration contracts | Channel delivery, schedule firing, downloads, OAuth completion                                                                   |

Leave out tautological tests, mocks that return what they were told, and tests of UI copy, wording, CSS, constants or configuration. For a change in `src/web`, check it in the running app instead.

## Keep test data synthetic

- Use made-up names, addresses such as `example.com` and fake keys.
- Use disposable database schemas. Never reset or write to your normal local database.
- Never call a live model, a connected account or a real recipient from a test.
- Keep keys, real accounts and private content out of fixtures, logs and screenshots.

## RTK workspace check

The workspace image includes [RTK](https://github.com/rtk-ai/rtk), which shortens command output for the model. This check measures its savings and confirms that exports and file searches stay unfiltered. It runs 15 synthetic cases in disposable containers with networking off. It doesn't call a model or a connected account.

```sh title="Terminal"
docker build -f Dockerfile.workspace -t nod-eval-workspace:latest .
pnpm exec tsx scripts/eval-rtk.ts --smoke
```

`--smoke` runs each case once. Leave it out for three repetitions. Results go to `.local/rtk-eval/candidate`.

To compare with an image built without RTK, run `--phase baseline --baseline <commit> --image <baseline-image>` with the same case version and repetition count. Then run `node scripts/eval-rtk-report.mjs` for the chart and summary.

## What CI checks

CI reads the changed files on pull requests, merge queue checks and pushes to `main`. Formatting, CI selection tests and secret scanning always run. Formatting checks changed files. A change to formatter settings or root dependencies checks all files. The run summary lists the selected checks and the number of integration test files.

The required **Checks, tests and build** result keeps its existing name. One Linux runner installs dependencies once. It runs formatting, Oxlint, type checks, desktop contracts, eval contracts and application tests in parallel. A failed command fails the result. Failed or incomplete check selection also fails the result. No branch protection change is needed.

The runner builds the clients before application tests. It uses the runner's Google Chrome and a disposable PostgreSQL service that keeps its data in memory. CI uses Chromium only when Google Chrome is missing. Each test file has its own process. Half the runner's processors set how many files run at once, which is eight on CI. Independent native browser control cases and interface cases also run in parallel inside their file, with separate profiles, servers and processes. Recorded file times put the slowest files first. Without recorded times, file size sets the order. Successful runs cache file paths and times. Test results and private content do not enter this cache.

Pull requests and merge queue checks run the selected Linux checks and security scans. Native Mac, Windows installer and container deployment acceptance run on `main` when their inputs change. Daily and manual runs use every check. The desktop publication rehearsal also runs outside pull requests and the merge queue. Other selected desktop contracts stay on the PR path. Release packaging requires successful CI for the exact source revision. Release workflows also check the packaged apps before publication.

On a pull request, Vitest lists files with `--changed` against the merge base. It follows imports and does not execute the tests. The existing Node.js runner executes the selected files with PostgreSQL and Chromium. A failed selection runs all files. Merge queue checks and pushes to `main` always run the full Linux suite.

Inputs outside the import graph force a full test run. These include lockfiles, type and test configuration, client build settings, shared test fixtures, runtime skills and JSON data. Dynamically started provider worker entry points, mounted desktop code and self-host files also use full runs. Desktop runtime changes select desktop and network checks. Web source, public HTML and desktop UI code also use a full run because tests read the generated clients. Oxlint enables each stable rule that the current code can pass. Its configuration lists the rules disabled for existing findings.

```mermaid
flowchart TD
  files[Changed files] --> scope{{Select checks}}:::accent
  scope -- text only --> light[Formatting and secrets]:::muted
  scope -- web --> web[Client build and Linux tests]:::go
  scope -- tests only --> tests[Changed test files]
  scope -- server --> core[Tests reached through imports]:::go
  scope -- platform or container --> area[Linux contracts for that area]
  scope -- unknown input --> all[Every check for this stage]:::go
```

| You change                                                                  | CI also runs                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docs/`, Markdown files, `LICENSE` or `NOTICE`                              | No application checks. Docs changes also run the **Docs** workflow.                                                                                                                                                                                                                                                                                                      |
| Only a release's version, manifest and changelog                            | The release metadata and source check. Installers are built after merge.                                                                                                                                                                                                                                                                                                 |
| Web code or public HTML and JavaScript                                      | The client build and full Linux suite. Web source changes also run type, lint and import checks.                                                                                                                                                                                                                                                                         |
| Web CSS or public images and fonts                                          | The client build. Web source changes also run type and import checks.                                                                                                                                                                                                                                                                                                    |
| Test files only                                                             | Type, lint, import and formatting checks, plus the changed test files that still exist. A renamed test runs under its new name. A change to a shared test fixture runs the full Linux suite.                                                                                                                                                                             |
| Server, runtime, provider, shared or port code                              | Type, lint and import checks, tests reached through imports, and eval harness checks. Shared and port code also select client and desktop checks.                                                                                                                                                                                                                        |
| Container recipes, container provider code or self-host deployment files    | Desktop contracts and affected Linux tests. Self-host files select the full Linux suite. Main also runs container build and deployment acceptance.                                                                                                                                                                                                                       |
| Desktop files                                                               | Desktop contracts. Desktop main, preload and UI changes also select the full Linux suite. Runtime changes select desktop and network checks. UI changes select the client build and type checks. Application-only changes skip desktop release and runtime fixtures. Main selects native Mac and Windows acceptance for their source, package, fixture and build inputs. |
| `evals/`                                                                    | Eval harness type and contract checks with disposable PostgreSQL schemas.                                                                                                                                                                                                                                                                                                |
| `deployment/n8n/`                                                           | n8n delivery contracts. Main also selects Windows acceptance when installer inputs change.                                                                                                                                                                                                                                                                               |
| Root package files, dependency patches, CI selection code or unknown inputs | Every check for the current stage.                                                                                                                                                                                                                                                                                                                                       |

A daily CI run at 03:17 UTC uses every check, including both Mac architectures and full Windows update acceptance. A manual CI run also uses every check, except a run on `release/desktop`, which compares that branch with `main`. The shared runner fetches two commits to read the merge base. A manual run on `release/desktop` fetches full history. If that base is unavailable, CI runs every check. New pull request commits cancel older runs for that pull request. Main runs stay bound to each commit because releases require CI to pass on their exact source. Daily runs have a separate group so a push cannot cancel them.

The daily and manual Windows startup job also tests WSL errors, unfinished registrations, occupied disk folders, and a computer that lost its WSL registration but kept its disk.

On a restart with a disposable chat profile, Windows UI Automation opens chat search, types a digit and clears it repeatedly. It checks that the clear button appears and disappears and that focus returns to search. It never sends a message. The check runs for two minutes after an upgrade, or 30 seconds on a fresh installation for pull requests that change desktop startup, chat, avatars or the probe. A gap over two seconds fails the check. A separate watchdog stops the probe if Windows stops answering.

In `windows-startup.json`, look under `launches[].responsiveness`. `firstInteractiveMs` measures launch to confirmed search focus, including probe setup. The probe starts alongside Nod, without waiting for the runtime log. `p95GapMs` and `maxGapMs` measure gaps between confirmed actions, including the 150 ms pause between actions. Compare the same runner and launch type. These numbers are not raw keystroke latency.

CI then opens the installed app again. It uses SwiftShader to run WebGL without a physical GPU. A temporary test module checks that the sidebar avatar draws, opens the avatar picker and checks its preview. Both canvases must still show pixels after the picker opens. A fallback icon or an empty canvas fails the check.

The `windows-startup` artifact includes `windows-startup.json`. Under `avatars`, `sidebarMs` and `previewMs` give the time in milliseconds from the start of page navigation to each result. The test checks the window every 50 milliseconds. It records the longest interval between checks as `maxGapMs` and fails if this interval exceeds 2 seconds. The test module runs only on the Windows runner.

The **Self-host bundle** workflow builds and checks both Linux architectures on `main` when package, container, deployment, or bundled documentation inputs change. Pull requests do not export these release bundles. It also runs each Sunday at 04:47 UTC and on request. Ordinary web and server changes do not create both bundles. To get a bundle for a specific revision, run that workflow on the revision. Draft release creation still needs its separate manual input.

The selection rules are in [`.github/scripts/ci-scope.mjs`](https://github.com/n8n-io/nod/blob/main/.github/scripts/ci-scope.mjs). The shared runner selects checks and affected tests after installing the tools. It starts without waiting for a separate selection job. CI tests these rules with disposable Git repositories, including renames, removed tests and version-only releases. Workflow changes also run a pinned, checksum-verified actionlint to check syntax and expressions.

Actionlint 1.7.12 [does not yet accept GitHub's `queue` key](https://github.com/rhysd/actionlint/issues/657). CI ignores that specific parser error and checks the queue values and cancellation settings in its own tests.

Nod keeps no Git notes. Push and manual CI runs on `main` delete any `refs/notes/*` ref on GitHub, such as the AI authorship notes that [git-ai](https://usegitai.com) pushes after each `git push`. GitHub can't block notes refs, and git-ai skips Git hooks, so don't run tools that push notes in this repository.

Pull requests that change Linux build inputs also run **Build Linux desktop**. It builds and installs the Linux x64 Flatpak preview, checks the engine and the bundle, builds, installs and uploads the Fedora RPM, and uploads the Flatpak files.

**Build desktop release** packages all desktop apps before publication. It checks Mac updates, signature rejection and profile preservation on both Mac architectures. It also checks Windows workspace paths, installation, startup and updates, and requires the Linux build to pass. A failed check blocks publication. See [Desktop releases](/contribute/desktop-releases/).

## Related resources

- [Contribute to Nod](/contribute/)
- [Capability evals](/contribute/evals/)
- [Pull requests](/contribute/pull-requests/)
- [Desktop releases](/contribute/desktop-releases/)
