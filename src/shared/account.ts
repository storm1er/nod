import type { Preferences } from './contracts';
import type { AnalyticsConfiguration } from './analytics';

export type AccountTheme = 'system' | 'light' | 'dark';
export const toolOutputRetentionOptions = [0, 7, 30, 90] as const;
export type ToolOutputRetentionDays = (typeof toolOutputRetentionOptions)[number];

export interface AccountUser {
  id: string;
  name: string;
  email: string | null;
  avatarUrl: string | null;
}

export interface AccountSettings {
  theme: AccountTheme;
  onboardingCompleted: boolean;
  usageData: boolean;
  traces: boolean;
  teamBotsNotified: boolean;
  teamBotsDismissed: boolean;
  botsIntroSeen: boolean;
  toolOutputRetentionDays: ToolOutputRetentionDays;
}

export interface SessionResponse {
  analytics?: AnalyticsConfiguration;
  analyticsId?: string;
  user: AccountUser | null;
  settings: (AccountSettings & { usageDataRevision?: string }) | null;
  capabilities: {
    developer: boolean;
    turnTraces?: boolean;
    traces: boolean;
    updatesEmail: boolean;
  };
}

export interface AccountUpdate {
  theme?: AccountTheme;
  onboardingCompleted?: true;
  usageData?: boolean;
  traces?: boolean;
  teamBotsNotified?: true;
  teamBotsDismissed?: true;
  botsIntroSeen?: true;
  toolOutputRetentionDays?: ToolOutputRetentionDays;
}

export type AccountPreferences = Preferences;
