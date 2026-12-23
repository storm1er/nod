---
title: Spending and usage
description: See what Nod spends and does, set a monthly spending limit, and choose when a task checks in before it spends more.
sidebar:
  order: 8
---

Nod shows what it did in your apps, on websites, in your files and in its own settings, and which models it used. With an API connection, you can also review spending and set a monthly limit.

Nod itself doesn't charge you. Your model provider bills you for the requests Nod makes with your key or plan.

## See your spending

Open **Settings > Usage** (⌘5 in the Mac app, Ctrl+5 in the Windows or Linux app).

- **This month.** With an API model selected, this month's API spending against your monthly limit, how it splits between **Your requests and schedules** and **Proactive work**, and a projection for the month. With a ChatGPT plan selected, it says your usage comes from that plan.
- **Limits.** Your [monthly limit](#set-a-monthly-limit) and the [proactive work limit](#proactive-work-limit).
- **Spending history.** Select it to see what each request, task and run cost.

**Spending history** has two parts:

- **The list.** Your requests and Nod's runs, sign-ins and card submissions, grouped by day. Each row shows the request, when it ran, where it came from, such as **Schedule**, **Activity check** or **Task Nod started**, and what it changed, such as _Gmail: send email_ or _Change a schedule_. A source check that found nothing to prepare says so, and a task's planned check reads **Checked on** with the task's name.
- **The log.** Select a row to see everything Nod did for it, step by step: each model call with its model, tokens and, when it has one, its cost; each action with what it acted on and, when recorded, why it was allowed, such as _Gmail: send email · lena@example.com · Q3 report · You said "Send Lena the report"_; the other tools it used; its notes along the way; work by helpers, indented; and its reply. When the words that allowed an action are your whole request, it says **You asked for it**. Actions cover connected apps (reads included), local files, steps on websites that click, submit or choose something, and changes to Nod's own schedules, settings, rules, memory and limits. Model calls keep the model recorded at the time, even if you change your selected model later. Each step is one line; point to it to read the whole line. Long logs load as you scroll, even with hundreds of thousands of steps. When the request has a chat message, **Show in chat** opens it.

Workspace commands appear once in the log, with the command and its status. Select one to open its saved output. Running and interrupted commands are included. The log loads output only when you open the command. See [Watch Nod's commands](/use/workspace/#watch-nods-commands).

The on-screen list and opened logs show times in your computer's current time zone. The time zone saved in **Settings → General** still controls CSV exports, schedules, quiet hours and the monthly spending period. If the database does not recognize the saved time zone, Nod uses UTC for spending limits, usage reports and chat history date filters. The saved time zone does not change.

With a ChatGPT plan selected, Usage hides cost amounts, forecasts and monthly limit controls, including amounts on older API requests. Their logs still show the recorded models. With an API model selected, recorded API costs are visible again; plan usage stays labeled separately and its API-price estimate is never shown as a charge. A run that used both shows its recorded API cost, marked **API**.

In **Spending history**, scroll down to load earlier activity automatically. Select **Export** to download the full log as a CSV file: one row for every step of every request, plus sign-ins and card submissions, with the time to the second in your time zone, the request, where it came from, why each action was allowed and the cost of each model call. The CSV also has **Command**, **Exit code**, **State** and **Output** columns for recorded workspace commands. Output is limited to the saved tail and can include private file content. Known secrets are removed before the command record is saved. Plan-covered and unpriced model calls leave the cost empty. When **Spending history** shows one task or run, Export downloads only its log.

You can also ask Nod in any chat, including Telegram and WhatsApp, for example "What did you do today?" or "Did you pay anything this week?". It answers from the same records. To get this every evening, ask for it as a [schedule](/use/schedules/).

Sign-ins and card submissions open the saved Vault item when it is still available.

To review or change [standing instructions](/trust/approvals/#standing-instructions), [rules](/trust/approvals/#your-rules) or task check-ins, ask Nod in chat.

Chat messages don't include cost or action receipts. Review spending and app actions in **Usage**. On **Scheduled**, an enabled recurring schedule shows its projected cost a month and a run once there's priced usage to base it on, and its details show its runs and their recorded costs. A new schedule's projection uses your other schedules' recent runs, your recent tasks, your recent requests, or the request that set it up, until it has finished runs of its own. The cost a run is the median of the runs it uses, so one unusual run does not move it much. The cost a month is the cost a run times the number of runs in 30 days. When Nod creates a recurring schedule or changes its timing, its reply states both. Plan usage and unpriced runs have no recorded cost amount. If you switch a schedule from a ChatGPT plan to a priced API model, its forecast uses recorded tokens. A run with an unknown supporting charge, such as a review, cannot be used for the forecast.

With an API model selected, a bar in **Usage** fills toward your monthly limit. It splits this month's spending into two parts. **Your requests and schedules** covers chats, tasks and schedules you set up, plus upkeep such as memory, writing style and task ideas. **Proactive work** covers email checks, source checks and tasks Nod starts from them, the same work the [proactive work limit](#proactive-work-limit) covers. When you reply to a task Nod started, that reply counts as your request. Without a limit, the bar shows only the split. Next to the total is a projection for the end of the month, such as "$25.92 projected by 31 Dec". If it is above your limit, it also says around when you would reach it. Every app action is recorded, reads included.

Model and schedule forecasts reuse the cost of the main model requests when the model and its recorded rates match the current choice. If the rates changed or were never saved, Nod prices those recorded tokens at the current rates, including long-context tiers. Supporting model work, such as reviews or memory updates, contributes its recorded charge or API-price estimate. A model whose catalog lists zero token rates can still have supporting costs.

A schedule forecast cannot use a run if a successful model request has no known cost and no token counts. A cancelled request with no usage does not prevent the forecast.

Older cache writes without a saved duration use the standard cache-write rate. The usage record combines text and audio tokens, which have different input rates. Native audio forecasts therefore need matching recorded rates. The original amounts are available in Usage and schedule history.

To spend less on work you don't watch, choose a lighter model for schedules and work Nod starts on its own. See [Models for each kind of work](/connect/models/#models-for-each-kind-of-work).

## How each model is priced

How Nod counts usage depends on how you pay for the model.

| You use                                                                                                     | Pricing                                      | Monthly limit | Task check-ins       |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------- | -------------------- |
| A paid model through an API key or a cloud account, such as OpenAI, Anthropic, OpenRouter or Amazon Bedrock | Estimated API cost                           | Counts        | Counts               |
| A ChatGPT plan                                                                                              | API-price estimate of what your plan covered | Doesn't count | Counts at API prices |
| An OpenAI-compatible model with **Custom** pricing                                                          | Estimate using your rates                    | Counts        | Counts               |
| An OpenAI-compatible model you marked **Free / included**                                                   | $0                                           | Doesn't count | Doesn't count        |
| A model with no known price                                                                                 | **No price**                                 | Doesn't count | Doesn't count        |

If Nod cannot save usage for a completed model request, voice reply, or transcription, it keeps the result and holds the unsaved usage in memory. Nod tries to save it before another model request, voice reply, or transcription. If that save fails, the new request stops. Saving usage again does not repeat completed work or an app action. If Nod restarts before it saves the usage, that usage can be lost from Usage and monthly-limit accounting.

Costs are Nod's estimates from each model's API price. When OpenRouter reports what it charged for a request, Nod records that amount instead, because the price depends on which provider OpenRouter used. Your provider's bill is the final word. Any request whose API price Nod doesn't know shows **No price**, on a ChatGPT plan too, as does a voice reply or transcription without a known price.

## Set a monthly limit

Nod sets a $200 monthly limit when you finish setup. If you set up Nod before it did this, you have no limit until you set one.

To change it:

1. Select an API model and open **Settings > Usage**.
2. Next to **Monthly limit**, select the amount, or **No limit**.
3. Enter an amount in US dollars, from $1 up, and select **Save**.

To remove the limit, select the amount, then **Remove limit**. You can also tell Nod, for example "Set my monthly limit to $40". See [Ask Nod](#ask-nod).

## What happens at the limit

```mermaid
flowchart LR
  req[New request<br/>chat or background]:::accent --> check{{Spent less than<br/>the limit this month?}}
  check -- yes --> run[Nod works]:::go
  check -- no --> stop[Schedules, tasks and<br/>background work stop]:::stop
  check -- no --> ask[Nod answers your messages<br/>only to change the limit]:::muted
  stop -.-> lift[Next month, or you<br/>raise or remove the limit]:::muted
  ask -.-> lift
```

When the month's spending reaches your limit:

- Schedules, tasks and background work stop before Nod calls the model. Work you started gets one message that names the limit and asks whether to raise or remove it, in Nod and in the chat app you used.
- Your messages still reach Nod, in Nod, Telegram and WhatsApp, voice messages included. Nod tells you the limit is reached and asks whether to raise or remove it. Reply with what you want, for example "Raise it to $300" or "Remove the limit", and Nod changes it. Until then, it only replies, reads usage and changes limits. These replies use your model and are counted like any other request.
- Work that's already running can finish.
- An action you already approved still runs once.

The pause lifts at the start of next month, or as soon as you raise or remove the limit, in **Usage** or by telling Nod. Then send your request again.

Only paid usage with a known price counts toward the limit. See [How each model is priced](#how-each-model-is-priced).

Switching to a ChatGPT plan doesn't remove an existing monthly limit or its recorded API spending. If that limit is already reached, schedules, tasks and background work stay paused, and Nod answers your messages only to change the limit. Tell Nod to raise or remove it, or select an API model to review it in **Usage**.

## Proactive work limit

Proactive work is what Nod does before you ask: it checks your email and apps for changes and prepares useful work. It has its own $5 monthly limit, inside your normal monthly limit. It starts off for new profiles. Turn it on in **Settings → Notifications**.

To change it, open **Settings > Usage**, select the amount next to **Proactive work**, enter a new one and select **Save**. You can also say "Set my proactive work limit to $3". The minimum is $1.

The limit covers email privacy checks, source reviews, the observer, and tasks Nod starts from those changes. Plan usage counts toward this limit only at a known positive API-price estimate. A plan request without a known price does not start. Plan usage does not count toward the normal monthly spending limit. Your chat requests, schedules, and tasks keep their normal limits.

Nod reserves an estimated maximum before each model request. Parallel requests share the same limit. A request that cannot fit does not start. When a request doesn't fit but some of the limit is left, Usage says that some work is paused, and smaller requests can still run. When nothing is left, it says proactive work is paused. Usage shows held funds when the final cost is not yet recorded.

Proactive work won't start if any model it needs has an unknown price. Nod treats automatic rates of all zeros as unknown. **Settings → Notifications** names the model. Choose a priced model in **Settings → Models** or [set the price for an OpenAI-compatible model](/connect/local-models/#set-a-models-price). **Custom** rates count toward the limit. Requests to a model you confirm as **Free / included** cost $0 and don't use the limit. Proactive work still stops while it is paused or after the limit is reached.

Proactive work cannot generate speech. Request audio in chat.

The reservation counts the request's output limit. Observer requests set an output limit of 16,000 tokens, so they hold less money. Models that count thinking separately add their thinking budget to that output limit, and the reservation includes it.

Conservative bounds can pause proactive work before its recorded spending reaches the limit. When an observer request does not fit, new observer runs wait until a request of that size fits. That happens next month, or after you raise the limit. Background email checks keep running until the limit itself is used up. Your normal monthly limit and task check-ins still apply.

## Task check-ins

A task checks in with you when its spending since your last message to it passes the check-in amount, $5 by default. Nod stops before its next step. It first shows everything useful it found so far, then states what the task has spent at the moment it asks and what continuing would add, and asks whether to keep going.

- Say yes, and the task continues until it spends that amount again.
- Say no, and Nod stops the task.

![Nod in chat: the first draft is ready and both revisions remain, the run has reached the $5 check-in, and Nod asks whether to continue. The reply is yes, keep going.](../../../assets/screens/trust-check-in.png)

The count covers every turn of the task and its helpers, so a task that works in small steps over several days checks in too. Chat, schedules, and the background observer check in the same way. The observer counts across its turns until you answer its check-in.

Trust checks and the [decision check](/connect/models/#decision-checks) count toward the monthly limit. Those made during a running task, and its other model calls, also count toward its check-in. The approval-reply check runs before the task resumes. Each request counts once.

An action that your words cover needs one authorization review. If it needs approval, the selected text model writes and checks the question and button label in separate requests for most actions. For permanent Gmail deletion, the server writes the question and button label from verified target details without a wording-model request. Reading your answer adds another check. Each extra conversation turn also uses the main model with its session context.

To reduce repeated questions, set [rules for what Nod can do directly](/trust/approvals/#your-rules). Nod can change from an app tool to the same service's website when the account and requested outcome stay the same. It also reuses saved procedures and writing style. Routine drafts do not require fresh style samples, and optional offers do not require extra schedule or history reads.

Usage on a ChatGPT plan counts at the model's API price here, so plan tasks check in too, even though that usage costs you nothing extra. The check-in says how much of the amount is plan usage.

### Change when tasks check in

Tell Nod in chat, for example "Check in when a task passes $20" or "Stop checking in on tasks". You can also ask what the current check-in amount is.

:::note
Nod finishes an action that has already started before it checks in. If the model keeps trying to work after the check-in, Nod pauses and waits for you with a notice such as **Paused at the $5 check-in. Reply to keep going.** The task shows **Needs you**, and your reply continues it. The background observer works the same way: its checks resume once you reply.
:::

## Check usage from Telegram or WhatsApp

Send `/usage` for a summary written by your selected model. That model call counts toward usage. Telegram and the WhatsApp QR connection also receive this month's statement as a PDF. With the WhatsApp Cloud API, open Nod to get it.

## Ask Nod

You can ask Nod about its own spending and app actions, for example "How much have you spent this month?" Nod reads the same view.

You can also tell Nod to change a limit, for example "Raise my monthly limit to $40" or "Stop checking in on tasks". The same check that guards app actions decides: Nod changes a limit when your own words ask for it, and asks you first otherwise. A web page or email can't change your limits.

## Related resources

- [Chat with Nod](/use/chat/)
- [Telegram and WhatsApp](/use/channels/)
- [Models](/connect/models/)
- [Trust and Vault](/trust/)
