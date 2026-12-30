import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { formatShortcut } from './ui';
import { Check } from 'lucide-react';

export type MenuEntry = {
  label: string;
  action: () => void;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  leading?: ReactNode;
  checked?: boolean;
  shortcut?: string;
};

export function copyShortcut(event: KeyboardEvent, entries: MenuEntry[]) {
  if (event.defaultPrevented || event.altKey || !(event.ctrlKey || event.metaKey) ||
    event.nativeEvent.isComposing || event.key.toLowerCase() !== 'c') return;
  const shortcut = formatShortcut(event.shiftKey ? ['mod', 'shift', 'C'] : ['mod', 'C']);
  const entry = entries.find(item => !item.disabled && item.shortcut === shortcut);
  if (!entry) return;
  event.preventDefault();
  if (!event.repeat) entry.action();
  return true;
}

type MenuPosition = { x: number; y: number; anchor: HTMLElement; entries: MenuEntry[]; toggledByAnchor?: boolean };

export function useContextMenu(label: string) {
  const [menu, setMenu] = useState<MenuPosition>();
  return {
    open(anchor: HTMLElement, entries: MenuEntry[]) {
      const rect = anchor.getBoundingClientRect();
      setMenu(current => current?.anchor === anchor ? undefined : { x: rect.left, y: rect.bottom + 5, anchor, entries, toggledByAnchor: true });
    },
    show(event: MouseEvent<HTMLElement>, entries: MenuEntry[]) {
      event.preventDefault();
      event.stopPropagation();
      const anchor = event.currentTarget;
      const rect = anchor.getBoundingClientRect();
      setMenu({ x: event.clientX || rect.left, y: event.clientY || rect.bottom, anchor, entries });
    },
    element: menu && <Menu label={label} {...menu} close={() => setMenu(undefined)} />,
  };
}

function Menu({ x, y, anchor, entries, toggledByAnchor, close, label }: MenuPosition & { close: () => void; label: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    element.style.left = Math.max(8, Math.min(x, window.innerWidth - element.offsetWidth - 8)) + 'px';
    element.style.top = Math.max(8, Math.min(y, window.innerHeight - element.offsetHeight - 8)) + 'px';
    (element.querySelector<HTMLButtonElement>('button[aria-checked="true"]:not(:disabled)')
      ?? element.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!element.contains(event.target as Node) && !(toggledByAnchor && anchor.contains(event.target as Node))) close();
    };
    const resize = () => close();
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', resize);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', resize);
    };
  }, [x, y, anchor, entries, toggledByAnchor]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className="pg-context-menu"
      onKeyDown={event => {
        if (event.key === 'Escape' || event.key === 'Tab' || copyShortcut(event, entries)) {
          event.preventDefault();
          close();
          anchor.focus();
        }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const buttons = Array.from(ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }}
    >
      {entries.map(entry => (
        <div key={entry.label} className={entry.separator ? 'pg-menu-divider' : undefined}>
          <button
            role={entry.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={entry.checked}
            type="button"
            disabled={entry.disabled}
            className={entry.danger ? 'pg-menu-danger' : undefined}
            onClick={() => { close(); anchor.focus(); entry.action(); }}
          >
            {entry.leading}
            <span className="menu-label">{entry.label}</span>
            {entry.shortcut && <kbd className="menu-shortcut">{entry.shortcut}</kbd>}
            {entry.checked && <Check size={13} aria-hidden="true" className="menu-selected" />}
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
