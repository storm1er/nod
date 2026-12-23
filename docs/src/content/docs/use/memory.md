---
title: Memory
description: What Nod remembers about you, where it learns it, and how to review, change or forget it in Settings.
sidebar:
  order: 6
---

Nod remembers lasting facts and preferences about you, so you don't have to repeat yourself.

You can see everything Nod remembers, where it learned it, and change or forget it in **Settings → Memory**.

## What Nod remembers

| Kind            | For example                                  |
| --------------- | -------------------------------------------- |
| **About you**   | Where you work, your city, your languages    |
| **Preferences** | Window seats, short replies, metric units    |
| **People**      | Who your manager is, your partner's birthday |
| **Routines**    | You review invoices on Mondays               |
| **Lessons**     | Never send invoices from your personal email |

## Where Nod learns from

Notes come only from your own messages and what you write or paste in **Settings → Memory**. Nod never takes a note from its own replies, web pages, emails or tool results. Text from the web gets in only if you paste it yourself, into a short message or **Settings → Memory**.

- **When you tell it.** Say "remember that I'm vegetarian" or state a lasting fact, and Nod saves it as a short note, such as **Diet: vegetarian**. When you ask it to remember something, it tells you briefly what it saved; a fact you mention in passing is saved without a reply about it. It can be something you said a little earlier: "remember that address" saves the address from your last few messages. Each note keeps a reference to its source message, and Nod is told to keep your names and numbers exactly as you wrote them. Messages longer than 4,000 characters can't be saved this way; add a shorter note yourself.
- **In the background.** About once an hour, Nod looks through your recent messages for what you said about your life: people, places, plans, things you bought, events with their dates and what you like. It skips messages with attachments, messages over 4,000 characters, and messages from requests you stopped or that failed at the model provider.

Background saves and facts you mention in passing are silent: Nod doesn't post a notice in chat. When your message only gives context, Nod reacts to it with an emoji instead of sending an acknowledgement. Only an explicit request to remember gets a short confirmation.

When you ask Nod to save a note or a skill, the memory model can continue while that request is active. A slow reply does not stop at 45 seconds. **Stop** cancels preparation and prevents a late reply from saving anything. The model service still has its own request limits.

## Skills

Nod also keeps skills: the steps for a task it learned, wrote with you or added from another agent. They have their own place in **Settings → Skills**. See [Skills](/use/skills/).

## How a memory grows

Something Nod picks up from one message is marked **Not sure**: Nod uses it, but as less certain. It becomes **Learned** when a second message repeats it.

Nod selects relevant facts for your current question and searches your earlier messages in the current conversation, so it can answer from the conversation itself, with the date you said it. It can use related concepts to find useful context, so advice can use a preference without the same words. These model steps can make mistakes and count toward usage. After you reset the conversation, the old one isn't searched.

```mermaid
stateDiagram-v2
  state "Not sure" as once
  state "Archived" as gone
  [*] --> once: heard once
  once --> Learned: said again
  once --> Confirmed: you confirm
  Learned --> Confirmed: you confirm or edit
  once --> gone: older guess, 60 days quiet
  Learned --> gone: replaced or expired
  Confirmed --> gone: replaced or expired
  gone --> Confirmed: you bring it back
```

Replaced and expired notes move to **Archived** instead of being deleted. You can also open a note and select **Archive** to stop using it while keeping it available to restore. A plan or an older guess without fact details also moves there if Nod learned it automatically from only one message and it was not repeated for 60 days. Completed events and other notes with fact details stay until corrected or expired. When memory reaches its size limit, the oldest archived notes drop off first. To delete a note right away, select **Forget** or ask Nod to clear its memory.

## Sensitive topics

Nod doesn't learn about health, religion, politics, sexuality, gender identity, ethnicity, immigration status or criminal history unless you ask it to. To let Nod learn them, turn on **Include sensitive topics** in **Settings → Memory**.

## Your writing style from Gmail

When you connect Gmail, Nod reads your own text from recent sent emails. If you connect email before choosing a model during setup, this waits until you finish setup with a model connected. Turning off **Save memories from chats** prevents this learning. It removes quoted, forwarded and automated mail first. It saves only how you write, with no facts, names or quotes, as one **Preferences** note labelled **Learned from your sent email**. A newer version replaces the old one.

## Bring memory from another assistant

1. In **Settings → Memory**, select **Import**, then **Copy prompt**.
2. Paste the prompt into ChatGPT, Claude, Gemini or any other assistant, and copy its answer.
3. Paste the answer into Nod. Nod lists the notes it found under **About you**, **Preferences**, **People** and **Routines**.
4. Remove anything you don't want Nod to keep, then select **Import**.

![Import memory with the notes found in a pasted answer, grouped under About you and Preferences, above Back and Import 14 notes.](../../../assets/screens/memory-import.png)

Each note is saved as written and marked **Confirmed**. Nod skips notes you already have and lines that look like a password, code or card number.

Imported notes are like notes you add yourself: they help Nod understand you and never let it act.

## Review and change memory

Open **Settings → Memory**. The **Save memories from chats** and **Include sensitive topics** switches are at the top. Select **Open** next to **Nod’s memory** to see your notes, grouped by kind, and search them.

Notes Nod isn't sure about are marked **Not sure**. Nod asks about them one at a time above the list: select **Yes, keep it**, **Edit**, **Forget** or **Later**. **Later** skips a note until you open Memory again. When Nod has archived notes, the **Archived** row at the bottom lists them.

Open a note to see its status, when it was last updated and its source. Going back, on the page or in your browser, returns you to the same place in the list. **View message** opens a note’s source in the current chat. **Back to Memory** restores the selected note and search. A source from a reset conversation remains an excerpt instead of a link. Missing messages are marked unavailable.

Note edits appear in the Settings save review. Save or discard them before selecting another memory item. Saving preserves any further edits you make while the request finishes.

| To                           | Do this                                                           |
| ---------------------------- | ----------------------------------------------------------------- |
| Fix a note                   | Select **Edit**                                                   |
| Tell Nod a guess is right    | Select **Yes, keep it**, or open the note, then **Confirm**       |
| Keep a note only for a while | Open the note, select **Edit**, then set **Keep until**           |
| Stop using a note for now    | Open the note, then **Archive**                                   |
| Remove a note for good       | Open the note, then **Forget**                                    |
| Restore an older note        | Open it under **Archived**, then **Bring back**                   |
| Add something yourself       | Select **Add**                                                    |
| Bring notes from ChatGPT     | Select **Import**                                                 |
| Download everything          | Select **Download** next to **Export memory** for a Markdown file |
| Stop saving new notes        | Turn off **Save memories from chats**                             |

You can also tell Nod in chat, for example "forget my old address" or "stop remembering things".

## Check memory from Telegram or WhatsApp

Send `/memory` (or `/context`) for a short summary written by your selected model. That model call counts toward usage. Telegram and the WhatsApp QR connection also receive the full export as a document. With the WhatsApp Cloud API, open Nod to get it.

## Memory is context, not permission

:::caution
A note helps Nod understand you. It never lets Nod act. Sending, paying or deleting still goes through the [trust check](/trust/approvals/), whatever memory says.
:::

While editing a note, press Command/Ctrl+Enter to save. Escape keeps unsaved edits open; use **Cancel** to discard them. A failed save keeps the draft available.

## Related resources

- [Chat with Nod](/use/chat/)
- [Telegram and WhatsApp](/use/channels/)
- [Your data and privacy](/trust/privacy/)
- [How memory works](/how-it-works/memory/)
