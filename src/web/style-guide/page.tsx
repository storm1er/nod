import './page.css';
import '../components/action-card.css';
import '../components/bots.css';
import '../components/desktop-update-toast.css';
import '../components/integration-card.css';
import '../components/account-settings.css';
import '../ui/time-picker.css';
import '../pages/chat.css';
import '../components/answer-choices.css';
import '../components/artifact-drawer.css';
import '../components/bot-avatar.css';
import '../components/bot-mentions.css';
import '../components/bot-settings.css';
import '../components/bot-work.css';
import '../components/brand.css';
import '../components/bug-report-card.css';
import '../components/chat-search.css';
import '../components/chat-tools.css';
import '../components/choice.css';
import '../components/clay-avatar-dialog.css';
import '../components/composer.css';
import '../components/desktop-update-button.css';
import '../components/feedback-diagnostics.css';
import '../components/feedback-discovery.css';
import '../components/inline-name.css';
import '../components/live-line.css';
import '../components/media-players.css';
import '../components/meet-nods.css';
import '../components/message-actions.css';
import '../components/message-link-tooltip.css';
import '../components/message-presentation.css';
import '../components/message.css';
import '../components/model-choices.css';
import '../components/recording-seek.css';
import '../components/schedule-ideas.css';
import '../components/service-logo.css';
import '../components/sidebar.css';
import '../components/task-mark.css';
import '../components/task-stack.css';
import '../components/voice-recorder.css';
import '../components/work-dialog.css';
import '../pages/tasks.css';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Popover } from '@base-ui/react/popover';
import {
  AlertDialog,
  AlertDialogTrigger,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  Field,
  Input,
  Loading,
  Notice,
  PopoverPositioner,
  PopoverRoot,
  SearchField,
  Skeleton,
  Toggle,
  ToggleGroup,
} from '../ui/ui';
import { Checkbox, Switch } from '../ui/check-controls';
import Select from '../ui/select';
import { Tabs } from '../ui/tabs';
import { Tooltip } from '../ui/tooltip';
import { ActionMenu, ActionMenuItem } from '../ui/action-menu';
import { SearchPicker } from '../ui/search-picker';
import { TimePicker } from '../ui/time-picker';
import { InlineName } from '../components/inline-name';
import { SettingRow } from '../ui/setting-row';
import { ChoiceBadge } from '../components/choice';
import { TaskMark } from '../components/task-mark';
import { StatusIcon, statusLabelKeys } from '../components/turn-status';
import { BrandMark } from '../components/brand';
import { NodGlyph } from '../ui/motion';
import { BotAvatar, NodAvatar } from '../components/bot-avatar';
import { ActionCard } from '../components/action-card';
import { IntegrationCard } from '../components/integration-card';
import { ConnectRow } from '../components/connect-row';
import { ServiceLogo } from '../components/service-logo';
import { FileGlyph } from '../components/attachment-glyph';
import { SetupProgress } from '../components/setup-progress';
import { ArrowUp } from '../ui/core-icons';
import { Ellipsis, PenLine, Plus, Search, Settings, Trash2 } from '../ui/common-icons';
import { taskLabelKeys } from '../lib/task-status';
import type { TaskStatus, TurnStatus } from '../../shared/contracts';

const pseudoStates = {
  hover: 'pseudo-hover',
  active: 'pseudo-active',
  'focus-visible': 'pseudo-focus-visible',
  'focus-within': 'pseudo-focus-within',
  focus: 'pseudo-focus',
} as const;
const pseudoPattern = /:(hover|active|focus-visible|focus-within|focus)(?![\w-])/g;
const pseudoTest = new RegExp(pseudoPattern.source);

function forcedRules(rules: CSSRuleList, wrap: (text: string) => string, out: string[]) {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) {
      if (!pseudoTest.test(rule.selectorText) || rule.selectorText.includes('data-focus-input'))
        continue;
      const selector = rule.selectorText.replace(
        pseudoPattern,
        (_, state: keyof typeof pseudoStates) => `.${pseudoStates[state]}`,
      );
      out.push(wrap(`${selector} { ${rule.style.cssText} }`));
    } else if (rule instanceof CSSMediaRule) {
      forcedRules(rule.cssRules, (text) => wrap(`@media ${rule.conditionText} { ${text} }`), out);
    } else if (rule instanceof CSSSupportsRule) {
      forcedRules(
        rule.cssRules,
        (text) => wrap(`@supports ${rule.conditionText} { ${text} }`),
        out,
      );
    } else if (rule instanceof CSSLayerBlockRule) {
      forcedRules(rule.cssRules, (text) => wrap(`@layer ${rule.name} { ${text} }`), out);
    } else if (rule instanceof CSSImportRule && rule.styleSheet) {
      forcedRules(rule.styleSheet.cssRules, wrap, out);
    }
  }
}

function usePseudoStates() {
  useEffect(() => {
    const style = document.createElement('style');
    style.dataset.componentsPseudo = '';
    let frame = 0;
    const build = () => {
      const out: string[] = [];
      for (const sheet of document.styleSheets) {
        if (sheet.ownerNode === style) continue;
        try {
          forcedRules(sheet.cssRules, (text) => text, out);
        } catch {
          continue;
        }
      }
      style.textContent = out.join('\n');
    };
    document.head.append(style);
    build();
    const observer = new MutationObserver((records) => {
      if (records.every((record) => [...record.addedNodes].every((node) => node === style))) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(build);
    });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      style.remove();
    };
  }, []);
}

type State = 'default' | 'hover' | 'focus' | 'active' | 'disabled';
const stateClass: Record<State, string | undefined> = {
  default: undefined,
  hover: 'pseudo-hover',
  focus: 'pseudo-focus pseudo-focus-visible pseudo-focus-within',
  active: 'pseudo-hover pseudo-active',
  disabled: undefined,
};
const interactiveStates: State[] = ['default', 'hover', 'focus', 'active', 'disabled'];

const sections = [
  ['tokens', 'Colour tokens'],
  ['brand', 'Brand and motion'],
  ['buttons', 'Button'],
  ['inputs', 'Input and Field'],
  ['search', 'SearchField'],
  ['select', 'Select'],
  ['checks', 'Switch and Checkbox'],
  ['tabs', 'Tabs'],
  ['toggles', 'ToggleGroup'],
  ['notices', 'Notice'],
  ['desktop-toast', 'Desktop toast'],
  ['tooltips', 'Tooltip'],
  ['menus', 'ActionMenu'],
  ['dialogs', 'Dialog and AlertDialog'],
  ['popovers', 'Popover'],
  ['pickers', 'SearchPicker'],
  ['time', 'TimePicker'],
  ['inline-name', 'InlineName'],
  ['setting-row', 'SettingRow'],
  ['loading', 'Loading and Skeleton'],
  ['status', 'Status marks'],
  ['avatars', 'Avatars'],
  ['logos', 'ServiceLogo and FileGlyph'],
  ['cards', 'ActionCard'],
  ['integration', 'IntegrationCard'],
  ['connect-row', 'ConnectRow'],
  ['setup-progress', 'SetupProgress'],
] as const;

function Section({
  id,
  title,
  source,
  children,
}: {
  id: (typeof sections)[number][0];
  title: string;
  source: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="gallery-section" aria-labelledby={`${id}-title`}>
      <header className="gallery-section-header">
        <h2 id={`${id}-title`}>{title}</h2>
        <code>{source}</code>
      </header>
      {children}
    </section>
  );
}

function Grid({ children, columns }: { children: ReactNode; columns?: number }) {
  return (
    <div
      className="gallery-grid"
      style={columns ? { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } : undefined}
    >
      {children}
    </div>
  );
}

function Cell({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <figure className="gallery-cell" data-wide={wide || undefined}>
      <div className="gallery-stage">{children}</div>
      <figcaption>{label}</figcaption>
    </figure>
  );
}

function StateRow({
  label,
  render,
  states = interactiveStates,
}: {
  label: string;
  render(state: State): ReactNode;
  states?: State[];
}) {
  return (
    <div className="gallery-state-row">
      <span className="gallery-row-label">{label}</span>
      {states.map((state) => (
        <div key={state} className="gallery-state">
          <div className="gallery-stage">{render(state)}</div>
          <span>{state}</span>
        </div>
      ))}
    </div>
  );
}

const paletteToken = /^--(white|black|brand-pink|gray-\d+|pink-\d+)$/;
const paletteFamilies = [
  ['Gray', /^--gray-/],
  ['Pink', /^--(pink-|brand-pink$)/],
  ['Other', /./],
] as const;

function PaletteRows({ tokens }: { tokens: Token[] }) {
  const families = paletteFamilies.map(([label, pattern], index) => ({
    label,
    tokens: tokens.filter(
      (token) =>
        pattern.test(token.name) &&
        !paletteFamilies.slice(0, index).some(([, earlier]) => earlier.test(token.name)),
    ),
  }));
  return (
    <div className="gallery-palette">
      {families.map((family) => (
        <div key={family.label} className="gallery-palette-row">
          <span className="gallery-row-label">{family.label}</span>
          <div className="gallery-palette-swatches">
            {family.tokens.map((token) => (
              <div key={token.name} className="gallery-palette-token" title={token.value}>
                <span className="gallery-swatch" style={{ background: `var(${token.name})` }} />
                <code>{token.name.slice(2)}</code>
                <span>{token.value}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

type Token = { name: string; declared: string; value: string };

const semanticGroups = [
  ['Backgrounds', /^--(color-bg-|hover|nav-hover|overlay|image-overlay|selection|dot-grid|glass)/],
  ['Text', /^--(color-text|placeholder|select-chevron|link|on-solid|image-foreground)/],
  ['Borders and focus', /^--(color-base|color-border|border|accent-border|ring|focus-)/],
  ['Accent and primary', /^--(accent|primary|chat-sent)/],
  ['Controls', /^--(control|input|switch)/],
  ['Status', /^--(destructive|error|success|warning|info)/],
  ['Charts', /^--chart-/],
  ['Shadows', /^--shadow-/],
  ['Other', /./],
] as const;

function SemanticGroups({ tokens }: { tokens: Token[] }) {
  const groups = semanticGroups.map(([label, pattern], index) => ({
    label,
    tokens: tokens.filter(
      (token) =>
        pattern.test(token.name) &&
        !semanticGroups.slice(0, index).some(([, earlier]) => earlier.test(token.name)),
    ),
  }));
  return (
    <div className="gallery-token-groups">
      {groups
        .filter((group) => group.tokens.length)
        .map((group) => (
          <section key={group.label} className="gallery-token-group">
            <h4 className="gallery-row-label">{group.label}</h4>
            <TokenList tokens={group.tokens} />
          </section>
        ))}
    </div>
  );
}

function TokenList({ tokens }: { tokens: Token[] }) {
  return (
    <div className="gallery-tokens">
      {tokens.map((token) => {
        const alias = /^var\((--[\w-]+)\)$/.exec(token.declared)?.[1];
        return (
          <div key={token.name} className="gallery-token" title={token.value}>
            <span className="gallery-swatch" style={{ background: `var(${token.name})` }} />
            <code>{token.name}</code>
            <span>
              {alias ? `→ ${alias}` : token.declared === token.value ? token.value : token.declared}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function ColourTokens() {
  const [tokens, setTokens] = useState<Token[]>([]);
  const [theme, setTheme] = useState(document.documentElement.dataset.theme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(document.documentElement.dataset.theme));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const declared = new Map<string, string>();
    const themed = new Map<string, string>();
    const collect = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule) {
          const selector = rule.selectorText.replace(/"/g, "'");
          const target =
            selector === ':root'
              ? declared
              : selector === `:root[data-theme='${theme}']`
                ? themed
                : undefined;
          if (!target) continue;
          for (const property of rule.style)
            if (property.startsWith('--'))
              target.set(property, rule.style.getPropertyValue(property).trim());
        } else if ('cssRules' in rule) collect((rule as CSSGroupingRule).cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        collect(sheet.cssRules);
      } catch {
        continue;
      }
    }
    for (const [name, value] of themed) if (declared.has(name)) declared.set(name, value);
    const computed = getComputedStyle(document.documentElement);
    setTokens(
      [...declared]
        .map(([name, value]) => ({
          name,
          declared: value,
          value: computed.getPropertyValue(name).trim(),
        }))
        .filter(
          ({ value }) =>
            value && CSS.supports('color', value) && !/^(inherit|initial)$/.test(value),
        ),
    );
  }, [theme]);
  const palette = tokens.filter((token) => paletteToken.test(token.name));
  const semantic = tokens.filter((token) => !paletteToken.test(token.name));
  return (
    <>
      <h3>Palette</h3>
      <p className="gallery-note">
        Raw colours. They don’t change with the theme and only theme.css should use them.
      </p>
      <PaletteRows tokens={palette} />
      <h3>Semantic</h3>
      <p className="gallery-note">
        Named by role and used by components. Each points to a palette colour or mixes one; dark
        mode and bot colours change what they point to.
      </p>
      <SemanticGroups tokens={semantic} />
    </>
  );
}

const buttonVariants = ['default', 'secondary', 'outline', 'ghost', 'destructive'] as const;
const buttonSizes = ['default', 'sm', 'icon'] as const;
const turnStatuses: TurnStatus[] = [
  'queued',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
];
const taskStatuses = Object.keys(taskLabelKeys) as TaskStatus[];
const files = [
  ['notes.txt', 'text/plain'],
  ['photo.jpg', 'image/jpeg'],
  ['voice.mp3', 'audio/mpeg'],
  ['clip.mp4', 'video/mp4'],
  ['backup.zip', 'application/zip'],
  ['budget.csv', 'text/csv'],
  ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['script.ts', 'text/typescript'],
  ['data.json', 'application/json'],
  ['report.pdf', 'application/pdf'],
  ['unknown.bin', 'application/octet-stream'],
] as const;
const pickerOptions = [
  { value: 'europe/helsinki', label: 'Helsinki', keywords: 'finland' },
  { value: 'europe/berlin', label: 'Berlin', keywords: 'germany' },
  { value: 'america/new_york', label: 'New York', keywords: 'usa' },
  { value: 'asia/tokyo', label: 'Tokyo', keywords: 'japan' },
];
const pickerLabels = {
  choose: 'Choose a city',
  search: 'Search cities',
  placeholder: 'Search…',
  clear: 'Clear search',
  list: 'Cities',
  empty: 'No matching city',
};
const selectOptions = [
  { value: 'daily', label: 'Every day' },
  { value: 'weekly', label: 'Every week' },
  { value: 'monthly', label: 'Every month' },
] as const;
type Repeat = (typeof selectOptions)[number]['value'];

function SetupProgressPreview() {
  const [state, setState] = useState<'idle' | 'progress' | 'error' | 'actions'>('idle');
  const [shown, setShown] = useState(false);
  if (!shown)
    return (
      <Button variant="outline" onClick={() => setShown(true)}>
        Show SetupProgress
      </Button>
    );
  return (
    <>
      <ToggleGroup
        aria-label="SetupProgress state"
        className="gallery-toggle"
        value={[state]}
        onValueChange={([next]) => next && setState(next as typeof state)}
      >
        <Toggle value="idle">Indeterminate</Toggle>
        <Toggle value="progress">Download progress</Toggle>
        <Toggle value="error">Error with details</Toggle>
        <Toggle value="actions">With actions</Toggle>
      </ToggleGroup>
      <div className="gallery-frame">
        {state === 'idle' && (
          <SetupProgress
            key={state}
            title="Starting Nod…"
            description="This takes a moment."
            local
          />
        )}
        {state === 'progress' && (
          <SetupProgress
            key={state}
            title="Downloading the local model"
            progress={0.42}
            secondsLeft={540}
            local
          />
        )}
        {state === 'error' && (
          <SetupProgress
            key={state}
            title="Nod couldn’t start"
            error="The workspace container exited with status 125."
            details="docker: Error response from daemon: port is already allocated."
            local={false}
          />
        )}
        {state === 'actions' && (
          <SetupProgress
            key={state}
            title="Nod needs Docker"
            description="Install Docker Desktop, then try again."
            local
          >
            <Button>Try again</Button>
            <Button variant="ghost">Get help</Button>
          </SetupProgress>
        )}
      </div>
    </>
  );
}

export function StyleGuide() {
  const { t } = useTranslation();
  usePseudoStates();
  const [theme, setTheme] = useState(document.documentElement.dataset.theme ?? 'light');
  const [text, setText] = useState('Weekly review');
  const [search, setSearch] = useState('invoice');
  const [repeat, setRepeat] = useState<Repeat | ''>('weekly');
  const [switchOn, setSwitchOn] = useState(true);
  const [checked, setChecked] = useState(true);
  const [tab, setTab] = useState('all');
  const [toggles, setToggles] = useState(['bold']);
  const [notices, setNotices] = useState(true);
  const [menuChoice, setMenuChoice] = useState('newest');
  const [city, setCity] = useState('europe/helsinki');
  const [cities, setCities] = useState(['europe/berlin', 'asia/tokyo']);
  const [time, setTime] = useState('09:30');
  const [name, setName] = useState('Research helper');
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);
  const tabItems = [
    { value: 'all', label: 'All', count: 12 },
    { value: 'running', label: 'Running', count: 2 },
    { value: 'done', label: 'Done' },
    { value: 'archived', label: 'Archived', disabled: true },
  ];
  return (
    <div className="gallery">
      <nav className="gallery-nav" aria-label="Style guide">
        <div className="gallery-brand">
          <BrandMark small />
          <strong>Nod style guide</strong>
        </div>
        <ToggleGroup
          aria-label="Theme"
          className="gallery-toggle"
          value={[theme]}
          onValueChange={([next]) => next && setTheme(next)}
        >
          <Toggle value="light">Light</Toggle>
          <Toggle value="dark">Dark</Toggle>
        </ToggleGroup>
        <ol>
          {sections.map(([id, title]) => (
            <li key={id}>
              <a href={`#${id}`}>{title}</a>
            </li>
          ))}
        </ol>
      </nav>
      <main className="gallery-main">
        <header className="gallery-intro">
          <h1>Style guide</h1>
        </header>

        <Section id="tokens" title="Colour tokens" source="theme.css">
          <ColourTokens />
        </Section>

        <Section id="brand" title="Brand and motion" source="brand.tsx · motion.tsx">
          <Grid>
            <Cell label="BrandMark">
              <BrandMark />
            </Cell>
            <Cell label="BrandMark small">
              <BrandMark small />
            </Cell>
            {(['idle', 'thinking', 'still', 'bounce'] as const).map((mode) => (
              <Cell key={mode} label={`NodGlyph ${mode}`}>
                <NodGlyph size={48} mode={mode} />
              </Cell>
            ))}
            <Cell label="NodGlyph progress 40%">
              <NodGlyph size={48} mode="bounce" progress={0.4} />
            </Cell>
            <Cell label="NodGlyph waiting">
              <NodGlyph size={48} mode="bounce" progress={0.4} waiting />
            </Cell>
          </Grid>
        </Section>

        <Section id="buttons" title="Button" source="controls.tsx">
          <h3>Variants × sizes</h3>
          <div className="gallery-matrix">
            <span />
            {buttonSizes.map((size) => (
              <span key={size} className="gallery-row-label">
                {size}
              </span>
            ))}
            {buttonVariants.map((variant) => (
              <div key={variant} className="gallery-matrix-row">
                <span className="gallery-row-label">{variant}</span>
                {buttonSizes.map((size) => (
                  <div key={size} className="gallery-stage">
                    <Button
                      variant={variant}
                      size={size}
                      aria-label={size === 'icon' ? 'Add' : undefined}
                    >
                      {size === 'icon' ? <Plus size={16} /> : 'Save changes'}
                    </Button>
                  </div>
                ))}
              </div>
            ))}
          </div>
          <h3>States</h3>
          {buttonVariants.map((variant) => (
            <StateRow
              key={variant}
              label={variant}
              render={(state) => (
                <Button
                  variant={variant}
                  className={stateClass[state]}
                  disabled={state === 'disabled'}
                >
                  Save changes
                </Button>
              )}
            />
          ))}
          <h3>Content</h3>
          <Grid>
            <Cell label="Leading icon">
              <Button>
                <Plus size={16} /> New task
              </Button>
            </Cell>
            <Cell label="Busy">
              <Button disabled>Saving…</Button>
            </Cell>
            <Cell label="Rendered as link">
              <Button variant="outline" render={<a href="#buttons" />}>
                Open docs
              </Button>
            </Cell>
            <Cell label="With tooltip and shortcut">
              <Button variant="ghost" size="icon" title="Search" shortcut="⌘K" aria-label="Search">
                <Search size={16} />
              </Button>
            </Cell>
            <Cell label="Disabled with tooltip">
              <Button disabled title="Connect an app first">
                Send
              </Button>
            </Cell>
            <Cell label="Destructive icon">
              <Button variant="destructive" size="icon" aria-label="Delete">
                <Trash2 size={16} />
              </Button>
            </Cell>
          </Grid>
        </Section>

        <Section id="inputs" title="Input and Field" source="controls.tsx · password-input.tsx">
          <StateRow
            label="Input"
            render={(state) => (
              <Input
                aria-label={`Input ${state}`}
                className={stateClass[state]}
                disabled={state === 'disabled'}
                defaultValue="Weekly review"
              />
            )}
          />
          <StateRow
            label="Placeholder"
            states={['default', 'hover', 'focus', 'disabled']}
            render={(state) => (
              <Input
                aria-label={`Placeholder ${state}`}
                className={stateClass[state]}
                disabled={state === 'disabled'}
                placeholder="Name your task"
              />
            )}
          />
          <Grid>
            <Cell label="Invalid">
              <Input aria-label="Invalid input" aria-invalid="true" defaultValue="not-an-email" />
            </Cell>
            <Cell label="Read only">
              <Input aria-label="Read only input" readOnly defaultValue="owner@example.com" />
            </Cell>
            <Cell label="Password (reveal toggle)">
              <Input aria-label="Password" type="password" defaultValue="synthetic-secret" />
            </Cell>
            <Cell label="Password disabled">
              <Input
                aria-label="Password disabled"
                type="password"
                defaultValue="synthetic"
                disabled
              />
            </Cell>
            <Cell label="Field with label" wide>
              <Field label="Task name">
                <Input value={text} onChange={(event) => setText(event.target.value)} />
              </Field>
            </Cell>
            <Cell label="Field with hint" wide>
              <Field label="Email" hint="Nod only uses it to send you summaries.">
                <Input type="email" placeholder="you@example.com" />
              </Field>
            </Cell>
            <Cell label="Field with textarea" wide>
              <Field label="Instructions">
                <textarea
                  className="input"
                  rows={3}
                  defaultValue="Summarise new invoices every Friday."
                />
              </Field>
            </Cell>
          </Grid>
        </Section>

        <Section id="search" title="SearchField" source="ui.tsx">
          <Grid>
            <Cell label="Empty" wide>
              <SearchField
                aria-label="Search empty"
                placeholder="Search chats"
                value=""
                onChange={() => {}}
                onClear={() => {}}
              />
            </Cell>
            <Cell label="With value and clear" wide>
              <SearchField
                aria-label="Search"
                placeholder="Search chats"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onClear={() => setSearch('')}
              />
            </Cell>
            <Cell label="Disabled" wide>
              <SearchField aria-label="Search disabled" placeholder="Search chats" disabled />
            </Cell>
          </Grid>
        </Section>

        <Section id="select" title="Select" source="select.tsx">
          <Grid>
            <Cell label="With value">
              <Select
                aria-label="Repeat"
                options={selectOptions}
                value={repeat}
                onValueChange={setRepeat}
              />
            </Cell>
            <Cell label="Placeholder">
              <Select
                aria-label="Repeat placeholder"
                options={selectOptions}
                value=""
                placeholder="Choose…"
                onValueChange={() => {}}
              />
            </Cell>
            <Cell label="Disabled">
              <Select
                aria-label="Repeat disabled"
                options={selectOptions}
                value="daily"
                disabled
                onValueChange={() => {}}
              />
            </Cell>
            <Cell label="With tooltip">
              <Select
                aria-label="Repeat tooltip"
                title="How often it runs"
                options={selectOptions}
                value="monthly"
                onValueChange={() => {}}
              />
            </Cell>
            <Cell label="Inside Field" wide>
              <Field label="Repeat">
                <Select options={selectOptions} value={repeat} onValueChange={setRepeat} />
              </Field>
            </Cell>
          </Grid>
          <StateRow
            label="Trigger"
            states={['default', 'hover', 'focus']}
            render={(state) => (
              <Select
                aria-label={`Select ${state}`}
                className={stateClass[state]}
                options={selectOptions}
                value="daily"
                onValueChange={() => {}}
              />
            )}
          />
        </Section>

        <Section id="checks" title="Switch and Checkbox" source="check-controls.tsx">
          <StateRow
            label="Switch off"
            render={(state) => (
              <Switch
                aria-label={`Switch off ${state}`}
                className={stateClass[state]}
                checked={false}
                disabled={state === 'disabled'}
                onCheckedChange={() => {}}
              />
            )}
          />
          <StateRow
            label="Switch on"
            render={(state) => (
              <Switch
                aria-label={`Switch on ${state}`}
                className={stateClass[state]}
                checked
                disabled={state === 'disabled'}
                onCheckedChange={() => {}}
              />
            )}
          />
          <StateRow
            label="Checkbox"
            render={(state) => (
              <Checkbox
                aria-label={`Checkbox ${state}`}
                className={stateClass[state]}
                disabled={state === 'disabled'}
              />
            )}
          />
          <StateRow
            label="Checked"
            render={(state) => (
              <Checkbox
                aria-label={`Checked ${state}`}
                className={stateClass[state]}
                checked
                disabled={state === 'disabled'}
              />
            )}
          />
          <StateRow
            label="Indeterminate"
            states={['default', 'hover', 'disabled']}
            render={(state) => (
              <Checkbox
                aria-label={`Indeterminate ${state}`}
                className={stateClass[state]}
                indeterminate
                disabled={state === 'disabled'}
              />
            )}
          />
          <Grid>
            <Cell label="Interactive switch">
              <Switch
                aria-label="Interactive switch"
                checked={switchOn}
                onCheckedChange={setSwitchOn}
              />
            </Cell>
            <Cell label="Interactive checkbox">
              <Checkbox
                aria-label="Interactive checkbox"
                checked={checked}
                onCheckedChange={setChecked}
              />
            </Cell>
          </Grid>
        </Section>

        <Section id="tabs" title="Tabs" source="tabs.tsx">
          {(['pills', 'underline'] as const).flatMap((variant) =>
            (['default', 'compact'] as const).map((size) => (
              <Cell
                key={`${variant}-${size}`}
                label={`${variant} · ${size} · counts · disabled tab`}
                wide
              >
                <Tabs
                  id={`tabs-${variant}-${size}`}
                  panelId="tabs-panel"
                  label={`Tabs ${variant} ${size}`}
                  items={tabItems}
                  value={tab}
                  onValueChange={setTab}
                  variant={variant}
                  size={size}
                />
              </Cell>
            )),
          )}
          <div id="tabs-panel" hidden />
        </Section>

        <Section id="toggles" title="ToggleGroup" source="ui.tsx">
          <Grid>
            <Cell label="Single choice" wide>
              <ToggleGroup
                aria-label="View"
                className="gallery-toggle"
                value={[tab]}
                onValueChange={([next]) => next && setTab(next)}
              >
                <Toggle value="all">All</Toggle>
                <Toggle value="running">Running</Toggle>
                <Toggle value="done">Done</Toggle>
              </ToggleGroup>
            </Cell>
            <Cell label="Multiple choice" wide>
              <ToggleGroup
                aria-label="Formatting"
                className="gallery-toggle"
                multiple
                value={toggles}
                onValueChange={setToggles}
              >
                <Toggle value="bold">Bold</Toggle>
                <Toggle value="italic">Italic</Toggle>
                <Toggle value="underline">Underline</Toggle>
              </ToggleGroup>
            </Cell>
            <Cell label="Disabled" wide>
              <ToggleGroup
                aria-label="Disabled view"
                className="gallery-toggle"
                disabled
                value={['all']}
              >
                <Toggle value="all">All</Toggle>
                <Toggle value="done">Done</Toggle>
              </ToggleGroup>
            </Cell>
          </Grid>
        </Section>

        <Section id="notices" title="Notice" source="controls.tsx">
          <div className="gallery-stack">
            <Notice kind="error">Gmail refused the request: 403 insufficient permissions.</Notice>
            <Notice kind="info">Nod checks back every morning at 9:00.</Notice>
            <Notice kind="success">Your Google Calendar is connected.</Notice>
            {notices ? (
              <Notice kind="info" onDismiss={() => setNotices(false)}>
                Dismissible notice. Dismiss it to see it go.
              </Notice>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setNotices(true)}>
                Show dismissible notice again
              </Button>
            )}
            <Notice kind="error" onDismiss={() => {}}>
              Dismissible error with a long message that wraps onto a second line to show how the
              layout copes with more text than fits on a single row.
            </Notice>
          </div>
        </Section>

        <Section
          id="desktop-toast"
          title="Desktop update & notices"
          source="desktop-update-toast.css · desktop-update-toast.tsx"
        >
          <Grid columns={2}>
            <Cell label="Sidebar update button">
              <div style={{ width: 236 }}>
                <button type="button" className="bot-foot-update">
                  <ArrowUp size={15} aria-hidden="true" />
                  <span>Restart to update</span>
                </button>
              </div>
            </Cell>
            <Cell label="Update hover summary">
              <div className="desktop-update-card" role="region" aria-label="Nod 1.4.0 changes">
                <strong>Nod 1.4.0 is ready</strong>
                <ul className="desktop-update-card-list">
                  <li>Message Nod from your phone via WhatsApp or Telegram</li>
                  <li>Remove a Nod from its Settings tab</li>
                  <li>Schedules with incomplete instructions now pause.</li>
                </ul>
                <p className="desktop-update-card-foot">
                  Click to restart now · <a href="#desktop-toast">Release notes</a>
                </p>
              </div>
            </Cell>
            <Cell label="Update failure">
              <aside className="desktop-update-toast" role="status" aria-label="Nod update failure">
                <span className="desktop-update-toast-icon" aria-hidden="true">
                  <ArrowUp size={14} />
                </span>
                <div className="desktop-update-toast-content">
                  <strong>Nod could not download the update</strong>
                  <p role="alert">The download server returned 503 Service Unavailable.</p>
                  <p>You can keep using Nod.</p>
                  <div className="desktop-update-toast-actions">
                    <Button type="button" size="sm">
                      Try again
                    </Button>
                    <Button variant="outline" size="sm" render={<a href="#desktop-toast" />}>
                      Download Nod
                    </Button>
                    <Button type="button" variant="ghost" size="sm">
                      Dismiss
                    </Button>
                  </div>
                </div>
              </aside>
            </Cell>
            <Cell label="Status notice (without icon)">
              <aside
                className="desktop-update-toast"
                role="status"
                aria-label="Your Chrome activity"
              >
                <div className="desktop-update-toast-content">
                  <strong>Using your Chrome</strong>
                  <p>docs.n8n.io · Default</p>
                  <div className="desktop-update-toast-actions">
                    <Button type="button" size="sm" variant="secondary">
                      Stop
                    </Button>
                  </div>
                </div>
              </aside>
            </Cell>
          </Grid>
        </Section>

        <Section id="tooltips" title="Tooltip" source="tooltip.tsx">
          <p className="gallery-note">Hover or focus each trigger.</p>
          <Grid>
            {(['top', 'right', 'bottom', 'left'] as const).map((side) => (
              <Cell key={side} label={`side ${side}`}>
                <Tooltip content="Tooltip text" side={side}>
                  <Button variant="outline" size="sm">
                    {side}
                  </Button>
                </Tooltip>
              </Cell>
            ))}
            <Cell label="With detail">
              <Tooltip content="Settings" detail="Models, voice and privacy">
                <Button variant="ghost" size="icon" aria-label="Settings">
                  <Settings size={16} />
                </Button>
              </Tooltip>
            </Cell>
            <Cell label="With shortcut">
              <Tooltip content="New chat" shortcut="⌘⇧O">
                <Button variant="ghost" size="icon" aria-label="New chat">
                  <PenLine size={16} />
                </Button>
              </Tooltip>
            </Cell>
            <Cell label="No delay">
              <Tooltip content="Shows at once" delay={0}>
                <Button variant="outline" size="sm">
                  Instant
                </Button>
              </Tooltip>
            </Cell>
          </Grid>
        </Section>

        <Section id="menus" title="ActionMenu" source="action-menu.tsx">
          <Grid>
            <Cell label="Actions, disabled and destructive items">
              <ActionMenu
                label="Task actions"
                trigger={
                  <Button variant="ghost" size="icon">
                    <Ellipsis size={16} />
                  </Button>
                }
              >
                {(close) => (
                  <>
                    <ActionMenuItem onClick={close}>Rename</ActionMenuItem>
                    <ActionMenuItem onClick={close}>Duplicate</ActionMenuItem>
                    <ActionMenuItem disabled>Share (unavailable)</ActionMenuItem>
                    <ActionMenuItem destructive onClick={close}>
                      Delete
                    </ActionMenuItem>
                  </>
                )}
              </ActionMenu>
            </Cell>
            <Cell label="Checked items">
              <ActionMenu
                label="Sort"
                align="start"
                trigger={
                  <Button variant="outline" size="sm">
                    Sort: {menuChoice}
                  </Button>
                }
              >
                {(close) =>
                  ['newest', 'oldest', 'name'].map((choice) => (
                    <ActionMenuItem
                      key={choice}
                      checked={menuChoice === choice}
                      onClick={() => {
                        setMenuChoice(choice);
                        close();
                      }}
                    >
                      {choice}
                    </ActionMenuItem>
                  ))
                }
              </ActionMenu>
            </Cell>
            <Cell label="Disabled trigger">
              <ActionMenu
                label="Disabled menu"
                disabled
                trigger={
                  <Button variant="outline" size="sm" disabled>
                    Menu
                  </Button>
                }
              >
                <ActionMenuItem>Never shown</ActionMenuItem>
              </ActionMenu>
            </Cell>
          </Grid>
        </Section>

        <Section id="dialogs" title="Dialog and AlertDialog" source="ui.tsx · dialog.css">
          <Grid>
            <Cell label="Dialog with form">
              <Dialog>
                <DialogTrigger render={<Button variant="outline" />}>Open dialog</DialogTrigger>
                <DialogContent>
                  <DialogTitle>Rename task</DialogTitle>
                  <DialogDescription>
                    Give the task a name you’ll recognise later.
                  </DialogDescription>
                  <Field label="Name">
                    <Input defaultValue="Weekly review" />
                  </Field>
                  <div className="dialog-actions">
                    <Button variant="ghost">Cancel</Button>
                    <Button>Save</Button>
                  </div>
                </DialogContent>
              </Dialog>
            </Cell>
            <Cell label="Destructive confirmation">
              <AlertDialog>
                <AlertDialogTrigger render={<Button variant="destructive" />}>
                  Delete plan
                </AlertDialogTrigger>
                <DialogContent className="delete-plan-dialog">
                  <DialogTitle>Delete this plan?</DialogTitle>
                  <DialogDescription>It stops running and can’t be restored.</DialogDescription>
                  <div className="delete-plan-actions">
                    <Button variant="ghost">Cancel</Button>
                    <Button variant="destructive">Delete</Button>
                  </div>
                </DialogContent>
              </AlertDialog>
            </Cell>
            <Cell label="Dialog with error">
              <Dialog>
                <DialogTrigger render={<Button variant="outline" />}>Open with error</DialogTrigger>
                <DialogContent>
                  <DialogTitle>Connect Gmail</DialogTitle>
                  <Notice kind="error">Google refused the sign-in: access_denied.</Notice>
                  <div className="dialog-actions">
                    <Button>Try again</Button>
                  </div>
                </DialogContent>
              </Dialog>
            </Cell>
          </Grid>
        </Section>

        <Section id="popovers" title="Popover" source="ui.tsx">
          <Grid>
            <Cell label="PopoverRoot + PopoverPositioner">
              <PopoverRoot>
                <Popover.Trigger render={<Button variant="outline" size="sm" />}>
                  Open popover
                </Popover.Trigger>
                <Popover.Portal>
                  <PopoverPositioner sideOffset={8}>
                    <Popover.Popup className="statement-pop">
                      <p>Popover content uses the statement popover surface.</p>
                    </Popover.Popup>
                  </PopoverPositioner>
                </Popover.Portal>
              </PopoverRoot>
            </Cell>
          </Grid>
        </Section>

        <Section id="pickers" title="SearchPicker" source="search-picker.tsx">
          <Grid>
            <Cell label="Single" wide>
              <SearchPicker
                options={pickerOptions}
                labels={pickerLabels}
                value={city}
                onChange={setCity}
              />
            </Cell>
            <Cell label="Multiple" wide>
              <SearchPicker
                multiple
                options={pickerOptions}
                labels={pickerLabels}
                value={cities}
                triggerLabel={`${cities.length} cities`}
                onChange={setCities}
              />
            </Cell>
            <Cell label="With icon" wide>
              <SearchPicker
                options={pickerOptions}
                labels={pickerLabels}
                value={city}
                onChange={setCity}
                icon={<Search size={16} />}
              />
            </Cell>
            <Cell label="Disabled" wide>
              <SearchPicker
                options={pickerOptions}
                labels={pickerLabels}
                value={city}
                onChange={() => {}}
                disabled
              />
            </Cell>
          </Grid>
        </Section>

        <Section id="time" title="TimePicker" source="time-picker.tsx">
          <Grid>
            <Cell label="24-hour" wide>
              <TimePicker
                id="time-24"
                label="Time"
                format={{ locale: 'en-GB', hourCycle: 'h23', timeZone: 'UTC' }}
                value={time}
                onChange={setTime}
              />
            </Cell>
            <Cell label="12-hour" wide>
              <TimePicker
                id="time-12"
                label="Time"
                format={{ locale: 'en-US', hourCycle: 'h12', timeZone: 'UTC' }}
                value={time}
                onChange={setTime}
              />
            </Cell>
            <Cell label="Invalid" wide>
              <TimePicker
                id="time-invalid"
                label="Time"
                format={{ locale: 'en-GB', hourCycle: 'h23', timeZone: 'UTC' }}
                value="07:15"
                invalid
                onChange={() => {}}
              />
            </Cell>
            <Cell label="Disabled" wide>
              <TimePicker
                id="time-disabled"
                label="Time"
                format={{ locale: 'en-GB', hourCycle: 'h23', timeZone: 'UTC' }}
                value="18:00"
                disabled
                onChange={() => {}}
              />
            </Cell>
          </Grid>
        </Section>

        <Section id="inline-name" title="InlineName" source="inline-name.tsx">
          <Grid>
            <Cell label="Saves (click to edit)" wide>
              <InlineName value={name} label="name" save={async (next) => setName(next)} />
            </Cell>
            <Cell label="Save fails (shows error)" wide>
              <InlineName
                value="Inbox helper"
                label="name"
                save={() =>
                  Promise.reject(new Error('The server refused the name: 409 already taken.'))
                }
              />
            </Cell>
          </Grid>
        </Section>

        <Section id="setting-row" title="SettingRow" source="setting-row.tsx">
          <div className="gallery-stack">
            <SettingRow label="Label only" />
            <SettingRow
              compact
              label="Compact"
              description="Keeps a small control beside the text."
            >
              <Button variant="ghost" size="sm">
                View
              </Button>
            </SettingRow>
            <SettingRow label="Sounds" description="Play a sound when Nod finishes work.">
              <Switch aria-label="Sounds" checked={switchOn} onCheckedChange={setSwitchOn} />
            </SettingRow>
            <SettingRow label="Repeat" description="How often the plan runs.">
              <Select
                aria-label="Repeat setting"
                options={selectOptions}
                value={repeat}
                onValueChange={setRepeat}
              />
            </SettingRow>
            <SettingRow
              label="Quiet hours"
              description="Couldn’t save: 500 database unavailable."
              descriptionRole="alert"
            >
              <Button variant="outline" size="sm">
                Retry
              </Button>
            </SettingRow>
          </div>
        </Section>

        <Section id="loading" title="Loading and Skeleton" source="ui.tsx">
          <Grid>
            <Cell label="Loading" wide>
              <Loading />
            </Cell>
            <Cell label="Loading with label" wide>
              <Loading label="Checking your apps…" />
            </Cell>
            <Cell label="Skeleton lines" wide>
              <span className="skeleton-lines gallery-skeleton">
                <Skeleton style={{ width: '70%' }} />
                <Skeleton style={{ width: '45%' }} />
              </span>
            </Cell>
          </Grid>
        </Section>

        <Section
          id="status"
          title="Status marks"
          source="task-mark.tsx · turn-status.tsx · bot-work.tsx · choice.tsx"
        >
          <h3>TaskMark</h3>
          <Grid>
            {(['working', 'needs_you', 'done'] as const).map((status) => (
              <Cell key={status} label={status}>
                <TaskMark status={status} size={24} />
              </Cell>
            ))}
          </Grid>
          <h3>Turn StatusIcon</h3>
          <Grid>
            {turnStatuses.map((status) => (
              <Cell key={status} label={status}>
                <span className="gallery-inline">
                  <StatusIcon status={status} /> {t(statusLabelKeys[status])}
                </span>
              </Cell>
            ))}
          </Grid>
          <h3>Work pill</h3>
          <Grid>
            {taskStatuses.map((status) => (
              <Cell key={status} label={status}>
                <span className="work-pill" data-status={status}>
                  {t(taskLabelKeys[status])}
                </span>
              </Cell>
            ))}
          </Grid>
          <h3>ChoiceBadge</h3>
          <Grid>
            <Cell label="Off">
              <ChoiceBadge index={0} />
            </Cell>
            <Cell label="On">
              <ChoiceBadge index={1} on />
            </Cell>
            <Cell label="Custom content on">
              <ChoiceBadge on>
                <PenLine size={14} />
              </ChoiceBadge>
            </Cell>
          </Grid>
        </Section>

        <Section id="avatars" title="Avatars" source="bot-avatar.tsx">
          <h3>NodAvatar</h3>
          <Grid>
            {(['sm', 'md', 'lg'] as const).map((size) => (
              <Cell key={size} label={size}>
                <NodAvatar size={size} />
              </Cell>
            ))}
          </Grid>
          <h3>BotAvatar</h3>
          <Grid>
            {(['sm', 'md', 'lg', 'hero'] as const).map((size) => (
              <Cell key={size} label={`letter · ${size}`}>
                <BotAvatar name="Research" avatar="" size={size} />
              </Cell>
            ))}
            <Cell label="emoji mark">
              <BotAvatar name="Travel" avatar="✈️" size="lg" />
            </Cell>
            <Cell label="empty name">
              <BotAvatar name="" avatar="" size="lg" />
            </Cell>
          </Grid>
        </Section>

        <Section
          id="logos"
          title="ServiceLogo and FileGlyph"
          source="service-logo.tsx · attachment-glyph.tsx"
        >
          <h3>ServiceLogo</h3>
          <Grid>
            {['gmail', 'googlecalendar', 'googledrive', 'discord'].map((slug) => (
              <Cell key={slug} label={slug}>
                <ServiceLogo slug={slug} size={32} />
              </Cell>
            ))}
            <Cell label="Unknown (fallback)">
              <ServiceLogo slug="not-a-service" size={32} />
            </Cell>
          </Grid>
          <h3>FileGlyph</h3>
          <Grid>
            {files.map(([fileName, mimeType]) => (
              <Cell key={fileName} label={fileName}>
                <FileGlyph name={fileName} mimeType={mimeType} size={28} />
              </Cell>
            ))}
          </Grid>
        </Section>

        <Section id="cards" title="ActionCard" source="action-card.tsx">
          <Grid columns={2}>
            <Cell label="Open, with title, logo and footer" wide>
              <ActionCard
                label="Send email"
                title="Send this email?"
                logo={<ServiceLogo slug="gmail" size={20} />}
                footer={
                  <div className="action-card-actions">
                    <Button variant="ghost" size="sm">
                      Don’t send
                    </Button>
                    <Button size="sm">Send</Button>
                  </div>
                }
              >
                <p>To: alex@example.com · Subject: Friday plans</p>
              </ActionCard>
            </Cell>
            <Cell label="Settled" wide>
              <ActionCard
                label="Sent email"
                title="Email sent"
                logo={<ServiceLogo slug="gmail" size={20} />}
                settled
              >
                <p>To: alex@example.com · Subject: Friday plans</p>
              </ActionCard>
            </Cell>
            <Cell label="Body only" wide>
              <ActionCard label="Note">
                <p>An action card without a header.</p>
              </ActionCard>
            </Cell>
          </Grid>
        </Section>

        <Section id="integration" title="IntegrationCard" source="integration-card.tsx">
          <Grid columns={2}>
            <Cell label="Not connected" wide>
              <IntegrationCard
                id="card-calendar"
                name="Google Calendar"
                logo={<ServiceLogo slug="googlecalendar" size={32} />}
                description="See and plan events on your calendar."
                actions={
                  <Button variant="outline" size="sm">
                    Connect
                  </Button>
                }
              />
            </Cell>
            <Cell label="Connected with badge and detail" wide>
              <IntegrationCard
                id="card-gmail"
                name="Gmail"
                logo={<ServiceLogo slug="gmail" size={32} />}
                description="Read, draft and send email."
                badge={
                  <span className="work-pill" data-status="done">
                    Connected
                  </span>
                }
                detail="owner@example.com"
                actions={
                  <Button variant="ghost" size="sm">
                    Manage
                  </Button>
                }
              />
            </Cell>
            <Cell label="Long name and description" wide>
              <IntegrationCard
                id="card-long"
                name="A very long integration name that needs truncating"
                logo={<ServiceLogo slug="unknown" size={32} />}
                description="A description long enough to show the truncation and the tooltip that reveals the full text on hover."
              />
            </Cell>
          </Grid>
        </Section>

        <Section id="connect-row" title="ConnectRow" source="connect-row.tsx">
          <div className="gallery-stack">
            <ConnectRow
              logo={<ServiceLogo slug="googledrive" size={24} />}
              name="Google Drive"
              actions={
                <Button variant="secondary" size="sm">
                  Connect
                </Button>
              }
            />
            <ConnectRow
              logo={<ServiceLogo slug="gmail" size={24} />}
              name="Gmail"
              details={['owner@example.com', 'Connected 2 days ago']}
              actions={
                <Button variant="ghost" size="sm">
                  Disconnect
                </Button>
              }
            />
            <ConnectRow
              logo={<ServiceLogo slug="discord" size={24} />}
              name="Discord"
              error="Discord refused the token: 401 invalid_grant."
              actions={
                <Button variant="secondary" size="sm">
                  Reconnect
                </Button>
              }
            />
            <ConnectRow
              logo={<ServiceLogo slug="googlecalendar" size={24} />}
              name="Google Calendar"
              actions={
                <div className="connect-row-actions">
                  <Button variant="ghost" size="sm">
                    Cancel
                  </Button>
                  <Button variant="secondary" size="sm" disabled>
                    Connecting…
                  </Button>
                </div>
              }
            />
          </div>
        </Section>

        <Section id="setup-progress" title="SetupProgress" source="setup-progress.tsx">
          <SetupProgressPreview />
        </Section>
      </main>
    </div>
  );
}
