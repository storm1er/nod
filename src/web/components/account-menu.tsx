import type { AccountTheme, AccountUser } from '../../shared/account';
import type { settingsSections } from '../lib/settings-sections';

export type AccountTab = (typeof settingsSections)[number]['id'];
export interface AccountControls {
  user: AccountUser;
  theme: AccountTheme;
  usageData: boolean;
  traces?: boolean;
  teamBotsNotified: boolean;
  teamBotsDismissed: boolean;
  botsIntroSeen: boolean;
  saving: boolean;
  onSettings(tab: AccountTab, trigger?: HTMLElement): void;
  onTheme(theme: AccountTheme): Promise<void>;
  onUsageData(usageData: boolean): Promise<void>;
  onTraces(traces: boolean): Promise<void>;
  onTeamBotsNotify(): Promise<void>;
  onTeamBotsDismiss(): Promise<void>;
  onBotsIntroSeen(): Promise<void>;
}
