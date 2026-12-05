import type { GroupId } from './form-model.ts'

export const SETTINGS_TABS = ['routing', 'usage', 'advanced'] as const
export type SettingsTab = typeof SETTINGS_TABS[number]

/** Validation follows the group to its owning tab, including top-level rows. */
export function tabForGroup(group: GroupId | null): SettingsTab {
  if (group === 'usage') return 'usage'
  if (group === 'version' || group === 'models') return 'advanced'
  return 'routing'
}

/** Automatic-activation tabs wrap on arrows and support first/last shortcuts. */
export function tabForKey(current: SettingsTab, key: string): SettingsTab | null {
  const index = SETTINGS_TABS.indexOf(current)
  if (key === 'Home') return SETTINGS_TABS[0]
  if (key === 'End') return SETTINGS_TABS[SETTINGS_TABS.length - 1]!
  if (key === 'ArrowRight') return SETTINGS_TABS[(index + 1) % SETTINGS_TABS.length]!
  if (key === 'ArrowLeft') return SETTINGS_TABS[(index + SETTINGS_TABS.length - 1) % SETTINGS_TABS.length]!
  return null
}
