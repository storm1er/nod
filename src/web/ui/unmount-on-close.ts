import { useLayoutEffect, useRef } from 'react';

export function useUnmountOnClose(open: boolean | undefined) {
  const actions = useRef<{ unmount(): void; close(): void }>(null);
  useLayoutEffect(() => {
    if (open === false) actions.current?.unmount();
  }, [open]);
  return actions;
}
