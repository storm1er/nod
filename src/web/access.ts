import { accessReady } from './bootstrap';
import { connectToServer, sessionStore } from './lib/session';
import { desktopSettingsAvailable } from './lib/desktop';
import type { LanguageCode } from '../shared/locales';
import './access.css';

const root = document.getElementById('root')!;
const template = (id: string) =>
  document.querySelector<HTMLTemplateElement>(id)!.content.cloneNode(true);

function initialAccessLanguage(select: HTMLSelectElement) {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem('nod.language');
  } catch {}
  const candidates = [stored, ...(navigator.languages ?? []), navigator.language, 'en'];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const code = candidate.toLowerCase().split('-')[0];
    if (Array.from(select.options).some((option) => option.value === code)) return code;
  }
  return 'en';
}

function showAccess() {
  const listeners = new AbortController();
  const { signal } = listeners;
  const page = template('#access') as DocumentFragment;
  const form = page.querySelector('form')!;
  const input = form.querySelector('input')!;
  const language = form.querySelector<HTMLSelectElement>('select[name="language"]')!;
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const connectLabel = submit.textContent;
  const toggle = form.querySelector<HTMLButtonElement>('.password-input-toggle')!;
  const revealIcon = toggle.firstElementChild!;
  const hideIcon = template('#hide-token');
  const title = form.querySelector('h1')!;
  const intro = form.querySelector('.server-access-header p')!;
  const tokenField = input.closest('.field')!;
  const tokenLabel = tokenField.querySelector<HTMLElement>('.field-label')!;
  const tokenHint = tokenField.querySelector<HTMLElement>('.field-hint')!;
  const languageField = language.closest('.field')!;
  const languageLabel = languageField.querySelector<HTMLElement>('.field-label')!;
  const languageHint = languageField.querySelector<HTMLElement>('.field-hint')!;
  const note = form.querySelector('.server-access-note')!;
  const privateNote = note.querySelector('span')!;
  const guide = note.querySelector('a')!;
  let accessI18n: typeof import('./lib/i18n') | undefined;
  const ready = import('./lib/i18n')
    .then((module) => {
      accessI18n = module;
      return module;
    })
    .catch(() => undefined);
  let languageEdited = false;
  let connecting = false;
  let timer: number | undefined;
  const toggleLabel = (visible: boolean) => {
    if (!accessI18n) return `${visible ? 'Hide' : 'Show'} ${tokenLabel.textContent ?? ''}`;
    return accessI18n.default.t('common:showHideAria', {
      action: accessI18n.default.t(`common:${visible ? 'hide' : 'show'}`),
      label: tokenLabel.textContent ?? '',
    });
  };
  function translate() {
    if (!accessI18n) return;
    const text = (key: string) => accessI18n!.default.t(`settings:${key}`);
    title.textContent = text('apps.connectToNod');
    intro.textContent = text('apps.serverIntro');
    tokenLabel.textContent = text('apps.tokenLabel');
    tokenHint.textContent = text('apps.tokenHint');
    languageLabel.textContent = text('appearance.language');
    languageHint.textContent = text('appearance.languageDescription');
    language.setAttribute('aria-label', text('appearance.language'));
    privateNote.textContent = text('apps.tokenPrivate');
    guide.textContent = text('apps.selfHostGuide');
    submit.textContent = connecting ? text('apps.connecting') : text('apps.connect');
    toggle.setAttribute('aria-label', toggleLabel(input.type === 'text'));
  }
  const languageChanged = () => translate();
  const tip = document.createElement('span');
  tip.className = 'tooltip-surface tooltip';
  tip.id = 'reveal-hint';
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('data-analytics-private', '');
  function closeTip() {
    clearTimeout(timer);
    tip.remove();
    toggle.removeAttribute('aria-describedby');
  }
  function openTip() {
    if (signal.aborted || toggle.disabled) return;
    tip.textContent = toggle.getAttribute('aria-label');
    document.body.append(tip);
    const bounds = toggle.getBoundingClientRect();
    tip.style.left =
      Math.max(
        8,
        Math.min(
          innerWidth - tip.offsetWidth - 8,
          bounds.left + (bounds.width - tip.offsetWidth) / 2,
        ),
      ) + 'px';
    tip.style.top =
      (bounds.top > tip.offsetHeight + 16 ? bounds.top - tip.offsetHeight - 8 : bounds.bottom + 8) +
      'px';
    toggle.setAttribute('aria-describedby', tip.id);
  }
  function reveal(visible: boolean) {
    closeTip();
    input.type = visible ? 'text' : 'password';
    toggle.setAttribute('aria-label', toggleLabel(visible));
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.replaceChildren(visible ? hideIcon.cloneNode(true) : revealIcon);
  }
  const hide = () => reveal(false);
  window.addEventListener('blur', hide, { signal });
  window.addEventListener(
    'focus',
    () => {
      if (!input.disabled && !sessionStore.getSnapshot().loading) void sessionStore.refresh();
    },
    { signal },
  );
  document.addEventListener('visibilitychange', hide, { signal });
  window.addEventListener('scroll', closeTip, { signal });
  window.addEventListener('resize', closeTip, { signal });
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape') closeTip();
    },
    { signal },
  );
  form.onreset = () => {
    hide();
    submit.disabled = true;
  };
  toggle.onpointerenter = (event) => {
    if (event.pointerType !== 'touch') timer = window.setTimeout(openTip, 100);
  };
  toggle.onpointerleave = toggle.onblur = closeTip;
  toggle.onfocus = () => {
    if (toggle.matches(':focus-visible')) openTip();
  };
  toggle.onclick = () => reveal(input.type === 'password');
  const update = () => {
    submit.disabled = input.disabled || !input.value.trim();
  };
  input.oninput = input.onchange = update;
  language.onchange = () => {
    const next = language.value;
    if (!Array.from(language.options).some((option) => option.value === next)) return;
    languageEdited = true;
    void ready.then((module) => module?.setUiLanguage(next as LanguageCode));
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    const code = language.value as LanguageCode;
    if (input.disabled || !input.value.trim()) return;
    hide();
    connecting = true;
    input.disabled = toggle.disabled = language.disabled = submit.disabled = true;
    const module = await ready;
    if (signal.aborted) return;
    submit.textContent = module ? module.default.t('settings:apps.connecting') : 'Connecting…';
    form.querySelector('[role="alert"]')?.remove();
    const error = await connectToServer(input.value, sessionStore.refresh, {
      code,
      changed: languageEdited,
    });
    if (signal.aborted) return;
    if (error) {
      submit.before(template('#access-error'));
      form.querySelector('[role="alert"]')!.textContent = error;
    }
    connecting = false;
    input.disabled = toggle.disabled = language.disabled = false;
    submit.disabled = !input.value.trim();
    submit.textContent = module ? module.default.t('settings:apps.connect') : connectLabel;
  };
  root.replaceChildren(page);
  language.value = initialAccessLanguage(language);
  void ready.then((module) => {
    if (signal.aborted || !module) return;
    if (!languageEdited) language.value = module.currentLanguage();
    translate();
    module.default.on('languageChanged', languageChanged);
  });
  update();
  return () => {
    listeners.abort();
    accessI18n?.default.off('languageChanged', languageChanged);
    input.value = '';
    closeTip();
    root.replaceChildren();
  };
}

void accessReady.then(() => {
  let close: (() => void) | undefined;
  function start() {
    const state = sessionStore.getSnapshot();
    if (state.loading) return;
    if (
      state.locked &&
      !desktopSettingsAvailable() &&
      !/^\/privacy\/?$/.test(location.pathname) &&
      !import.meta.env.DEV
    ) {
      close ??= showAccess();
      return;
    }
    stop();
    close?.();
    const status = document.createElement('p');
    status.className = 'access-loading';
    status.setAttribute('role', 'status');
    status.textContent = 'Opening Nod…';
    root.replaceChildren(status);
    void import('./main').catch(() => {
      const retry = document.createElement('button');
      retry.className = 'access-loading button button-primary button-default';
      retry.textContent = 'Nod could not load. Reload Nod.';
      retry.onclick = () => location.reload();
      root.replaceChildren(retry);
    });
  }
  const stop = sessionStore.subscribe(start);
  start();
});
