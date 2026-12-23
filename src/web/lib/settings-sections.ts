export const settingsSections = [
  { id: 'general', path: '/settings' },
  { id: 'notifications', path: '/settings/notifications' },
  { id: 'models', path: '/settings/models' },
  { id: 'voice', path: '/settings/voice' },
  { id: 'memory', path: '/settings/memory' },
  { id: 'skills', path: '/settings/skills' },
  { id: 'computer', path: '/settings/computer-use' },
  { id: 'privacy', path: '/settings/privacy' },
  { id: 'usage', path: '/usage' },
  { id: 'vault', path: '/vault' },
] as const;

export function isSettingsPage(path: string) {
  return settingsSections.some((section) => section.path === path);
}
