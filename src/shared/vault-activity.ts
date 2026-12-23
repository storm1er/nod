import type { TFunction } from 'i18next';
import type { VaultActivityEntry, VaultActivityReason } from './contracts';

export const vaultReasons: Record<VaultActivityReason, string> = {
  owner: 'You requested it',
  asked: 'You asked',
  schedule: 'Schedule',
  always: 'Always for this site',
  allowed: 'You allowed it',
  revoked: 'You removed access',
  entered: 'You entered it',
  picked: 'You chose it',
  mailbox: 'From your email',
  readonly: 'Read-only work',
  background: 'Background work',
  injection: 'A page had instructions',
  unrequested: 'You didn’t mention it',
  rule: 'Your rule',
  check_failed: 'The check failed',
  answer_rejected: 'The check gave no usable answer',
  payment: 'You approved',
  code_typed: 'You approved',
  said_yes: 'You approved',
};

export function vaultReasonText(reason: VaultActivityReason, t?: TFunction<'common'>): string {
  return t ? t(`vaultReason.${reason}`) : vaultReasons[reason];
}

function formatMoney(amount: { minor: number; currency: string }, locale?: string) {
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency: amount.currency });
  return format.format(amount.minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

function site(origin: string) {
  try {
    return new URL(origin).host.replace(/^www\./, '');
  } catch {
    return 'Website';
  }
}

export function vaultActivityTitle(
  entry: VaultActivityEntry,
  locale?: string,
  t?: TFunction<'common'>,
) {
  const money = entry.amount ? formatMoney(entry.amount, locale) : undefined;
  if (t) return vaultActivityTranslated(entry, money, t);
  const where = site(entry.origin);
  const amount = money ? `${money} ` : '';
  const card = entry.itemKind === 'card';
  switch (entry.action) {
    case 'card':
      return `Submitted card for ${amount}at ${where}`;
    case 'uncertain':
      return `Result unknown at ${where}`;
    case 'permission':
      return card ? 'Changed payment permission' : `Changed access to ${where}`;
    case 'reveal':
      return card ? 'Revealed a saved card value' : `Revealed a saved value for ${where}`;
    case 'session':
      return `Opened a saved session on ${where}`;
    case 'code':
      return `Entered a code on ${where}`;
    case 'held':
      return card ? `Didn’t pay at ${where}` : `Didn’t sign in to ${where}`;
    case 'asked':
      return card ? `Asked to pay ${amount}at ${where}` : `Asked to sign in to ${where}`;
    default:
      return `Submitted a login to ${where}`;
  }
}

function vaultActivityTranslated(
  entry: VaultActivityEntry,
  money: string | undefined,
  t: TFunction<'common'>,
) {
  const where = entry.origin ? siteTranslated(entry.origin, t) : t('vaultActivity.website');
  const card = entry.itemKind === 'card';
  switch (entry.action) {
    case 'card':
      return money
        ? t('vaultActivity.cardAmount', { amount: money, where })
        : t('vaultActivity.card', { where });
    case 'uncertain':
      return t('vaultActivity.uncertain', { where });
    case 'permission':
      return card ? t('vaultActivity.permissionCard') : t('vaultActivity.permission', { where });
    case 'reveal':
      return card ? t('vaultActivity.revealCard') : t('vaultActivity.reveal', { where });
    case 'session':
      return t('vaultActivity.session', { where });
    case 'code':
      return t('vaultActivity.code', { where });
    case 'held':
      return card ? t('vaultActivity.heldCard', { where }) : t('vaultActivity.held', { where });
    case 'asked':
      if (!card) return t('vaultActivity.asked', { where });
      return money
        ? t('vaultActivity.askedCardAmount', { amount: money, where })
        : t('vaultActivity.askedCard', { where });
    default:
      return t('vaultActivity.login', { where });
  }
}

function siteTranslated(origin: string, t: TFunction<'common'>) {
  try {
    return new URL(origin).host.replace(/^www\./, '');
  } catch {
    return t('vaultActivity.website');
  }
}
