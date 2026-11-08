// Pure moderation logic: no network, easy to test.

export const DEFAULT_BANNED_WORDS = [
  'fuck', 'fucking', 'fucker', 'fuckers', 'motherfucker', 'shit', 'shitty',
  'bitch', 'bitches', 'bastard', 'asshole', 'assholes', 'dickhead', 'cunt',
  'slut', 'whore', 'nigger', 'nigga', 'faggot', 'retard', 'retarded',
];

// Subdomains are allowed automatically. Add your own site via ALLOWED_DOMAINS.
export const DEFAULT_ALLOWED_DOMAINS = [
  'youtube.com', 'youtu.be', 'imdb.com', 'themoviedb.org', 'tmdb.org', 'tenor.com',
  'giphy.com', 'imgur.com', 'wikipedia.org', 'myanimelist.net', 'anilist.co',
  'letterboxd.com', 'rottentomatoes.com', 'supabase.co', 'pages.dev',
];

export type Kind = 'profanity' | 'spam_flood' | 'spam_repeat' | 'spam_link';

export const REASONS: Record<Kind, string> = {
  profanity: 'inappropriate language',
  spam_flood: 'sending messages too fast',
  spam_repeat: 'repeating the same message',
  spam_link: 'a link that is not allowed',
};

const LEET: Record<string, string> = { '@': 'a', $: 's', '0': 'o', '1': 'i', '3': 'e', '4': 'a', '7': 't', '!': 'i', '5': 's' };

export const collapse = (s: string) => s.toLowerCase().replace(/(.)\1+/g, '$1');

/** Two normalised views of a message used for whole-word profanity matching. */
export function forms(text: string): [string, string] {
  const s = [...text.toLowerCase()].map((c) => LEET[c] ?? c).join('').replace(/(.)\1+/g, '$1');
  const a = ' ' + s.replace(/[^a-z]+/g, ' ') + ' ';
  const joined = s.replace(/[._*\-]+/g, '').replace(/[^a-z]+/g, ' ');
  // "f u c k" -> "fuck": join runs of single letters
  const b = ' ' + joined.replace(/\b([a-z]) (?=[a-z]\b)/g, '$1') + ' ';
  return [a, b];
}

export function hasProfanity(text: string, banned: string[]): boolean {
  const [a, b] = forms(text);
  return banned.some((w) => {
    const needle = ' ' + collapse(w) + ' ';
    return a.includes(needle) || b.includes(needle);
  });
}

const SCHEME_RE = /(?:https?:\/\/|www\.)([a-z0-9.-]+)/gi;
const BARE_RE = /\b((?:[a-z0-9-]+\.)+(?:com|net|org|io|gg|ly|xyz|top|tk|ru|cc|me|co|info|biz|link|click|club|site|online|shop|live|app|to|ml|ga|cf|gq|icu|vip|fun))\b/gi;

export function hostsIn(text: string): string[] {
  const out: string[] = [];
  for (const re of [SCHEME_RE, BARE_RE]) {
    for (const m of text.matchAll(re)) {
      out.push(m[1].toLowerCase().replace(/^www\./, '').replace(/\.+$/, ''));
    }
  }
  return out;
}

export function hasBadLink(text: string, allowed: string[]): boolean {
  return hostsIn(text).some((h) => !allowed.some((d) => h === d || h.endsWith('.' + d)));
}

export const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Escalation ladder by number of violations in the last 24h (including this one). */
export function ladder(n: number): { mins: number; severity: 'low' | 'medium' | 'high' } {
  const mins = n >= 7 ? 1440 : n >= 5 ? 30 : n >= 3 ? 5 : 0;
  const severity = n >= 7 ? 'high' : n >= 3 ? 'medium' : 'low';
  return { mins, severity };
}

export const FLOOD_LIMIT = 5;       // more than 5 messages ...
export const FLOOD_WINDOW_MS = 10_000; // ... within 10 seconds
export const REPEAT_WINDOW_MS = 60_000;
export const REPEAT_LIMIT = 2;      // 3rd identical message in 60s
export const REVIEW_AT = 7;         // violations in 24h that trigger admin review

export const humanMins = (m: number) => (m >= 60 ? `${m / 60} hour(s)` : `${m} minutes`);
