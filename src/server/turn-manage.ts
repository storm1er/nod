import { z } from 'zod';
import type { ModelSelection } from '../shared/models.ts';
import { untrustedBlock } from '../shared/untrusted.ts';
import type { createActivityLog } from './activity-log.ts';
import { turnOrigin, type createApprovals } from './approvals.ts';
import type { createChannels } from './channels.ts';
import { refresh } from './events.ts';
import type { registerFeedback } from './feedback.ts';
import type { createLearnedSkills } from './learned-skills.ts';
import { limitsInput, type createLedger } from './ledger.ts';
import type { createMemoryLearning } from './memory-learning.ts';
import type { createPersonalService } from './personal.ts';
import type { AddedSkills } from './added-skills.ts';
import { channelConnected } from './phone-offer.ts';
import type { createProactivity } from './proactivity.ts';
import { insertBugReportDraft, withTurnLock, type TurnRef } from './thread.ts';
import type { createTriage } from './triage.ts';
import { askedBecause, type createTrust } from './trust.ts';

type ApprovalsService = Awaited<ReturnType<typeof createApprovals>>;
type TrustService = ReturnType<typeof createTrust>;
type ProactivityService = ReturnType<typeof createProactivity>;
type FeedbackService = Awaited<ReturnType<typeof registerFeedback>>;
type LedgerService = ReturnType<typeof createLedger>;
type PersonalService = Awaited<ReturnType<typeof createPersonalService>>;
type TriageService = ReturnType<typeof createTriage>;
type LearnedSkillsService = ReturnType<typeof createLearnedSkills>;
type MemoryLearningService = ReturnType<typeof createMemoryLearning>;
type ChannelsService = Awaited<ReturnType<typeof createChannels>>;
type ActivityLogService = ReturnType<typeof createActivityLog>;

export interface TurnManageInput {
  sourceMessageId: string | null;
  admit?: (asks: boolean, read?: boolean) => Promise<void>;
  signal?: AbortSignal;
}

export function createTurnManage(options: {
  ownerId: string;
  getApprovals(): ApprovalsService;
  getTrust(): TrustService;
  getProactivity(): ProactivityService;
  readyDrafts(): FeedbackService;
  ledger: LedgerService;
  personal: PersonalService;
  triage: TriageService;
  describeModelChoice(input: Record<string, unknown>): Promise<Record<string, unknown> | undefined>;
  learnedSkills: LearnedSkillsService;
  addedSkills?: Pick<AddedSkills, 'draft'>;
  turnUsedSkills: Map<string, Set<string>>;
  learning: MemoryLearningService;
  getChannels(): ChannelsService | undefined;
  activityLog: ActivityLogService;
}) {
  const {
    ownerId,
    getApprovals,
    getTrust,
    getProactivity,
    readyDrafts,
    ledger,
    personal,
    triage,
    describeModelChoice,
    learnedSkills,
    addedSkills,
    turnUsedSkills,
    learning,
    getChannels,
    activityLog,
  } = options;

  return async function manage(
    turn: TurnRef,
    action: string,
    args: Record<string, unknown>,
    { admit, signal, ...provenance }: TurnManageInput,
  ): Promise<unknown> {
    if (action === 'prepared_list')
      return untrustedBlock('prepared work', JSON.stringify(await getProactivity().prepared(args)));
    if (action === 'prepared_update') {
      const { id, state, snoozedUntil, feedback } = await getProactivity().control(args, turn);
      return { id, state, snoozedUntil, feedback };
    }
    if (action === 'bug_report_draft' || action === 'bug_report_send') {
      if (!readyDrafts().configured)
        return 'Bug reports cannot be sent from this Nod. Describe the problem in your reply instead.';
    }
    if (action === 'bug_report_draft') {
      const { summary } = z.object({ summary: z.string().trim().min(1).max(4000) }).parse(args);
      await withTurnLock(turn.turnId, (client) => insertBugReportDraft(client, turn, '', summary));
      refresh();
      return 'The owner now sees this bug report with a Send report button, or can reply "send" in a chat app. Do not repeat the summary.';
    }
    if (action === 'bug_report_send') {
      const draft = await readyDrafts().draftFor(turn.threadId, provenance.sourceMessageId);
      if (!draft)
        throw new Error(
          'No unsent bug report is waiting in this conversation. Draft one with bug_report_draft first.',
        );
      if (draft.sent) return { status: 'already_sent', receipt: draft.sent };
      const input = { draftId: draft.id, summary: draft.summary };
      const verdict = await getTrust().check(turn, 'NOD_bug_report_send', input, signal);
      return getApprovals().request(turn, 'NOD_bug_report_send', input, {
        ...provenance,
        signal,
        allowed: !verdict.confirm,
        ...(verdict.confirm ? {} : { basis: verdict.basis }),
        admit,
        details: verdict.confirm ? askedBecause(verdict) : {},
      });
    }
    if (action === 'limits_update') {
      const input = limitsInput.parse(args);
      const verdict = await getTrust().check(turn, 'NOD_limits_update', input, signal);
      return getApprovals().request(turn, 'NOD_limits_update', input, {
        ...provenance,
        signal,
        allowed: !verdict.confirm,
        ...(verdict.confirm ? {} : { basis: verdict.basis }),
        admit,
        details: {
          current: await ledger.limits(),
          ...(verdict.confirm ? askedBecause(verdict) : {}),
        },
      });
    }
    if (
      [
        'notification_preferences_update',
        'model_select',
        'schedule_create',
        'schedule_update',
        'schedule_pause',
      ].includes(action)
    ) {
      if (action === 'schedule_create' && (await turnOrigin(turn.turnId))?.source === 'schedule')
        throw new Error(
          'A scheduled run cannot create schedules. Do the work this schedule asks for in this run instead.',
        );
      const prepared = action.startsWith('schedule_')
        ? await personal.prepareScheduleChange(action, args)
        : undefined;
      const input: Record<string, unknown> =
        prepared?.input ?? (await personal.validateReview(action, args));
      const current = prepared?.before ?? undefined;
      if (action === 'schedule_pause' && current?.enabled === false)
        return personal.getSchedule(String(input.id));
      const preferences =
        action === 'notification_preferences_update' ? await triage.getPreferences() : undefined;
      const rule = 'notificationRule' in input ? preferences?.notificationRule : undefined;
      const rules = 'rules' in input ? preferences?.rules : undefined;
      const targetModel =
        action === 'model_select'
          ? await describeModelChoice(input)
          : action === 'schedule_create' && input.model
            ? await describeModelChoice({
                scope: 'schedule',
                ...(input.model as ModelSelection),
              })
            : undefined;
      const verdict = await getTrust().check(
        turn,
        `NOD_${action}`,
        {
          ...input,
          ...(prepared?.botName ? { botName: prepared.botName } : {}),
          ...(targetModel ? { targetModel } : {}),
          ...(current ? { currentSchedule: current } : {}),
          ...(rule === undefined ? {} : { currentNotificationRule: rule }),
          ...(rules === undefined ? {} : { currentRules: rules }),
        },
        signal,
        prepared,
      );
      return getApprovals().request(turn, `NOD_${action}`, input, {
        ...provenance,
        signal,
        allowed: !verdict.confirm,
        ...(verdict.confirm ? {} : { basis: verdict.basis }),
        admit,
        instructionChange: verdict.instructionChange,
        expectedRevision: prepared?.revision,
        validate: prepared?.before
          ? async (client) => {
              const current = (
                await client.query(
                  'SELECT revision FROM schedules WHERE id=$1 AND owner_id=$2 FOR SHARE',
                  [input.id, ownerId],
                )
              ).rows[0];
              if (current?.revision !== prepared.revision)
                throw Object.assign(
                  new Error('The schedule changed. Review it before asking again.'),
                  { statusCode: 409 },
                );
            }
          : undefined,
        details: {
          ...(prepared?.botName ? { botName: prepared.botName } : {}),
          ...(targetModel ? { targetModel } : {}),
          ...(verdict.confirm ? askedBecause(verdict) : {}),
          ...(current ? { schedule: current } : {}),
          ...(rule === undefined ? {} : { currentNotificationRule: rule }),
          ...(rules === undefined ? {} : { currentRules: rules }),
        },
      });
    }
    if (action === 'memory_forget' || action === 'memory_control') {
      const origin = await turnOrigin(turn.turnId);
      const input = await personal.reviewMemory(action, args, {
        ...provenance,
        turnId: turn.turnId,
        ownerRooted: origin?.source === 'user',
      });
      const verdict = await getTrust().check(turn, `NOD_${action}`, input, signal);
      return getApprovals().request(turn, `NOD_${action}`, input, {
        ...provenance,
        signal,
        allowed: !verdict.confirm,
        ...(verdict.confirm ? {} : { basis: verdict.basis }),
        admit,
        details: verdict.confirm ? askedBecause(verdict) : {},
      });
    }
    if (action === 'skill_add') {
      const origin = await turnOrigin(turn.turnId);
      if (origin?.source !== 'user' || !provenance.sourceMessageId)
        throw new Error('Only a chat message from the owner can add a skill.');
      if (!addedSkills) throw new Error('Adding skills is unavailable.');
      const { action: _action, ...input } = args;
      const { args: draft, message } = await addedSkills.draft(
        input,
        turn,
        (operation) => withTurnLock(turn.turnId, operation),
        signal,
      );
      return getApprovals().request(turn, 'NOD_skill_add', draft, {
        ...provenance,
        signal,
        admit,
        presentation: {
          question: message,
          action: draft.replaces ? 'Update' : 'Add',
          decline: 'Cancel',
        },
      });
    }
    if (action === 'skill_read') {
      const name = String(args.name);
      const result = await learnedSkills.read(name, turn.chat ? 'bot' : 'nod');
      let used = turnUsedSkills.get(turn.turnId);
      if (!used) {
        used = new Set();
        turnUsedSkills.set(turn.turnId, used);
      }
      used.add(name);
      return result;
    }
    if (action === 'skill_overlays') {
      const overlays = await learnedSkills.overlayFor(String(args.name));
      if (overlays?.length) {
        let used = turnUsedSkills.get(turn.turnId);
        if (!used) {
          used = new Set();
          turnUsedSkills.set(turn.turnId, used);
        }
        for (const overlay of overlays) used.add(overlay.name);
      }
      return overlays;
    }
    const turnLock = signal ? { turnId: turn.turnId, signal } : turn.turnId;
    if (action === 'skill_save' || action === 'skill_patch') {
      const origin = await turnOrigin(turn.turnId);
      if (!origin || !['user', 'schedule', 'task'].includes(origin.source))
        throw new Error(
          'Only work the owner started, in chat, a task or a schedule, can save a skill.',
        );
      await admit?.(false);
      return learnedSkills.learn(
        args,
        turn.turnId,
        (write) => withTurnLock(turnLock, write),
        signal,
        'agent',
        turn.chat ? 'bot' : 'nod',
      );
    }
    await admit?.(false);
    if (action === 'memory_learn') {
      const origin = await turnOrigin(turn.turnId);
      if (!origin || !['user', 'task'].includes(origin.source))
        throw new Error('Only work the owner started, in chat or a task, can save to memory.');
      return learning.remember(
        args,
        provenance.sourceMessageId,
        (write) => withTurnLock(turnLock, write),
        signal,
      );
    }
    if (action === 'channels_get')
      return untrustedBlock(
        'channels',
        JSON.stringify(
          (await getChannels()?.status())?.map((channel) => ({
            channel: channel.provider,
            connected: channelConnected(channel),
            ...(channel.error ? { error: channel.error } : {}),
            lastMessageFromOwner: channel.lastMessageAt,
          })) ?? [],
        ),
      );
    if (action === 'usage_get')
      return untrustedBlock(
        'usage',
        JSON.stringify(
          Object.keys(args).length ? await activityLog.read(args, 200) : await ledger.read(),
        ),
      );
    const source = { ...provenance, turnId: turn.turnId };
    if (action === 'schedule_record_observation')
      return withTurnLock(turnLock, (client) => personal.manage(action, args, source, { client }));
    return personal.manage(action, args, source);
  };
}
