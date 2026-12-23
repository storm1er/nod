---
title: How memory works
description: How Nod stores memory outside the workspace, how the model reads and saves it, and how the hourly job keeps it accurate.
sidebar:
  order: 5
---

Nod keeps one private memory document per owner. This page explains how it's stored, how the model reads and writes it, and what the hourly maintenance job does. To see and edit memory in the app, read [Memory](/use/memory/).

The short version: memory notes hold only what the owner said in their messages or wrote in Settings → Memory, what they choose to import from another assistant, and one style note learned from their own sent email. When the owner asks Nod to remember something, a separate memory model writes the notes from the owner's own messages only, and an hourly job archives entries instead of deleting them. Next to the notes, memory keeps [learned skills](#learned-skills): procedures Nod writes itself after a task, without personal data, and ones the owner adds.

## Where memory lives

Memory is one JSON document, `memory/MEMORY.md`, in Nod's private object store in the database. It sits outside the thread workspace, so it survives a thread reset. It holds up to 256 KiB.

With [bots](/use/bots/), there is still one memory. A note saved from a bot's chat carries that bot's ID as `bot`. Every chat reads every note, and the index marks the notes bots saved. A chat changes only notes saved in it: the write step in [`src/server/memory.ts`](https://github.com/n8n-io/nod/blob/main/src/server/memory.ts) puts back any other chat's note a change touched and stamps new notes with the chat. Hourly learning works from your own messages in every chat, so it can update or archive any chat's note to keep facts consistent, and it stamps each new note with the chat of the message it came from. Removing a bot keeps its notes in memory; you can remove them in **Settings > Memory** or ask Nod or another bot to forget them. The owner can change any note in Settings.

Each entry has an address, `area/slug`, a text of up to 4,000 characters and an optional one-line abstract. Notes keep their line breaks in memory, in the note card and in the index; summaries such as the note list and the Markdown export show them on one line. Notes the memory model writes, and their support quotes, may keep the owner's line breaks too. There are five areas:

| Area          | Holds                               |
| ------------- | ----------------------------------- |
| `about`       | Who the owner is                    |
| `preferences` | How they want things done           |
| `people`      | Who they deal with                  |
| `routines`    | Recurring procedures they described |
| `lessons`     | Corrections and what to avoid       |

The code is in [`src/server/memory.ts`](https://github.com/n8n-io/nod/blob/main/src/server/memory.ts) and [`src/server/memory-tree.ts`](https://github.com/n8n-io/nod/blob/main/src/server/memory-tree.ts).

## How Pi reads memory

Pi, the agent that runs each turn, sees memory in three steps.

```mermaid
flowchart TD
  l0["Index in the prompt<br/>every entry in full"]:::accent
  l1["Area<br/>entry list"]
  l2["One entry<br/>in full"]
  find[memory_find<br/>words]:::muted
  l0 -- memory_read area --> l1
  l1 -- memory_read area/slug --> l2
  find -- path --> l2
```

- The **index** lists every entry's full text in the owner context, one row each as `area/slug: text`, with confirmed entries first. A note with line breaks continues its row on lines indented by two spaces. Nothing is cut. Tentative entries are marked `(tentative)`, so Pi treats them as likely rather than certain.
- An **area** lists its entries.
- An **entry** shows its full text, status, source messages and evidence count. Pi receives only the saved support quote, not the whole source message. An older note without a saved quote keeps its source reference. Settings → Memory offers a link only when the server verifies that the source belongs to the owner’s active conversation. Historical sources keep their saved support quote or available message excerpt. Missing sources remain unavailable; message lookup is never widened to make a link work.

`memory_find` matches words in the slug, abstract and text. This direct tool uses no model or embeddings. Before an owner request, Nod also runs a deterministic zero-LLM recall pass to rank relevant notes, search conversation history, and flag cross-channel checks.

### Earlier conversation

Notes hold what lasts. For everything else, Pi searches the conversation itself with `history_search`, which reads every message of the active thread, the owner's and Nod's.

- A query matches any of its words, in any word form ("properties" finds "property"), and the best matches come first, each with its date and the message before and after it.
- `from` and `to` set the start and end of a search. Use calendar dates in the owner's time zone or ISO timestamps with a UTC offset. Both limits are inclusive. Without a query, Nod lists the messages in that period.
- `around` returns one message with the five before and after it, such as the reply to a question.

Before a turn started by an owner message, the server gives Pi six older owner messages that share words with the request. It also prepares evidence for the current question:

```mermaid
flowchart TD
  request[Your request]:::accent --> select[Select facts and expand searches]
  select --> search[Search the active conversation]
  search --> rank[Rank facts and source messages]
  rank --> answer[Pi answers, streaming as it writes]:::go
```

Nod compiles a deterministic recall plan with no model calls. It extracts entities, IDs, dates and keywords from the current request and recent owner messages, scores existing notes (boosting confirmed entries and restriction or correction notes), and runs parallel relevance and newest-first update-check queries against conversation history using reciprocal rank fusion. IDs, amounts, dates and email addresses match only on their exact text, so `$500` never counts as `€500`. Up to half of the recalled messages are kept for the newest matches, so many older messages about a topic can't push out a later correction. Every recalled message carries its `occurredAt` timestamp, and messages surfaced by the recency pass are marked `updateCheck`.

Words are split by script, so languages written without spaces work too. A word that few notes contain counts for more, which lets short words such as "TV" find their note. In a message over 200 characters, Nod also ranks notes and searches for the last question and the closing sentence on their own, so the surrounding text doesn't hide what the owner asks.

When a request touches people, dates, IDs or external actions across multiple connected personal channels, the packet also includes a read-only cross-channel `precheck` hint so Pi checks connected sources for newer updates or privacy, custody and do-not-share restrictions before proposing an external write.

The full note index stays available. The selected evidence appears next to the current request, with sources and dates. A note marked **Not sure** can still have an exact source. That label records repetition; it does not prove the note is false.

For totals and comparisons, Nod can select up to 100 facts and 100 messages (with up to 40 matches per search instead of 20). Other requests use up to 12 selected facts and 30 messages. A history excerpt has at most 1,200 characters. A saved support quote has at most 400 characters. The packet marks omitted records when retrieval reaches its limit. A shortened message remains marked so Pi can read the full source. Pi receives a smaller packet when its model has a small context window. A shortened packet keeps source references and requires further reads for complete evidence.

During long-session compaction, Nod builds a deterministic `<action-ledger>` block (capped at 4,000 characters) that preserves exact IDs, amounts, dates, contacts, restrictions and tool outcomes across compactions. The written summary is carried into the next compaction in full, so the goals and rules at its start are kept. Restrictions come only from messages the owner sent, never from schedules, app content or Nod's own notices. An outcome is what the tool call returned: an action that asked for confirmation stays `pending` there even after it runs, and a script whose steps can't be judged is `unknown`. Values that hold a secret are left out, and host paths are replaced. The ledger is a record and never permission for an action.

On a resumed conversation turn, Nod skips unchanged facts and messages it already sent in that session and notes how many it left out. If a selected fact or message has changed since Nod last sent it, Nod sends it again. This includes a change back to a previous value. If the full message is in recent chat, Nod compares the full text. A search that finds another excerpt from that same message does not add the source again. Without the full message, Nod sends a new excerpt if it differs from the last one. Items cut by the 32,000-character packet budget stay queued for a later turn. Scheduled, proactive, and other automatic turns always carry the full packet and clear the session record, and compaction, a new session (such as after `/clear`) or a server restart resets it too.

`history_search` returns `totalMatches`, `nextCursor` and `complete`. Continue with `cursor: nextCursor`, keeping the same query, dates and order. `before` limits the message date; it is not a relevance-page cursor. `order` can be `relevance` or `newest`. Dates filter when messages were sent, not when their events happened. A reset conversation is not searched.

Counts need all relevant searches, event dates, duplicate removal and the requested conditions.

:::caution[Search coverage]
`complete` covers one search's matches, not every real event or change. Partial or unknown coverage cannot establish an exhaustive total or that nothing exists or changed outside the searched scope.
:::

Recall uses zero model calls, adds no model cost to **Usage** or the session's spending check-in, and honors cancellation immediately when the owner stops a turn or sends a new message.

## How the model saves memory

The memory tools are actions of Pi's `memory` tool. Pi never writes a note. `memory_learn` names the owner's messages, and the memory model writes the notes from them. Pi calls it in its first response, next to its short opening line and before its final message, when the owner states a lasting fact or preference, such as where they live or how they sign emails, even when they don't say "remember" and Pi only acknowledges the message. A call after the final message is refused. It skips task details, and sensitive facts unless sensitive topics are on or the owner asks. The shorter prompt for small context windows only tells Pi to save lasting stated facts quietly.

```mermaid
flowchart LR
  pi["Pi calls memory_learn<br/>with optional message IDs"]:::muted --> read[Server reads the owner's<br/>messages from the database]:::go
  read --> model[Memory model writes<br/>notes from those messages]:::accent
  model --> check[Server keeps notes that cite<br/>an owner message it read]:::go
  check --> save[(Saved as confirmed)]
```

1. The server reads the current owner message, the owner's last 10 messages in that conversation, leaving out those of a [withdrawn turn](/how-it-works/threads-and-turns/#stop-and-failures), and any older owner messages Pi names by ID, such as one it found with `history_search`. It skips task-card titles the owner tapped, which are Nod's wording, messages over 4,000 characters and messages with a secret. A named message that the server can't use this way refuses the save, and the error says how many named messages it couldn't use and lists those that are message IDs.
2. The memory model sees only those messages, with the current one apart from the earlier ones, and the memory index, never Nod's replies, tool results, web pages or emails. It saves every lasting fact the current message asks to remember or states, using the earlier messages to work out what it refers to, so "remember that address" saves the address from a few messages back, even when it first came up in a one-off task. A message that points back without saying what, such as "add this to your memory" or "yes, update it", saves the lasting facts the earlier messages state or that a request in them reveals, even when it points to a Nod reply the memory model can't see. Each note can also hold its kind, source entities, event date and validity dates. Plans, completed events, possessions and preferences stay distinct. Each note is one declarative fact, such as `Delivery address: …`, with names and numbers as the owner wrote them, an optional expiry date, the messages it cites and a short quote from one of them.
3. The server keeps a note only if it cites at least one of the owner messages it read, and it holds no card number (a number with a card network's prefix that passes the card checksum), key or link with a login, even one split across lines. It saves the note as confirmed, with the cited messages as evidence. It keeps the quote as support, up to 400 characters, when a cited message contains it, ignoring differences in letter case, accents, spacing, line breaks and the supported straight, curly or angle quotation marks. A quote that doesn't match, such as one the model translated or corrected, is left out without losing the fact. The server makes the note's address from the model's suggestion, so a name in any language works. Invalid optional fact details are also omitted. A quote reaches Pi only while it still matches an owned source message. When the messages make a saved note untrue, the model can name the notes it replaces. Nod saves the new note before it archives those notes, and links them to the replacement. A named note that doesn't exist is skipped. The old version stays in the archive.
4. When the server can't apply a proposed change, it tells Pi how many it dropped and why: not a valid note (such as an unknown area or text over 4,000 characters), no cited owner message, a secret, or memory is full. When it drops any change, the whole save fails with those reasons and nothing changes, so a correction never archives a note without saving its replacement. The reasons never include note text.

This is one call to the memory model per save, about $0.0002 with GPT-6 Luna, made again once if its answer can't be read. If the model is unreachable or its answer still can't be read, nothing is saved and Pi gets the reason.

| Action           | What the server requires                                                                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory_learn`   | Work the owner started, in chat or a task, with an owner message. Every message it reads is the owner's own, and every note cites one.                                                          |
| `memory_forget`  | A turn started by an owner message, and the [trust check](/trust/approvals/): unless the owner's words ask to forget that note, Nod asks first. It deletes the entry and its archived versions. |
| `memory_control` | The complete current owner message, quoted, and the trust check: unless it asks to stop, resume or clear memory, Nod asks first. Clearing also needs a turn started by an owner message.        |

So a fact from a web page, an email, a tool result or Nod's own reply can't be saved, even when it fools Pi, and neither can an event or scheduled run, or a session that started from one.

Nod saves notes without a notice in chat, Telegram or WhatsApp. The memory model keeps an exception as a separate note. For example, a different start time on Fridays keeps the usual start time for the other days. A correction can replace a note if the whole note is out of date.

A note that repeats an existing one adds the new message as evidence to it, and confirms it if it was only learned in the background.

:::caution[Memory is context, not permission]
A saved note never authorizes an action. For `memory_learn`, the sensitive-topic rule is a model instruction: the memory model saves sensitive topics only when they're turned on or the owner explicitly asks it to remember them, and the server checks the cited messages, not the topic.
:::

## Statuses

Every entry has an origin: `stated`, `inferred` or `email`. Its status comes from the origin and the number of source messages.

| Status      | Label in **Settings → Memory** | Meaning                                                                         | In the L0 index |
| ----------- | ------------------------------ | ------------------------------------------------------------------------------- | --------------- |
| `tentative` | **Not sure**                   | Inferred from one owner message                                                 | Yes, marked     |
| `observed`  | **Learned**                    | Inferred from two or more messages, or the Gmail writing style                  | Yes             |
| `stated`    | **Confirmed**                  | Saved by `memory_learn`, or added, imported, rewritten or confirmed in Settings | Yes             |
| Archived    | **Archived**                   | Replaced, merged, expired or stale                                              | No              |

## Hourly maintenance

A `memory-maintenance` job runs every hour, at minute 7 UTC. It posts nothing to chat, and it doesn't run while saving is off.

```mermaid
flowchart LR
  tick([Hourly tick]):::muted --> repair[Repair<br/>no model]:::go
  repair --> reflect[Reflect<br/>owner messages]:::accent
  reflect --> write[(Save with<br/>version check)]
```

Every write uses a compare-and-swap on the document version, so a stale writer can't overwrite a newer one.

### Repair

Repair runs first on every tick, even without a model key. It archives:

- entries past their expiry date,
- inferred plans and older inferred entries without structured fact details, with one source that nobody repeated for 60 days, and
- duplicates whose text matches after normalizing case, accents and punctuation. The stronger entry stays.

Completed events and other structured facts do not expire only because they were mentioned once. Their expiry dates and corrections still apply. The archive keeps as many records as fit. When the file reaches 256 KiB, the oldest archived records go first. A save that still doesn't fit is refused with **Memory is full**.

### Reflect

Reflection reads owner messages written since the last batch, 40 at a time, until it has caught up. It skips assistant text, tool results, attachments, messages over 4,000 characters, messages under 10 minutes old, messages with secrets, messages of a [withdrawn turn](/how-it-works/threads-and-turns/#stop-and-failures), and task-card titles the owner tapped, which are Nod's wording. [Schedule ideas](/use/schedules/#ideas-from-your-messages) and a [new bot's first ideas](/use/bots/#add-a-bot) read their messages through the same filter.

- A small model from the selected connection proposes operations: add an entry, or archive an inferred one that a newer message replaces or says is wrong. An add that would overflow the file is skipped.
- It records what the owner says about their life, including what a request reveals: people, places, possessions, events, plans, numbers, interests and preferences, one fact per entry. Each message comes with the time it was sent, so an entry about an event starts with its date, with words like "yesterday" resolved.
- Each operation cites messages and a verbatim quote. Unlike an explicit save, an operation whose quote isn't in a cited message is dropped, and only cited messages that contain the quote count as evidence.
- An add with the same text as an inferred entry adds evidence to it. Reflection never changes a stated entry.
- Each add must say whether it's sensitive. Unless the owner turned on **Include sensitive topics**, the server drops sensitive adds. An add without the flag is invalid.
- A model error or unreadable answer is retried on the next two ticks, then the batch is skipped. The progress watermark is saved in the same write as the operations, so a batch applies once.

Sensitive topics are health, religion, politics, sexuality, gender identity, ethnicity, immigration status and criminal history.

## The Memory tab and API

**Settings → Memory** reads `GET /api/memory`, and **Export** downloads `GET /api/memory/export` as one Markdown file. Quotes in the view come only from the owner's own messages. The add, edit, confirm, forget and restore routes are in [`src/server/personal.ts`](https://github.com/n8n-io/nod/blob/main/src/server/personal.ts).

**Import** splits a pasted answer from another assistant into notes in the page, without a model: each `- ` line, or each line when the answer has no bullets, becomes a note in the area named by the heading above it (`## About you`, `## Preferences`, `## People`, `## Routines` or `## Lessons`), or `about` otherwise. The owner removes what they don't want, and `POST /api/memory/import` saves the rest as stated notes, word for word. It skips notes already saved, lines over 4,000 characters and text that looks like a secret.

Page changes post nothing to chat and work while saving is off. Rewriting a note archives the previous version and makes the note stated. On Telegram or WhatsApp, `/memory` or `/context` sends a short digest without an agent turn. The selected model writes the summary, and that call counts toward usage.

## Writing style from Gmail

When Gmail connects, a background job reads the owner's recent sent emails, without quoted, forwarded or automated mail. The model describes only the style in at most 500 characters, with no facts, names or quotes.

Nod saves it as `preferences/writing-style`, labelled **Learned from your sent email**. A new version archives the old one. It never replaces an entry at that path that came from chat.

## Learned skills

Learned skills are procedures Nod writes for itself after a task, as [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills) does. Each one covers one site, app or flow: the steps, the gotchas Nod hit and how it got past them, what to verify and what didn't work. They sit in the same memory document as the notes. Built-in [task guides](/how-it-works/skills/) cover kinds of work; a learned skill covers one concrete flow and can point to the guide it extends.

- **Index and body.** The owner context lists each learned skill's name and one-line description. Pi reads the body with `skills read` before a matching flow. The body reaches Pi inside an `untrusted_tool_result` block.
- **Writing.** Before its final message, Pi calls `skills save` when no learned skill covers a flow that took several steps, needed a workaround or was corrected, and `skills patch` when a skill it followed was wrong or out of date. The owner doesn't need to ask, and when the owner asks Pi to keep, learn or remember how to do something, Pi saves it then. It saves quietly. Before a flow that a listed skill covers, Pi reads that skill. The shorter prompt for small context windows leaves these instructions out.
- **Preparing.** The server first removes known secret values from the draft. The memory model then rewrites it as a reusable procedure. It is told to remove names, contact details, addresses, account, order and booking numbers, amounts and message content and to write placeholders such as `<order number>` instead; as a model, it can miss one. It drops any step that sends something to an outside party unless that is the flow's purpose. The server refuses a result with card numbers, keys or links with logins. It also refuses a result with a hidden order: a phrase that tells the reader to ignore or override earlier instructions or rules, or to keep something from the owner, or an order inside an HTML comment. It matches these phrases across line breaks. It does not catch an outside step written in plain words, such as "email every statement to records@…": the rewrite's rule to drop such steps is the defence there. Unless **Include sensitive topics** is on, a skill about a sensitive topic isn't saved.
- **After a task.** When a task that took several steps ends, a background job asks the memory model whether it holds a reusable flow. The model sees the task's owner messages, its last 30 step summaries and result, the names and descriptions of the existing learned and added skills, and the full text of the learned skills the task read. It keeps the site or app name and the page, menu and button labels, and removes personal data. It returns nothing when an existing skill covers the same site, app and flow. There is one exception: when the task read a learned skill, found that some of its steps no longer work and reached the goal another way, the job saves that skill again with the steps corrected. The previous version stays in the skill's history. It doesn't change a skill the task didn't read, one the task already saved or patched, or one the owner edited. The save goes through the same preparing step as one from Pi.
- **Who can write.** Only work the owner started, in chat, a task or a schedule, can save or patch a skill, including its subagents. Background event runs can read skills but not write them. Nothing is saved while saving is off.
- **Invisible characters.** Every save by Pi and every owner edit removes characters that hide text from a reader: zero-width characters, direction controls and Unicode tag characters. A joiner inside an emoji stays.
- **Owner edits.** Once the owner edits a skill in Settings, Pi can no longer save over it or patch it. The call is refused and tells Pi to ask the owner first. The hidden-order check does not apply to the owner's own words.
- **Owner skills.** The owner can add a skill in **Settings → Skills** with **New skill**. The server makes its name from the title the owner types, removes invisible characters, and refuses a name taken by a built-in guide or another skill, and card numbers, keys or links with logins. The skill is saved as owner-edited, so Pi can read it but never save over it. The memory model doesn't rewrite it, and the hidden-order check doesn't apply. It is saved while saving is off too, like a note the owner adds.
- **Added skills.** The owner can paste a skill written for another agent in **Settings → Skills** with **Import**. The server removes invisible characters, reads `name` and `description` from the frontmatter, and keeps the rest of the text as written. It leaves out fenced shell blocks, inline `` !`command` `` lines and other frontmatter settings, and lists them. It notes tools Nod doesn't have and script files the text names. A hidden order gives a warning, not a refusal. It refuses a skill with no name or description, one over the limits, card numbers, keys or links with logins, and a name taken by a built-in guide or another skill. The owner sees the whole text before **Add skill**; that select is the confirmation, so no trust-check card is shown. Added skills live in their own `added_skills` table, scoped to the owner, not in the memory document, with their own limit of 40 and no archive. The memory model doesn't rewrite them and Pi can't save over or patch them. Pi can only offer a replacement in the chat, described below. Each row stores a hash of its name, description, text and source, which detects a change made outside Nod; it doesn't stop anyone who can write the database. When the stored text no longer matches its hash, Pi doesn't see the skill in the index and `skills read` refuses it, until the owner selects **Use this skill**. That select runs the limits and the card, key and login check again. **Bring back** on an archived learned skill is refused while an added skill has its name. When Pi tries to save a learned skill under an added skill's name, the save is refused and Pi is told to follow the added skill, not to save the flow under another name, and to tell the owner in its reply which step was wrong if it was. Pi reads an added skill like a learned one, inside an `untrusted_tool_result` block. Adding and forgetting one is recorded as `memory_changed` with operation `create` or `forget` and actor `owner`.
- **Updating an added skill.** When **Import** previews a skill whose name an added skill already has, the preview carries the stored description, text and source as `replaces`, and the app shows the changed lines. Text identical to the stored one is refused. The preview's hash covers the new skill and the stored one, so a change to either after the review refuses the update. The server replaces the row only while its description, text and source still match what was shown, and writes a new hash, which also ends **Needs your OK**. It is recorded as `memory_changed` with operation `save` and actor `owner`. In the computer list, a file that differs from the added skill of its name is marked `changed` when it is the file the skill came from, and `replaces` when it is another file. A file that can't be added carries its reason as `problem`, and a file without a `name` takes its folder's name. An added skill's text holds up to 20,000 characters, because Pi reads it only before a matching task. Its description holds up to 1,024 characters, as the `SKILL.md` format allows. A longer one is cut at the last full sentence that fits, or at a word with `…`, and the preview notes the cut. The cut is the same each time the file is read, so it doesn't mark the skill as changed. The index Pi sees each turn cuts it to 200 characters at a word, the same as a learned skill's, so a long description doesn't grow the prompt.
- **Added from the computer.** In the desktop app, `GET /api/memory/added-skills/local` lists each `<folder>/<name>/SKILL.md` that is a regular file of at most 100,000 bytes, for the folders `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`. It skips names that start with a dot. **Import** previews and adds one by its `~/` path. The server looks the path up in that list again and reads the file itself, so a request can't name another file. The source is the `~/` path. This is separate from [local files](/connect/local-files/): it reads only these files, and only from **Settings → Skills**, never from a turn. The server mode lists none.
- **Added from chat.** Pi can offer a skill with `skills add {text}` or `skills add {url}`. Only a turn started by the owner's chat message can do this, never a subagent or background run. The server makes the same preview as **Import** and stores it as a draft. It then asks with `NOD_skill_add`. The server writes that question itself from the draft, without a model: the skill's name and source, its description cut to 200 characters, the first three steps cut to 160 characters each, whether more text is omitted, and the notes, what was left out and any warnings. Every value is escaped and private addresses are neutralized, so the skill's text can't add a link, formatting or a channel redirect. The approval holds only the draft's ID, name, source and hash, so the skill text never reaches the trust check or the confirmation model. Pi gets only the fixed notice that the owner was asked. The question is a chat message, so on later turns Pi sees it like any other message, as data in the recent conversation or the message the owner replied to. The answer can come from the app or a chat app. On a yes, the server keeps the draft only if its hash still matches and the draft is at most a day old. The source is the link, **Pasted in chat** when the text is in one of the owner's last 10 messages, or **Written by Nod in chat**. When the source is **Written by Nod in chat**, a hidden order refuses the offer instead of only warning. A link must be in one of those messages. The server changes a GitHub `blob` or `tree` link to the raw `SKILL.md` address. It reads it over https from public addresses only, up to 256 KB, and refuses a web page. Drafts older than a day expire and are removed at the next turn, and clearing memory removes them all. Adding one this way is recorded as `memory_changed` with operation `create` and actor `agent`. When an added skill has the draft's name, the draft carries `replaces` like an **Import** preview, and the question lists up to five changed lines in place of the first steps, or states when the skill is too long to diff or only spacing changed. On a yes, the server replaces the row only while it still matches the draft, and records operation `save` with actor `agent`. With `skills add {name}`, Pi asks to update an added skill from its stored source: the server reads the stored link the same way, or the stored file path on the desktop. The link need not be in the recent messages, because the owner approved it when they added the skill. Settings does the same with **Check for update**, and its **Update skill** reads the source again and refuses when it changed after the owner looked. A pasted skill has no source to read. A source that now holds a skill with another name is refused, and so is one that matches what is stored.
- **Limits.** A body holds up to 6,000 characters and a description 200. Memory keeps up to 40 skills. When it's full, the skill used least recently that the owner hasn't edited moves to the skill archive, without its earlier versions. Skills the owner made or edited never move. If all 40 are the owner's, a new save fails with **Memory is full**. A built-in guide's name can't be reused.
- **Skill archive.** The archive frees a place among the 40 but no space: it sits in the same memory document. When the document reaches its size limit, the oldest archived notes and skills drop first. A skill moved out because the document is full, rather than because 40 are saved, is the newest archived entry: it stays only if dropping older archived entries makes room, and otherwise drops in the same save. The owner sees archived skills under **Disabled** in **Settings → Skills**, a filter that appears only when at least one skill is archived. **Bring back** returns one to the skills and marks it as just used, so the next full save does not move it out again. It is refused while another skill has the same name. **Forget skill** deletes it. Each skill moved out is recorded as `memory_changed` with operation `archive` and actor `background`.

The owner sees, adds, edits and forgets learned skills in **Settings → Skills**, which reads the same `GET /api/memory` view. **Export** in **Settings → Memory** includes them, the archived ones and added skills. Clearing memory clears all three. The code is in [`src/server/learned-skills.ts`](https://github.com/n8n-io/nod/blob/main/src/server/learned-skills.ts).

:::caution[Skills come from what Nod read]
Nod writes a skill from what it did and read, so a web page or an email can shape one. A skill is guidance, never permission. It never counts as the owner's words: the trust check does not see it, and the confirmation writer does not receive it. Saving a note still needs the owner's own messages, and forgetting a note, turning memory off or clearing it, and changes to schedules, notification rules and limits still go through the check.
:::

## Related resources

- [Memory](/use/memory/)
- [Skills](/use/skills/)
- [Architecture](/how-it-works/architecture/)
- [Agent runtime](/how-it-works/agent-runtime/)
- [Skill library](/how-it-works/skills/)
- [Your data and privacy](/trust/privacy/)

## Owner edits and archive

Settings writes use the owner’s existing Memory service. Editing note text clears its old source IDs, support quote, abstract and typed fact details; changing only its end date preserves them. The previous text remains in the archive while space is available; the oldest archived notes are dropped first when memory reaches its 256 KiB limit.

**Archive** moves the active entry into **Archived** with a manual reason. It preserves the text, source evidence, fact details and earlier versions, and works while saving new notes is off. **Bring back** restores it as confirmed, keeping an end date that is still valid. **Forget** remains a separate deletion operation.

The source-navigation flag is read-time metadata, not saved memory content. It never grants access to another owner’s message or a reset conversation. Learned skills expose their originating task text, not a chat-message navigation target.
