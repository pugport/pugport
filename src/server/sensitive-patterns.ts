export type TextSpan = { start: number; end: number };

const secretUrlParam =
  /token|secret|password|credential|signature|authorization|api[-_]?key|access[-_]?key|^key$|^sig$|^code$/i;
const secretUrlHash = /token|secret|password|credential|authorization|api[-_]?key/i;

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    let changed = false;
    if (parsed.username || parsed.password) {
      parsed.username = '[redacted]';
      parsed.password = '';
      changed = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (secretUrlParam.test(key)) {
        parsed.searchParams.set(key, '[redacted]');
        changed = true;
      }
    }
    if (parsed.hash && secretUrlHash.test(parsed.hash)) {
      parsed.hash = '[redacted]';
      changed = true;
    }
    return changed ? parsed.toString().replace(/%5Bredacted%5D/g, '[redacted]') : url;
  } catch {
    return '[redacted invalid URL]';
  }
}

/** The same parts redactUrl removes, located in the raw URL text instead of the re-serialized one. */
function urlSecretSpans(url: string): TextSpan[] {
  try {
    new URL(url);
  } catch {
    return [{ start: 0, end: url.length }];
  }
  const spans: TextSpan[] = [];
  const authorityStart = url.indexOf('//') + 2;
  const authorityEnd = url.slice(authorityStart).search(/[/?#\\]|$/) + authorityStart;
  const at = url.lastIndexOf('@', authorityEnd - 1);
  if (at >= authorityStart) spans.push({ start: authorityStart, end: at });
  const hashAt = url.indexOf('#', authorityEnd);
  const queryAt = url.indexOf('?', authorityEnd);
  if (queryAt >= 0 && (hashAt < 0 || queryAt < hashAt)) {
    let offset = queryAt + 1;
    for (const pair of url.slice(offset, hashAt < 0 ? undefined : hashAt).split('&')) {
      const equals = pair.indexOf('=');
      let key = equals < 0 ? pair : pair.slice(0, equals);
      try {
        key = decodeURIComponent(key.replace(/\+/g, ' '));
      } catch {
        // Keep the raw key: URL parsing tolerates malformed escapes.
      }
      if (equals >= 0 && equals < pair.length - 1 && secretUrlParam.test(key))
        spans.push({ start: offset + equals + 1, end: offset + pair.length });
      offset += pair.length + 1;
    }
  }
  if (hashAt >= 0 && hashAt < url.length - 1 && secretUrlHash.test(url.slice(hashAt)))
    spans.push({ start: hashAt + 1, end: url.length });
  return spans;
}

type CredentialRule = {
  pattern: RegExp;
  replacement: string | ((match: string) => string);
  /** Leading capture groups that are labels kept by the replacement, not part of the secret. */
  keep?: number;
  spans?: (match: string) => TextSpan[];
  /** Attachment bodies are content, not credentials; only review capture drops them. */
  credential?: false;
};

/** Ordered: redactCredentials applies them in sequence, so later rules see earlier replacements. */
const credentialRules: CredentialRule[] = [
  {
    pattern: /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g,
    replacement: '[redacted private key]',
  },
  {
    pattern: /(^|\n)(\s*(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)\s*:\s*)[^\r\n]*/gi,
    replacement: '$1$2[redacted]',
    keep: 2,
  },
  { pattern: /\b(?:sk|pk|xai)-[\w-]+/gi, replacement: '[redacted]' },
  {
    pattern: /\b(?:gh[pousr]_[\w]+|github_pat_[\w]+|xox[baprs]-[\w-]+|AKIA[A-Z0-9]{16}|AIza[\w-]{20,})\b/g,
    replacement: '[redacted]',
  },
  { pattern: /\beyJ[\w-]+(?:\.[\w-]+){0,2}\b/g, replacement: '[redacted]' },
  { pattern: /((?:bearer|basic)\s+)[^\s"',;]+/gi, replacement: '$1[redacted]', keep: 1 },
  {
    pattern:
      /\b(["']?(?:[\w-]*(?:api[_-]?key|access[_-]?key|token|password|secret)|authorization|credentials?|cookie)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&#]+)/gi,
    replacement: '$1[redacted]',
    keep: 1,
  },
  { pattern: /\bhttps?:\/\/[^\s<>"']+/gi, replacement: redactUrl, spans: urlSecretSpans },
  { pattern: /data:[^;,\s]+;base64,[^\s"']+/gi, replacement: '[redacted attachment content]', credential: false },
];

/** Credential families shared by Task Router review capture, cloud inference and the Hybrid privacy gate. */
export function redactCredentials(text: string): string {
  return credentialRules.reduce(
    (value, rule) =>
      typeof rule.replacement === 'string'
        ? value.replace(rule.pattern, rule.replacement)
        : value.replace(rule.pattern, rule.replacement),
    text,
  );
}

/** Where redactCredentials would replace a credential value, measured on the original text. */
export function credentialSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  for (const rule of credentialRules) {
    if (rule.credential === false) continue;
    for (const match of text.matchAll(rule.pattern)) {
      const start = match.index;
      const parts = rule.spans
        ? rule.spans(match[0])
        : [{ start: match.slice(1, (rule.keep ?? 0) + 1).join('').length, end: match[0].length }];
      for (const part of parts)
        if (part.end > part.start) spans.push({ start: start + part.start, end: start + part.end });
    }
  }
  return spans;
}

/** Absolute paths under a user's home folder, which name the account. */
export const userPathPattern =
  /(?:[A-Za-z]:[\\/]+[Uu]sers[\\/]+[^\\/\s]+[\\/]+|(?<![\w.-])\/(?:Users|home)\/[^/\s]+\/)[^\s"'<>)]*/g;

/** Email addresses with their offsets; the GitHub outbound scan applies its own allow lists on top. */
export function findEmails(text: string): Array<TextSpan & { text: string }> {
  const found: Array<TextSpan & { text: string }> = [];
  if (!text.includes('@')) return found;
  for (const word of text.matchAll(/[\w.+@-]+/g)) {
    const pieces = word[0].split('@');
    let offset = word.index;
    for (let i = 1; i < pieces.length; i++) {
      const local = pieces[i - 1]!;
      const localStart = offset;
      offset += local.length + 1;
      if (!local) continue;
      const labels = pieces[i]!.split('.');
      let end = -1;
      let suffix = '';
      for (let j = 1; j < labels.length; j++) {
        if (!labels[j - 1] || !/^[\w-]+$/.test(labels[j - 1]!)) break;
        const tld = labels[j]!.match(/^[a-z]{2,}/i)?.[0];
        if (tld) {
          end = j;
          suffix = tld;
        }
      }
      if (end < 1) continue;
      const match = `${local}@${[...labels.slice(0, end), suffix].join('.')}`;
      found.push({ start: localStart, end: localStart + match.length, text: match });
    }
  }
  return found;
}
