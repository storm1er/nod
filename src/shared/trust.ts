import type { TFunction } from 'i18next';
import type { WorkspaceCommand } from './contracts.ts';

export type TrustSource = 'chat' | 'task' | 'started' | 'schedule' | 'event' | 'check' | 'resume';

export type TrustBecause =
  | { kind: 'message'; text: string; whole?: true }
  | { kind: 'schedule' | 'standing' | 'rule'; text: string }
  | { kind: 'approved' }
  | { kind: 'scheduleApproval' };

export const askReasons = [
  'unrequested',
  'rule',
  'background',
  'schedule',
  'check_failed',
  'answer_rejected',
] as const;
export type AskReason = (typeof askReasons)[number];

export const trustErrorClasses = [
  'Error',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'TimeoutError',
  'AbortError',
  'ModelServiceError',
] as const;
export type TrustErrorClass = (typeof trustErrorClasses)[number];

export const trustFailureCodes = [
  'decision_transport',
  'decision_http',
  'decision_response',
  'decision_json',
  'decision_validation',
  'spending_limit',
] as const;
export type TrustFailureCode = (typeof trustFailureCodes)[number];

export const trustRejections = [
  'no_answer',
  'previous_instruction_unavailable',
  'missing_source',
  'invalid_source',
  'out_of_range',
  'not_authorizable',
  'read_disallowed',
  'source_unavailable',
  'replacement_requires_message',
] as const;
export type TrustRejection = (typeof trustRejections)[number];

export type TrustCheck =
  | { errorClass: TrustErrorClass; status?: number; code?: TrustFailureCode }
  | { rejection: TrustRejection };

export interface TrustAction {
  label: string;
  target?: string;
  because?: TrustBecause;
  read?: true;
}

export const trustStepPage = 200;

export interface TrustStep {
  at: string;
  kind: 'model' | 'action' | 'tool' | 'note' | 'reply';
  title: string;
  detail?: string;
  because?: TrustBecause;
  costUsd?: number;
  helper?: true;
  failed?: true;
  command?: Pick<WorkspaceCommand, 'id' | 'command' | 'state' | 'exitCode'> & { output?: string };
}

export function actionText(action: Pick<TrustAction, 'label' | 'target'>) {
  return action.target ? `${action.label} · ${action.target}` : action.label;
}

export function becauseText(reason: TrustBecause, t?: TFunction<'common'>) {
  if (t) {
    if (reason.kind === 'approved') return t('trustBecause.approved');
    if (reason.kind === 'scheduleApproval') return t('trustBecause.scheduleApproval');
    if (reason.kind === 'message' && reason.whole) return t('trustBecause.messageWhole');
    return t(`trustBecause.${reason.kind}`, { quote: `“${reason.text}”` });
  }
  if (reason.kind === 'approved') return 'You approved it';
  if (reason.kind === 'scheduleApproval') return 'You approved this schedule';
  if (reason.kind === 'message' && reason.whole) return 'You asked for it';
  const quote = `“${reason.text}”`;
  if (reason.kind === 'message') return `You said ${quote}`;
  if (reason.kind === 'schedule') return `Your schedule says ${quote}`;
  if (reason.kind === 'standing') return `Your standing instruction says ${quote}`;
  return `Your rule says ${quote}`;
}

export interface TrustModel {
  provider: string | null;
  model: string | null;
  billing: 'api' | 'plan';
}

export interface TrustEntry {
  id: string;
  messageId: string | null;
  at: string;
  title: string;
  source: TrustSource;
  channel: string;
  error: string | null;
  costUsd: number | null;
  models: TrustModel[];
  pricing?: 'plan' | 'unpriced';
  actions: TrustAction[];
}

export interface TrustPage {
  entries: TrustEntry[];
  next: { at: string; id: string } | null;
}

export interface TrustView extends TrustPage {
  week: { things: number; actions: number; spentUsd: number; planUsd: number };
  month: {
    start: string;
    timeZone?: string;
    days: number;
    elapsedDays: number;
    spentUsd: number;
    forecastUsd: number;
    planUsd: number;
    daily: number[];
    unpriced: boolean;
    planUsage: boolean;
    proactiveUsd: number;
  };
  limit: { monthlyUsd: number; reached: boolean } | null;
  taskUsd: number | null;
  preparation?: {
    monthlyUsd: number;
    spentUsd: number;
    reservedUsd?: number;
    reached: boolean;
    exhausted: boolean;
  };
}
