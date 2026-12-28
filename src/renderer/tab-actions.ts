import type { MenuEntry } from './ContextMenu';

export function tabCloseEntries(ids: string[], id: string, close: (targets: string[]) => void, busyId?: string): MenuEntry[] {
  const index = ids.indexOf(id);
  const entry = (label: string, targets: string[], separator = false): MenuEntry => ({
    label, action: () => close(targets), disabled: !targets.length || (!!busyId && targets.includes(busyId)), separator,
  });
  return [
    entry('关闭此标签', [id]),
    entry('关闭其他标签', ids.filter(value => value !== id), true),
    entry('关闭左侧标签', ids.slice(0, index)),
    entry('关闭右侧标签', ids.slice(index + 1)),
    entry('关闭所有标签', ids, true),
  ];
}
