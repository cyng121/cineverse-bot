export interface Env {
  // secrets (set in Cloudflare -> Settings -> Variables and Secrets, type "Secret")
  SUPABASE_SERVICE_ROLE_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string; // any long random string you invent
  SETUP_KEY: string;               // any long random string; protects /setup
  TMDB_READ_TOKEN: string;         // TMDB "API Read Access Token"
  GITHUB_WEBHOOK_SECRET: string;   // same string you type in the GitHub webhook "Secret" box
  // plain variables
  SUPABASE_URL: string;            // https://xxxx.supabase.co
  SITE_URL: string;                // https://cineverse.hiotaku.in
  ADMIN_CHAT_IDS: string;          // your Telegram chat id(s), comma separated
  ALLOWED_DOMAINS?: string;        // extra domains allowed in comments
  BANNED_WORDS?: string;           // extra words, comma separated
  MIN_POPULARITY?: string;         // default 30
  MAX_RELEASES_PER_RUN?: string;   // default 5
}

export const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== '' ? n : d;
};
export const list = (v: string | undefined) =>
  (v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
