const CLUB_SLUG = /^[a-z0-9-]+$/;

export const PORTAL_ORIGIN = "https://zdrofit.pl";

/** The portal hasn't been seen to tie a session to its user agent, but a common desktop one draws less notice. */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

function club(slug: string): string {
  if (!CLUB_SLUG.test(slug)) throw new Error("Invalid club slug");
  return `/kluby-fitness/${slug}/grafik-zajec`;
}

export const portalPaths = {
  /**
   * For a browser only: the hash opens the login dialog and is never sent to the
   * server. Putting it in an HTTP request's Origin or Referer was an MVP bug.
   */
  loginPage: "/#logowanie",
  sessionCheck: "/zajecia",
  schedule: club,
  classPage: (slug: string, id: number) => `${club(slug)}/${id}`,
  unregisterPage: (slug: string, id: number) => `${club(slug)}/${id}/zapisz`,
  register: (id: number) => `/grafik-zajec/${id}`,
  unregister: (id: number) => `/grafik-zajec/${id}/wypisz`,
};

/** The login form's fields, as seen on 2026-11-24. The captcha and submit stay with the human. */
export const LOGIN_FIELDS = {
  email: 'input[name="member_login_form[email]"]',
  password: 'input[name="member_login_form[password]"]',
} as const;

const CLUB_FROM_LINK = /kluby-fitness\/([a-z0-9-]+)/i;

export function clubSlugFromLink(link: string): string | null {
  return link.match(CLUB_FROM_LINK)?.[1]?.toLowerCase() ?? null;
}
