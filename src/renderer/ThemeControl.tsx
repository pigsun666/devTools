import { useEffect, useState } from 'react';
import { Monitor, Moon, Palette, Sun } from 'lucide-react';
import { useContextMenu } from './ContextMenu';
import { IconButton } from './ui';

const options = [
  { id: 'dark', label: '深色', icon: Moon },
  { id: 'light', label: '浅色', icon: Sun },
] as const;

type ThemeId = typeof options[number]['id'];
type Theme = ThemeId | 'system';

const storageKey = 'devtools.appearance.theme';
const systemScheme = window.matchMedia('(prefers-color-scheme: dark)');

const legacyMap: Record<string, ThemeId> = {
  teal: 'dark',
  ocean: 'dark',
  violet: 'dark',
  dark: 'dark',
  light: 'light',
  sand: 'light',
};

function readTheme(): Theme {
  try {
    const value = localStorage.getItem(storageKey);
    if (value === 'system') return 'system';
    if (value && value in legacyMap) return legacyMap[value];
    return 'dark';
  } catch {
    return 'dark';
  }
}

export function resolveScheme(theme: Theme): ThemeId {
  return theme === 'system' ? (systemScheme.matches ? 'dark' : 'light') : theme;
}

function applyTheme(theme: Theme) {
  const effective = resolveScheme(theme);
  document.documentElement.dataset.theme = effective;
  void window.desktop?.setTitleBarTheme?.(effective).catch(() => undefined);
}

export function initializeTheme() {
  applyTheme(readTheme());
}

export function ThemeControl() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const menu = useContextMenu('主题配色');

  useEffect(() => {
    if (theme !== 'system') return;
    const update = () => applyTheme('system');
    systemScheme.addEventListener('change', update);
    update();
    return () => systemScheme.removeEventListener('change', update);
  }, [theme]);

  function choose(next: Theme) {
    applyTheme(next);
    setTheme(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      /* The selected theme still applies for this window. */
    }
  }

  const current = options.find(item => item.id === theme)?.label ?? '跟随系统';
  const ActiveIcon = theme === 'system' ? Monitor : theme === 'light' ? Sun : Palette;

  return (
    <>
      <IconButton
        icon={ActiveIcon}
        label="主题配色"
        title={`主题配色 · ${current}`}
        aria-haspopup="menu"
        aria-expanded={!!menu.element}
        onClick={event => menu.open(event.currentTarget, [
          ...options.map(item => {
            const Icon = item.icon;
            return {
              label: item.label,
              leading: <Icon size={14} aria-hidden="true" />,
              checked: theme === item.id,
              action: () => choose(item.id),
            };
          }),
          {
            label: '跟随系统',
            leading: <Monitor size={14} aria-hidden="true" />,
            checked: theme === 'system',
            separator: true,
            action: () => choose('system'),
          },
        ])}
      />
      {menu.element}
    </>
  );
}
