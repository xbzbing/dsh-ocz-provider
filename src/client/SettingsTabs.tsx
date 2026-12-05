import { useRef, type ReactNode } from 'react'
import type { IpPoolKey } from './locales.ts'
import type { IpPoolCardLocale } from './types.ts'
import { SETTINGS_TABS, tabForKey, type SettingsTab } from './settings-navigation.ts'
import styles from './form.module.css'

const LABELS: Record<SettingsTab, IpPoolKey> = {
  routing: 'settingsTabRouting',
  usage: 'settingsTabUsage',
  advanced: 'settingsTabAdvanced',
}

export function SettingsTabs({ id, active, onChange, t }: {
  id: string
  active: SettingsTab
  onChange: (tab: SettingsTab) => void
  t: IpPoolCardLocale
}): ReactNode {
  const buttons = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({})
  return (
    <div className={styles.tabs} role="tablist" aria-label={t('settingsTabsLabel')}>
      {SETTINGS_TABS.map((tab) => (
        <button
          key={tab}
          ref={(button) => { buttons.current[tab] = button }}
          id={`${id}-tab-${tab}`}
          className={styles.tab}
          type="button"
          role="tab"
          aria-selected={active === tab}
          aria-controls={`${id}-panel-${tab}`}
          tabIndex={active === tab ? 0 : -1}
          onClick={() => onChange(tab)}
          onKeyDown={(event) => {
            const next = tabForKey(tab, event.key)
            if (next === null) return
            event.preventDefault()
            onChange(next)
            buttons.current[next]?.focus()
          }}
        >
          {t(LABELS[tab])}
        </button>
      ))}
    </div>
  )
}
