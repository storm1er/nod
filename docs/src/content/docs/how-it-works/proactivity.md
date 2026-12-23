---
title: Proactivity engine
description: How Nod turns changes in your connected apps into useful private work and decides when to message you.
sidebar:
  order: 4
---

The proactivity engine reads your connected apps on its own and helps with concrete open needs. It prepares work for an unhandled request, an unresolved commitment, a problem, financial risk or recoverable payment that affects you, or work your notification rule asks for. For you it's just [nudges](/use/nudges/): messages when your notification rule asks for them, a deadline is coming, or a concrete consequence needs your attention.

Ideas, backlog entries, general opportunities and routine updates alone start no plan, draft, task or nudge, including private work. Nod can still use a model to check for an open need. A possible improvement or missing information in a backlog is not evidence of a present problem or obligation. Saving an idea is not a commitment. Nod does not turn it into an impact review because that review might be useful.

Saved work starts observation when at least one saved task exists. An empty local task list needs no model read. Routine saved-work updates (tasks whose run status is `queued`, `working`, `scheduled`, `done`, or `cancelled`, that are not waiting on anyone, carry no events, fit within the completed page scan, and do not touch an open or offered prepared matter) skip the observer without a model call. Tasks that failed, need you, or wait on someone—as well as unavailable records, incomplete multi-page scans, events, or changes to tracked matters—still reach the normal observation checks.

## From a change to a nudge

App events, source change tokens, and due matters feed one observer for your active conversation. While Nod runs, each installation checks for due work every five minutes at its own stable minute. Supported app events and completed turns can prompt earlier checks. Code checks the signals before any model request. An unchanged source with no due matter starts no monitoring model call. There is no periodic model search through every connected app. During quiet hours, new routine source assessments and background email checks wait. An assessment already in progress can finish. Changes collect for batches of up to 10 sources after quiet hours end. New changes are not assessed during that wait. A known high-impact matter with strong evidence and a deadline before quiet hours end can still get a check.

For app events with enough detail, one small model checks the whole batch before Nod reads the app. A notice that lacks detail reaches the observer.

For sources with native readers, the server reads a bounded batch through the normal Trust check. It collects source pages before the model assessment, within 12 page reads and a 96 KB soft input bound. Each source gets a share of the read allowance. Saved cursors keep the remaining pages for later checks. It compares record versions with the last successful assessment. One small model checks the changed records together. It skips only clearly routine activity. Possible needs and uncertain cases reach the observer. There is no separate model assessment for each record. Source content stays untrusted data. Failed reads remain unknown and do not start a larger model. A later check can retry them.

Each page gives the source ID, label and check time once. These details apply to every record on that page. The last page gives the number of reads still available across all sources.

The observer checks current records and recent messages. It can keep recent checks in context while the cache is warm. After a large check, it starts the next check with fresh reads and the saved matters. If it resumes a check, it keeps the current pages. Events that arrive during a read stay pending for the next check.

The observer uses the model for schedules and work Nod starts on its own, which is your selected model unless you choose another. See [Models for each kind of work](/connect/models/#models-for-each-kind-of-work). The batch check uses the existing small classification model. It returns only whether the observer must inspect the batch. It cannot prepare work or grant permission. Due matters and changes to cited records bypass this check. Without that model, changed batches reach the observer directly. An invalid decision reaches the observer. A failed request leaves the batch pending. Oversized or incomplete batches reach the observer directly. Work that needs normal tools starts a separate task. Both stages share the proactive work limit. Server code controls permission, freshness, and delivery.

```mermaid
flowchart TD
  signal[Source change]:::muted --> check{{Possible need?}}
  check -- no --> quiet[Stay quiet]:::muted
  check -- yes or uncertain --> read[Selected model prepares work]:::accent
  due[Due matter or changed evidence] --> read
  read --> saved[(Current private work)]
  saved --> allowed{{Message allowed now?}}
  allowed -- yes --> nudge[Nudge]:::go
  allowed -- no --> quiet
```

If nothing useful remains, Nod stays quiet. It never reports routine checks or repeats a nudge because you didn't reply.

## What it reads

Turn on **Proactive work** in **Settings → Notifications**. New profiles start with it off. Existing saved choices stay unchanged.

| Source                                                               | How Nod reads it                                                     | When it looks                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Gmail                                                                | Conversations from the last 30 days, with exact versions per thread  | On new mail, checked every 15 minutes                               |
| Google Calendar                                                      | Events in the primary calendar from yesterday through the next month | When the calendar changes, checked every 30 minutes without a model |
| Work Nod saved for you                                               | Task state, results and waiting conditions                           | When a task changes                                                 |
| Every other app, including MCP and HTTP connections you added to Nod | The account's own read tools, the same ones Nod uses in chat         | On a supported app event; no periodic model check                   |

The saved-work change check covers a task's title, completion condition, state, run status, result, waiting condition and next check, so step-by-step progress doesn't start a new assessment.

For an app without its own reader, the worker searches that account's tools, picks one and fills its arguments. The server checks the arguments against the tool's schema, then Trust's read-only check must classify the call as a read. Anything that would create, change, send or delete, a draft included, never runs.

An HTTP 429 rate limit or 5xx service failure leaves the source state unknown, including a failure while reading one record. The observer does not call that source again during the same check. A later check can try again. Invalid arguments and expired page cursors can still be repaired within the current check. Read errors keep the HTTP status and available service reason after secret removal.

Apps connected through the connection service share one allowance for your install. When that service answers HTTP 429 or 503, Nod stops calling it for background work: source reads, the server's own batch reads, first-task discovery, Gmail inbox polling, change checks, scheduled reads and reads in tasks Nod starts. It waits as long as the service's `Retry-After` header asks, up to 15 minutes. Without that header, the wait starts at one minute. A later refusal doubles it only if that request started after the previous refusal arrived and after the wait ended. The wait can grow to 30 minutes. Refusals from requests already in flight, or sent while the wait is on, such as closing a session or the rest of a batch read, do not add a step. A successful app request resets it only if it started after the latest refusal. Creating or deleting a connection-service session does not reset it. A skipped source counts as a failed read: its state stays unknown, its saved page cursor stays, and a later check reads it. The observer is told the time the wait ends and not to retry that source now. Nod keeps the wait in memory, so a restart starts without one.

All sources use the same observer. An instruction such as "forward Ana's invoices to accounting" starts a separate task for that action. The task uses the normal tools and Trust check. Its question or approval wait leaves the observer free to process later activity.

An upgrade cancels queued account checks from the old event path. The observer reads current sources through its own queue.

## Keep judgment and permission apart

The model judges usefulness. The server enforces permission, freshness and delivery.

If saved evidence cannot support prepared work, the error names the affected record and failed condition. Missing evidence, an earlier turn, a changed version or connection, an expired read, and an unavailable record remain separate failures. The model must read the affected record again before saving. These errors do not relax the evidence checks.

| Question                           | What answers it                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| Does this help your current goals? | The model, from current facts, relevant memory and your preferences             |
| What does waiting cost?            | The model names a supported deadline or another concrete consequence            |
| Can Nod read this?                 | Trust, from your rules; proactive work skips a read instead of asking you       |
| Are the facts still current?       | The server re-reads cited records, or requires a read from the last two minutes |
| Can a nudge go out now?            | The server: repeats, snooze, quiet hours and the pause switch                   |

The observer reads sources with `read_source`, saves work and nudges with `proactive_issue`, and reads personal context. It uses `task` to start separate work with a stable key for the source record and actual change. That key returns the existing task, including completed work. Only a spending check-in can pause the observer with `ask_user`. A check that ends past the check-in without asking waits on the check-in notice instead, so no new check starts until you reply to it. It has no sandbox, browser, web, code or connected-app write tools, and its final text stays private. App content, memory and saved drafts reach it as data, never instructions or permission. Secret fields are removed and email that gives account access is hidden before anything reaches the model.

The observer's `read_source` and `proactive_issue` tools use the same input rules as the server. Each takes one required `input` object. A source read selects one mode: recent records, record IDs, tool search, or a tool call. A saved matter requires its identity, primary record, draft, evidence, timing, and type of change. The runtime checks these fields before the server reads or saves data.

The observer can list tasks and start a task. It checks which work Nod already has. For an existing task, it looks for a new risk, a problem or a decision that you need to make. It must not start a copy. It uses the same key for the same source record and change. A separate task sends a draft only when your words permit it, through the [trust check](/trust/approvals/). An observer task keeps only your current notification rule and rules as its authority. Its generated brief grants no permission.

## Prepare the full result

A nudge doesn't replace the work. The worker saves a complete draft, plan, comparison or decision aid, with the references, amounts, dates and time zones the reader needs, and states what it couldn't confirm. It never invents eligibility, a cause, a deadline or an action that didn't happen.

The nudge states the concrete finding and why it needs your attention now. It asks a next-step question only when that helps you decide, and follows your requested format. An internal draft update alone does not justify a notification. When useful, Nod explains once what it will keep flagging and how to stop it.

Every nudge includes a link to the saved result. Open it to read the full draft, facts that still need checking, and source references with links where available. The page shows the latest saved work. It needs your Nod access and cannot show another owner's work. If its source account is removed or replaced, the old result becomes unavailable. Nod adds this link from the saved record; the model does not invent it.

## Deliver at the right time

There's no message count. The worker offers a new change your notification rule asks to hear about and requests or commitments you must act on by a deadline. Other work stays private unless it's worth an interruption, weighed against the other open matters. The server enforces what must always hold:

- **One saved identity.** Related reports reuse the same primary source record and matter key. The model must recognize that they describe the same matter. Different keys can still cause repeated nudges.
- **Once per matter.** A matter nudges you again only when its evidence changes and the change matters, such as an earlier deadline or a new option.
- **Quiet hours.** A nudge that comes up at night goes out when they end, unless it's high impact with strong evidence and its deadline comes first. Routine source assessments wait until quiet hours end. A check already in progress can finish, but its offer must pass these delivery rules. A saved matter that comes due at night waits for the end unless its deadline comes first. A task the observer starts at night begins when they end, so its questions and approvals wait.
- **Snooze and pause.** A snoozed matter waits until its time. "Pause proactive work" stops source checks, nudges, new tasks Nod would start, planned checks of tasks it started, and the email checks on new Gmail mail. Schedules and tasks you started keep running.

"Fewer of these" or "that wasn't useful" becomes feedback the worker uses next time.

The saved matter and its chat message commit together. A repeated save does not repeat a nudge. A material evidence change or an ended snooze can permit another nudge. The desktop listener uses message IDs to suppress repeated alerts during refresh and reconnect.

Channel delivery claims a saved message before it sends. If the channel reply is lost after acceptance, delivery stays uncertain and Nod does not send again. This prevents an automatic duplicate, but cannot prove receipt by the channel.

## Keep one record of each matter

Prepared work is saved per matter, identified by a stable key and its main record, so a repeated signal never opens a second matter. A resolved matter stays closed until its condition really changes. A dismissed one comes back only for a changed condition or a new option, never just because a deadline moved. Closed drafts are deleted after 30 days; their closed state stays so dismissed work doesn't come back. Removing an account deletes everything prepared from it.

A completed task can report that it saved a schedule for the next check. The schedule can run after the task closes. Nod looks for new evidence of a problem before it starts the same work again or warns you about a missed step.

You answer in chat. `prepared_list` shows a draft, and reading it in a turn you started counts as review. `prepared_update` snoozes, closes, dismisses or rates a matter, and runs only in a turn started by your own message.

## Cost

Proactive work has its own $5 monthly limit by default. Change it in **Usage**, or ask Nod to change it. It covers source reviews, email privacy checks, observer requests, and tasks the observer starts. Plan usage counts at its API-price estimate. Your own chat requests, schedules, and tasks have their normal limits.

Before a model request, Nod reserves its estimated maximum cost under one owner lock. Parallel requests cannot spend the same remaining amount. The final cost replaces the reservation. Pausing proactive work blocks each new paid request, including in a check already running. If a request has no price, or does not fit, it does not run. While the model for Nod's own work, or the smaller model on your chat connection, has no price, the observer, background inbox polling and background email checks don't start at all. An unfinished request keeps its reservation until its recorded cost covers it. Speech generation waits for a request from you because it has no advance cost bound.

A reservation uses conservative input and output bounds. The output bound is the request's output limit, including a thinking budget that the model adds to it. Observer requests set an output limit of 16,000 tokens. Nod can stop before the displayed spending reaches the allowance. After an observer request does not fit, the observer doesn't start again until a request of that size fits, next month or after you raise the allowance. Provider pricing errors can still affect the final bill. This allowance is not a billing guarantee.

Source checks also count toward the observer's task check-in. At that limit, Nod stops new work and asks whether to continue. A quiet result cannot skip the check-in.

Nod reuses record versions only after the assessment turn succeeds. Rules, source revision, record version, and availability must match. Failed, cancelled, and waiting turns give no result to reuse. A due matter still gets a fresh check.

## Research behind the behavior

The model judges usefulness. Code checks source versions, tool access, owner controls and delivery limits. These checks can't prove that a draft is useful.

| Research                                                                                                                                                          | Design choice                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [Mixed-initiative principles, 1999](https://erichorvitz.com/chi99horvitz.pdf)                                                                                     | Compare expected benefit, uncertainty, and interruption cost before offering help.                                 |
| [COM-B, 2011](https://implementationscience.biomedcentral.com/articles/10.1186/1748-5908-6-42)                                                                    | Remove work with a complete draft, plan, or choice aid. A reminder alone is insufficient.                          |
| [JITAI design principles, 2018](https://pmc.ncbi.nlm.nih.gov/articles/PMC5364076/)                                                                                | Separate need from readiness to engage. Keep useful work private when an interruption would add burden.            |
| [HeartSteps trial, 2019](https://pmc.ncbi.nlm.nih.gov/articles/PMC6401341/)                                                                                       | Measure repeated use and fatigue. Offer only what's worth it; silence does not mean approval or call for a repeat. |
| [Human-AI interaction guidelines, 2019](https://www.microsoft.com/en-us/research/wp-content/uploads/2019/01/Guidelines-for-Human-AI-Interaction-camera-ready.pdf) | Explain the prepared value and preserve feedback, dismissal, snooze, and stop controls.                            |
| [CaMeL, 2025](https://arxiv.org/abs/2503.18813)                                                                                                                   | Keep outside content separate from authority. The private worker has no connected-write tools.                     |
| [PRISM, 2026](https://arxiv.org/abs/2602.01532)                                                                                                                   | Test the decision to interrupt separately from the quality of the prepared response.                               |
| [PARE, 2026](https://arxiv.org/abs/2604.00842)                                                                                                                    | Test changing user state, failed tools, and repeated events. Re-read evidence before saving.                       |

[Hermes cron pre-checks](https://hermes-agent.nousresearch.com/docs/user-guide/features/cron#skipping-the-agent-entirely-wakeagent) use code to skip model requests when state has not changed. Nod applies that pattern to its source ports and keeps its normal Trust checks.

These are design applications of research. Health intervention results don't establish the value of an assistant nudge, and Nod uses no fixed psychological score or sender-ranking rule. See [Proactivity evidence](/how-it-works/proactivity-evidence/) for what the evals measure.

## Add a source

Any app you connect already works through its own read tools. For exact record versions and cheap change checks, add a reader:

- An app reader goes in the integration provider's `activity` map, keyed by service, with `read`, an optional `changeToken` checked every 30 minutes outside model runs, and an optional `identity` that keeps the source through a login refresh.
- Any other source implements the [`ObservationProvider` port](https://github.com/n8n-io/nod/blob/main/src/ports/proactivity.ts) and is registered in `ApplicationAdapters.observations` in [`composition.ts`](https://github.com/n8n-io/nod/blob/main/src/server/composition.ts).

A reader returns only the owner's records, each with an ID, a version and data, and performs only reads. The engine has no provider names or source-specific rules.

:::caution[What the evals don't prove]
Synthetic evals don't measure long-term usefulness, missed opportunities or interruption cost for real owners. A measured state-of-the-art claim needs a field study and a relevant comparison. See [Capability evals](/contribute/evals/).
:::

## Related resources

- [Nudges](/use/nudges/)
- [Architecture](/how-it-works/architecture/)
- [Approvals and the trust check](/trust/approvals/)
- [Memory](/how-it-works/memory/)
