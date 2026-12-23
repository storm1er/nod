import { useEffect, useRef } from 'react';
import { arrivedByLink } from '../lib/navigation';

const keyHere = (): string => window.history.state?.nodEntry ?? '';

export function useHistoryEntry<T extends object>(
  detail: T | null,
  show: (detail: T | null) => void,
) {
  const latest = useRef({ detail, show });
  latest.current = { detail, show };
  const entries = useRef(new Map<string, { path: string; detail: T }>());
  const current = useRef('');
  const open = detail !== null;
  useEffect(() => {
    const here = () => {
      const entry = entries.current.get(keyHere());
      return entry?.path === window.location.pathname ? entry : undefined;
    };
    const enter = () => {
      if (!latest.current.detail) return;
      current.current = crypto.randomUUID();
      entries.current.set(current.current, {
        path: window.location.pathname,
        detail: latest.current.detail,
      });
      window.history.pushState({ nodEntry: current.current }, '');
    };
    const update = () => {
      const entry = here();
      if (entry) {
        if (keyHere() === current.current) return;
        current.current = keyHere();
        latest.current.show(entry.detail);
      } else if (open && entries.current.get(current.current)?.path === window.location.pathname) {
        if (arrivedByLink()) enter();
        else latest.current.show(null);
      }
    };
    if (latest.current.detail) {
      const key = keyHere();
      if (key && !entries.current.has(key))
        entries.current.set(key, { path: window.location.pathname, detail: latest.current.detail });
      if (here()) current.current = key;
      else enter();
    }
    window.addEventListener('popstate', update);
    return () => {
      window.removeEventListener('popstate', update);
      if (!open || latest.current.detail) return;
      if (current.current && keyHere() === current.current) window.history.back();
      current.current = '';
    };
  }, [open]);
  useEffect(() => {
    const entry = entries.current.get(current.current);
    if (entry && detail) entry.detail = detail;
  });
}
