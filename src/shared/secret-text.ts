import {
  addRedactionSpan,
  redactionMatches,
  renderRedactionSpans,
  type RedactionSpan,
} from './redaction-spans.ts';

const hidden = '[redacted]';
const secretNames =
  'password|passwd|pwd|passphrase|secret|clientsecret|authorization|proxyauthorization|cookie|setcookie|apikey|xapikey|xauthtoken|xcsrftoken|csrftoken|sessiontoken|accesskey|ownerkey|privatekey|signingkey|masterkey|vaultkey|token|accesstoken|refreshtoken|idtoken|bottoken|credential|credentials|otp|otpcode|verificationcode|totp|totpsecret|cvv|cvc|pan|cardnumber';
const secretKey = new RegExp(`^(?:${secretNames})$`, 'i');
const secretSuffix = new RegExp(
  `(?:${secretNames
    .split('|')
    .map((name) => `${name.length < 5 ? '(?:^|_)' : ''}${name.split('').join('_*')}`)
    .join('|')})$`,
  'i',
);
const fieldCharacters = String.raw`[\p{L}\p{N}_.$-]`;
const fieldIdentifier = new RegExp(`^${fieldCharacters}+$`, 'u');
const assignmentPrefix = new RegExp(
  String.raw`((["']?)(?<!${fieldCharacters})(${fieldCharacters}+)\2\s*[:=]\s*)`,
  'gu',
);
const assignmentValue = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}&]+/y;

const privateKeyStart = '-----BEGIN [^-]*PRIVATE KEY-----';
const privateKeyPattern = new RegExp(privateKeyStart, 'g');
const bearerToken = /\bBearer\s+[A-Za-z0-9+/_.=:~-]+/gi;
const basicToken = /\bBasic\s+([A-Za-z0-9+/_.=:-]+)/gi;
const privateHeader =
  /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*[^\r\n]+/gi;
const privateRoute = /((?:https?:\/\/[^\s/"'<>]+)?\/(?:vault|credentials|approvals)\/)[^\s"'<>]+/gi;
const privateQuery =
  /([?&#](?:access_token|refresh_token|id_token|token|code|state|key|api_key|secret|password|signature|sig|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)=)[^\s&"'<>]*/gi;
const privateUserInfo = /(\b[a-z][a-z\d+.-]{0,20}:\/\/)[^\s/@]+:[^\s/@]+@/gi;
const base64Data = /\bdata:[^,\s]+;base64,[A-Za-z0-9+/=]+/g;

const tokenShapes = String.raw`\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{20,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{36}|\d{8,10}:AA[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b|${privateKeyStart}`;
export const secretToken = new RegExp(tokenShapes);
const tokenShapesGlobal = new RegExp(tokenShapes, 'g');
const secretFieldCache = new Map<string, boolean>();

export function secretField(key: string) {
  const cached = secretFieldCache.get(key);
  if (cached !== undefined) return cached;
  const result =
    secretKey.test(key.replace(/[^a-z0-9]/gi, '')) ||
    (fieldIdentifier.test(key) &&
      secretSuffix.test(
        key
          .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1_$2')
          .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1_$2')
          .replace(/[^a-z0-9]/gi, '_'),
      ));
  if (secretFieldCache.size >= 1024) secretFieldCache.clear();
  secretFieldCache.set(key, result);
  return result;
}

function secretAssignmentSpans(input: string) {
  if (!input.includes(':') && !input.includes('=')) return [];
  const spans: RedactionSpan[] = [];
  assignmentPrefix.lastIndex = 0;
  for (let match = assignmentPrefix.exec(input); match; match = assignmentPrefix.exec(input)) {
    if (!secretField(match[3])) continue;
    assignmentValue.lastIndex = assignmentPrefix.lastIndex;
    const found = assignmentValue.exec(input);
    if (!found) continue;
    addRedactionSpan(spans, found.index, assignmentValue.lastIndex, hidden);
    assignmentPrefix.lastIndex = assignmentValue.lastIndex;
  }
  return spans;
}

function validBasic(token: string) {
  const decoded = Buffer.from(token, 'base64');
  const encoded = decoded.toString('base64');
  return decoded.includes(58) && (token === encoded || token === encoded.replace(/=+$/u, ''));
}

export function secretTextSpans(input: string) {
  const spans: RedactionSpan[] = [];
  const whole = (pattern: RegExp, replacement = hidden) =>
    redactionMatches(
      input,
      pattern,
      (match) => addRedactionSpan(spans, match.index, match.index + match[0].length, replacement),
      true,
    );
  const suffix = (pattern: RegExp, trailing = 0) =>
    redactionMatches(
      input,
      pattern,
      (match) =>
        addRedactionSpan(
          spans,
          match.index + match[1].length,
          match.index + match[0].length - trailing,
          hidden,
        ),
      true,
    );
  if (input.includes('-----BEGIN ')) {
    let keyEnd = 0;
    redactionMatches(input, privateKeyPattern, (match) => {
      if (match.index < keyEnd) return;
      const bodyStart = match.index + match[0].length;
      const endMarker = match[0].replace('-----BEGIN ', '-----END ');
      const end = input.indexOf(endMarker, bodyStart);
      const nested = input.indexOf('-----BEGIN ', bodyStart);
      keyEnd = end >= 0 && (nested < 0 || nested > end) ? end + endMarker.length : input.length;
      addRedactionSpan(spans, match.index, keyEnd, hidden);
    });
  }
  whole(bearerToken);
  redactionMatches(
    input,
    basicToken,
    (match) => {
      if (validBasic(match[1]))
        addRedactionSpan(spans, match.index, match.index + match[0].length, hidden);
    },
    true,
  );
  if (input.includes(':')) whole(privateHeader);
  whole(tokenShapesGlobal);
  if (input.includes('/')) suffix(privateRoute);
  if (input.includes('=')) suffix(privateQuery);
  if (input.includes('://')) suffix(privateUserInfo, 1);
  for (const span of secretAssignmentSpans(input))
    addRedactionSpan(spans, span.start, span.end, span.replacement);
  if (input.includes('data:')) whole(base64Data, '[binary omitted]');
  return spans;
}

export function redactSecretText(value: string): string {
  return renderRedactionSpans(value, secretTextSpans(value));
}

const ibanLengths = Object.fromEntries(
  'AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30'
    .split(' ')
    .map((entry) => [entry.slice(0, 2), Number(entry.slice(2))]),
);

export const ibanShape = /\b[A-Za-z]{2}\d{2}(?:[ -]?[A-Za-z0-9]){11,30}\b/g;

function luhn(digits: string) {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

function cardIssuer(digits: string) {
  const two = Number(digits.slice(0, 2));
  const four = Number(digits.slice(0, 4));
  const three = Number(digits.slice(0, 3));
  return (
    digits[0] === '4' ||
    (two >= 51 && two <= 55) ||
    (four >= 2221 && four <= 2720) ||
    two === 34 ||
    two === 37 ||
    (three >= 300 && three <= 305) ||
    two === 36 ||
    two === 38 ||
    four === 6011 ||
    two === 65 ||
    (three >= 644 && three <= 649) ||
    (four >= 3528 && four <= 3589) ||
    two === 62 ||
    two === 50 ||
    (two >= 56 && two <= 69)
  );
}

const cardShape = (digits: string) => digits.length >= 13 && digits.length <= 19 && luhn(digits);

export function cardNumber(candidate: string) {
  const digits = candidate.replace(/\D/g, '');
  return cardShape(digits) && cardIssuer(digits);
}

function mod97(value: string) {
  let remainder = 0;
  for (const char of value) {
    const code = char >= 'A' && char <= 'Z' ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of code) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

export function iban(candidate: string) {
  const compact = candidate.replace(/[ -]/g, '').toUpperCase();
  return (
    ibanLengths[compact.slice(0, 2)] === compact.length &&
    mod97(compact.slice(4) + compact.slice(0, 4)) === 1
  );
}

export function holdsCard(text: string, isCard = cardNumber) {
  for (const [run] of text.matchAll(/\d+(?:[\s-]+\d+)*/g)) {
    const groups = run.split(/[\s-]+/);
    for (let start = 0; start < groups.length; start++) {
      let digits = '';
      for (let end = start; end < groups.length; end++) {
        digits += groups[end];
        if (digits.length > 19) break;
        if (isCard(digits)) return true;
      }
    }
  }
  return false;
}

function holdsIban(text: string) {
  return [...text.matchAll(ibanShape)].some(([match]) => {
    const compact = match.replace(/[ -]/g, '');
    return iban(compact.slice(0, ibanLengths[compact.slice(0, 2).toUpperCase()]));
  });
}

const awsSecret =
  /(?<![\w/+=])(?=[\w/+]{0,39}[A-Z])(?=[\w/+]{0,39}[a-z])(?=[\w/+]{0,39}\d)[A-Za-z0-9/+]{40}(?![\w/+=])/;
const statedSecret = new RegExp(
  String.raw`\b(?:pass(?:word|phrase|code|wd)|pwd|pin|cvv|cvc|otp|(?:api|access|secret|private)[ _-]?key|(?:one[ -]time|security|verification|login|sign[ -]in)[ ]code)s?(?:[ ](?:code|number))?` +
    String.raw`(?:\s+(?:is|was)\s+(?!(?:not|never|only|private|confidential|secret|for|in|the)\b)\S{3,}|\s*[:=]\s*\S{3,}|[\s#-]+(?:to\s+)?(?=\S*\d)\S{4,})`,
  'i',
);

export function holdsSecret(text: string) {
  const unbroken = text.replace(/\s*\n\s*/g, '');
  return [text, ...(unbroken === text ? [] : [unbroken])].some(
    (value) =>
      statedSecret.test(value) ||
      awsSecret.test(value) ||
      holdsCard(value, cardShape) ||
      holdsIban(value) ||
      secretTextSpans(value).length > 0,
  );
}
