import { botPath } from './bots';
import { navigate } from './navigation';

export function openWork(kind: 'schedule' | 'task', id?: string, botId?: string | null) {
  const open = () =>
    !window.dispatchEvent(
      new CustomEvent(`nod:open-${kind}`, {
        cancelable: true,
        detail: kind === 'task' ? { taskId: id } : { scheduleId: id },
      }),
    );
  const home = botId ? botPath(botId) : '/';
  if (!id || window.location.pathname === home) {
    open();
    return;
  }
  navigate(home, () => {
    let frames = 60;
    const retry = () => {
      if (window.location.pathname !== home || open()) return;
      if (--frames > 0) requestAnimationFrame(retry);
    };
    requestAnimationFrame(retry);
  });
}
