---
title: Skills
description: The steps Nod follows for a task, which it learns, you write or you add from another agent, and how to check and change them in Settings.
sidebar:
  order: 6
---

A skill is the steps for one kind of task: how to do it on a site or in an app, the gotchas and what to check at the end. Nod reads the skill that fits before it starts a matching task.

You can see every skill, add your own, import one from another agent and change or forget them in **Settings → Skills**.

## Skills Nod learns

After a task that took several steps or a workaround, Nod writes down how it did it: the steps on that site or app, the gotchas and what to check at the end. You can also ask it to keep the steps at any time. The next time the same job comes up, it follows its own skill instead of working it out again. When a site changes, Nod fixes the skill. Nod saves skills only while **Save memories from chats** is on in **Settings → Memory**, and not for a task you ask it not to remember.

Before a skill is saved, the memory model replaces names, addresses, contact details, order or account numbers, amounts and message content with placeholders. It's a model, so it can miss something; every skill is in **Settings → Skills** for you to check. Because Nod writes them from what it did and read, a web page can shape a skill. A skill never lets Nod act: sending, paying or deleting still goes through the [trust check](/trust/approvals/).

## Write your own skill

To add your own skill, open **Settings → Skills** and select **New skill**. Give it a name, a line that says when to use it, and the steps, up to 6,000 characters. Nod lists it with its own skills and reads it before a matching task. Nod can't change a skill you wrote. A skill can't hold card numbers, keys or links with a login, or take the name of a built-in guide or another skill.

## Add a skill from another agent

To use a skill written for another agent, such as a `SKILL.md`, open **Settings → Skills**, select **Import** and paste its text. Nod shows the skill as it will keep it before anything is saved: its name and when to use it, with the full text folded under **SKILL.md**. Select **View** to read it. It keeps the words as written. It leaves out commands meant to run, such as `bash` blocks and settings like `allowed-tools`, and lists what it left out. A command inside a sentence becomes **[command left out]**, so the step still reads. It notes tools Nod doesn't have and files that weren't added, and warns when the text reads like a hidden instruction. With a warning, the full text starts open. An added skill can hold up to 20,000 characters, with a description of up to 1,024. Nod shortens a longer description to fit and says so before you add the skill. Nod sees only the first 200 characters of a description when it picks a skill. Select **Add skill** to keep it. Nod reads an added skill before a matching task, like its own skills, and it can't act on one without your OK. Nod changes an added skill only when you approve an update. Nod keeps its own copy, and if that saved copy changes outside the app, Nod stops using it and marks it **Needs your OK** until you open it and select **Use this skill**. You can keep up to 40 added skills, next to Nod's 40.

In the desktop app, **Import** also lists the skills it finds in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`. Select one to see the same preview, then **Add skill**. Its source is the file's path. A file without a `name:` line takes its folder's name. Files Nod can't add are listed last, each with the reason. When the list is long, a search box filters it. Nod reads only the `SKILL.md` files it finds in those folders, and only when you open **Import**.

## Update an added skill

To update an added skill, import its new version with the same name: paste it, or pick it in the list, where a changed file shows **Changed since you added it**. A file from another folder with the same name shows **Same name as a skill you added**. Nod shows the lines that changed and the whole new text under **New SKILL.md**, and replaces the skill only when you select **Update skill**. If the file changes while you review it, Nod shows the new version and asks again. For a skill you added from a link or a file on this computer, open it and select **Check for update**, or ask Nod in the chat to update it. Nod reads the same link or file again, shows what changed and replaces the skill only when you approve. A skill you pasted has no link to check, so paste its new version instead. Nod never updates an added skill on its own.

## Add a skill from the chat

You can also paste a skill in the chat, or send a link to a `SKILL.md` file or a GitHub folder that holds one, and ask Nod to add it. A [bot](/use/bots/) adds one from its own chat the same way. Nod answers with a short message: the skill's name, where it came from, when to use it, its first three steps, what it left out and any warning. Select **Add** to keep it or **Cancel** to drop it. This works in the Nod app and in your chat apps. The full text is in **Settings → Skills** after you add it. Nod reads a link only when you sent it in that chat. A skill Nod wrote itself in the chat, such as a shorter version of a long one, shows as written by Nod. When the skill has the name of one you added, the message lists what changes and Nod replaces the skill only when you select **Update**.

## When 40 skills are saved

Nod keeps up to 40 skills. When it needs room, the skill it used least recently moves to **Disabled** in **Settings → Skills**. Skills you wrote or edited never move. Open a skill under **Disabled** and select **Bring back** to use it again, or **Forget** to delete it. When memory reaches its size limit, the oldest disabled skills and let-go notes drop off first. If memory is that full, a skill moved out to make room can drop off at once.

## Review and change skills

Open **Settings → Skills**. When some skills are disabled, filter by **Active** or **Disabled**. You can also search. Open **Details** on a skill Nod learned to see its updated date and original task.

Skill edits appear in the Settings save review. Save or discard them before selecting another skill.

| To                             | Do this                                                                   |
| ------------------------------ | ------------------------------------------------------------------------- |
| Fix or remove a skill          | Open it, then **Edit** or **Forget**                                      |
| Restore a skill                | Open it under **Disabled**, then **Bring back**                           |
| Add your own skill             | Select **New skill**                                                      |
| Add a skill from another agent | Select **Import** and paste it, or paste it or its link in the chat       |
| Download your skills           | Select **Export** in **Settings → Memory**; the file includes every skill |

Clearing memory also clears your skills, the ones under **Disabled** and the skills you added. See [Memory](/use/memory/).
