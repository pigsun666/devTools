import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { Button } from '../ui';

export function ColumnPickerField({
  value,
  options,
  disabled,
  placeholder = '选择字段…',
  emptyMessage = '暂无可选字段',
  ariaLabel,
  hasError,
  errorTitle,
  onChange,
}: {
  value: string[];
  options: string[];
  disabled?: boolean;
  placeholder?: string;
  emptyMessage?: string;
  ariaLabel: string;
  hasError?: boolean;
  errorTitle?: string;
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const pop = popoverRef.current;
    const width = Math.max(220, Math.min(320, rect.width + 60));
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < 200 && spaceAbove > spaceBelow;
    pop.style.width = `${width}px`;
    pop.style.left = `${left}px`;
    if (openUp) {
      pop.style.top = 'auto';
      pop.style.bottom = `${window.innerHeight - rect.top + 4}px`;
      pop.style.maxHeight = `${Math.min(280, spaceAbove)}px`;
    } else {
      pop.style.bottom = 'auto';
      pop.style.top = `${rect.bottom + 4}px`;
      pop.style.maxHeight = `${Math.min(280, spaceBelow)}px`;
    }

    const onDown = (event: PointerEvent) => {
      if (!pop.contains(event.target as Node) && !triggerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function toggle(col: string) {
    if (value.includes(col)) onChange(value.filter(item => item !== col));
    else onChange([...value, col]);
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        title={errorTitle || (value.length ? value.join(', ') : placeholder)}
        className={`pg-picker-trigger${hasError ? ' has-error' : ''}${value.length ? '' : ' is-empty'}`}
        onClick={() => setOpen(v => !v)}
      >
        <span>{value.length ? value.join(', ') : placeholder}</span>
        <ChevronDown size={12} aria-hidden />
      </button>
      {open && createPortal(
        <div ref={popoverRef} className="pg-col-picker-popover" role="dialog" aria-label={ariaLabel}>
          <div className="pg-col-picker-list scroll">
            {!options.length ? (
              <p className="pg-tree-message">{emptyMessage}</p>
            ) : options.map(opt => {
              const order = value.indexOf(opt);
              const checked = order >= 0;
              return (
                <button
                  key={opt}
                  type="button"
                  className={`pg-col-picker-item${checked ? ' is-selected' : ''}`}
                  onClick={() => toggle(opt)}
                >
                  <span className="pg-col-picker-check">{checked ? <Check size={12} /> : null}</span>
                  <span className="pg-col-picker-name">{opt}</span>
                  {checked && <span className="pg-col-picker-order">{order + 1}</span>}
                </button>
              );
            })}
          </div>
          <div className="pg-col-picker-footer">
            <Button size="sm" kind="ghost" disabled={!value.length} onClick={() => onChange([])}>清空</Button>
            <Button size="sm" kind="primary" onClick={() => setOpen(false)}>完成</Button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
