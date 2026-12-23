import type { AccountTheme, AccountUser, ToolOutputRetentionDays } from '../../shared/account';
import type { settingsSections } from '../lib/settings-sections';

export type AccountTab = (typeof settingsSections)[number]['id'];
export interface AccountControls {
  user: AccountUser;
  analyticsId?: string;
  theme: AccountTheme;
  usageData: boolean;
  traces?: boolean;
  teamBotsNotified: boolean;
  teamBotsDismissed: boolean;
  botsIntroSeen: boolean;
  toolOutputRetentionDays?: ToolOutputRetentionDays;
  saving: boolean;
  onSettings(tab: AccountTab, trigger?: HTMLElement): void;
  onTheme(theme: AccountTheme): Promise<void>;
  onUsageData(usageData: boolean): Promise<void>;
  onTraces(traces: boolean): Promise<void>;
  onTeamBotsNotify(): Promise<void>;
  onTeamBotsDismiss(): Promise<void>;
  onBotsIntroSeen(): Promise<void>;
  onToolOutputRetention?(days: ToolOutputRetentionDays): Promise<void>;
}
