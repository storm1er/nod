import type { Root, RootContent } from 'hast';
import i18n from './i18n';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import type rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import { SKIP, visit } from 'unist-util-visit';
import { rehypeLocalLinks, remarkLinkDestinations } from './markdown';
import { isConnectionBridge } from './connection-url';
import { safeMessageLink, type SafeLink, type SetupKind } from './safe-link';
export { safeMessageLink, type SetupKind } from './safe-link';

const appLabel = /^Connect [\p{L}\p{N}][\p{L}\p{N} .&()+-]{0,79}$/u;

export function setupLink(
  link: SafeLink,
  text: string,
): { href: string; setup: SetupKind; label: string } | null {
  const label = text.trim().replace(/\s+/g, ' ');
  const app = {
    href: link.href,
    setup: 'app',
    label: appLabel.test(label) ? label : i18n.t('messageLinks.connectApp'),
  } as const;
  if (link.kind === 'external') {
    const url = new URL(link.href);
    return isConnectionBridge(url) ? app : null;
  }
  if (link.kind !== 'setup') return null;
  if (link.setup === 'app') return app;
  return {
    href: link.href,
    setup: link.setup,
    label: label && !label.includes(link.href) ? label : i18n.t('messageLinks.openVault'),
  };
}

const setupMarkdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkLinkDestinations)
  .use(remarkRehype, { allowDangerousHtml: true });
const setupParser = setupMarkdown().use(rehypeLocalLinks).use(rehypeSanitize);
let htmlSetupParser: typeof setupParser | undefined;

export function messageLinkText(children: RootContent[]): string {
  return children
    .map((child) =>
      child.type === 'text'
        ? child.value
        : 'children' in child
          ? messageLinkText(child.children)
          : '',
    )
    .join('');
}

const setupLinksCache = new Map<
  string,
  readonly { href: string; setup: SetupKind; label: string }[]
>();
const setupLinkCandidate = /\]\(|\]\s*:|:\/\/|<a\b/i;

export function messageSetupLinks(text: string, origin: string, raw?: typeof rehypeRaw) {
  if (!setupLinkCandidate.test(text)) return [];
  const cacheKey = `${origin}\0${raw ? 1 : 0}${text}`;
  const cached = setupLinksCache.get(cacheKey);
  if (cached) return cached.slice();
  const actions = new Map<string, { href: string; setup: SetupKind; label: string }>();
  const parser = raw
    ? (htmlSetupParser ??= setupMarkdown().use(raw).use(rehypeLocalLinks).use(rehypeSanitize))
    : setupParser;
  const tree = parser.runSync(parser.parse(text)) as Root;
  visit(tree, 'element', (node) => {
    if (node.tagName === 'code' || node.tagName === 'pre') return SKIP;
    if (node.tagName !== 'a' || typeof node.properties.href !== 'string') return;
    const link = safeMessageLink(node.properties.href, origin);
    const setup = link && setupLink(link, messageLinkText(node.children));
    if (setup && !actions.has(setup.href)) actions.set(setup.href, setup);
  });
  const result = Object.freeze([...actions.values()]);
  if (setupLinksCache.size >= 256) setupLinksCache.clear();
  setupLinksCache.set(cacheKey, result);
  return result.slice();
}
