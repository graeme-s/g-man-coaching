// Login for the MCP endpoint: GitHub sign-in, restricted to ONE GitHub account.
// Flow: Claude -> /authorize (consent page) -> GitHub -> /callback (allow-list check) -> token for Claude.
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./index";
import { enabledGroups, type WriteGroup } from "./writes";
import { GITHUB_TIMEOUT_MS, TimeoutError, timedFetch, type FetchFn } from "./intervals";

// What we remember about a signed-in user (encrypted by the OAuth library, handed to the MCP handler).
export type AuthProps = { login: string; githubId: string };

// Who GitHub says the user is: the (renameable) login name and the (permanent) numeric id.
export type GithubUser = { login: string; id: string };

// The login check. Case-insensitive; an empty/unset allowed login never matches anyone.
export function isAllowedLogin(login: unknown, allowed: string | undefined): boolean {
  if (typeof login !== "string" || !allowed) return false;
  const want = allowed.trim().toLowerCase();
  return want !== "" && login.trim().toLowerCase() === want;
}

// The id check. Exact match on the numeric id; an empty/unset allowed id or a missing id never matches.
export function isAllowedGithubId(id: unknown, allowed: string | undefined): boolean {
  const got = typeof id === "number" ? String(id) : typeof id === "string" ? id.trim() : "";
  const want = (allowed ?? "").trim();
  return want !== "" && got === want;
}

// THE allow-list: the login AND the numeric id must both match (logins can be renamed and reused, ids cannot).
export function isAllowedUser(user: { login?: unknown; id?: unknown }, env: Pick<Env, "ALLOWED_GITHUB_LOGIN" | "ALLOWED_GITHUB_ID">): boolean {
  return isAllowedLogin(user.login, env.ALLOWED_GITHUB_LOGIN) && isAllowedGithubId(user.id, env.ALLOWED_GITHUB_ID);
}

// Escape text before putting it in HTML (client names come from the outside world).
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers?: Headers): Response {
  const h = new Headers(headers);
  h.set("Content-Type", "text/html; charset=utf-8");
  // No form-action on purpose: Chrome applies it to the redirects after a form submit, and Allow/Deny
  // redirects to github.com or the client's own redirect address, which it would block.
  h.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Cache-Control", "no-store");
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
button{font:inherit;padding:.6rem 1.2rem;margin-right:.5rem;cursor:pointer}</style>
<h1>${esc(title)}</h1>${body}`;
  return new Response(html, { status, headers: h });
}

// Plain-English names for the write groups, shown on the consent page.
const GROUP_LABELS: Record<WriteGroup, string> = {
  thresholds: "threshold settings (FTP, LTHR, max HR)",
  calendar: "calendar entries",
  notes: "activity notes and feedback",
  plan: "this week's planned sessions",
  wellness: "wellness notes",
};

// What the app is asking for: read access always, plus whichever write groups are switched on.
function consentWording(env: Env): string {
  const labels = [...enabledGroups(env)].map((g) => GROUP_LABELS[g]);
  if (labels.length === 0) return "wants to read your training data.";
  return `wants to read your training data and make changes in intervals.icu: ${esc(labels.join(", "))}.`;
}

const notAuthorised = (login: string | undefined, headers?: Headers) =>
  page(
    "Not authorised",
    `<p>${login ? `The GitHub account <strong>${esc(login)}</strong> is` : "This GitHub account is"} not allowed to use this server.</p>
<p>G Man Coaching is a private service. No access was granted.</p>`,
    403,
    headers,
  );

// GitHub's login page URL. The "state" ties the round trip to this browser (made by the OAuth library).
function githubAuthorizeUrl(env: Env, redirectUri: string, state: string): string {
  const u = new URL("https://github.com/login/oauth/authorize");
  u.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("state", state);
  u.searchParams.set("allow_signup", "false");
  return u.toString();
}

// Swap GitHub's one-time code for the user's GitHub login name and numeric id. Returns undefined on any failure.
// We only keep those two; the GitHub token is thrown away straight after.
// A GitHub call that takes longer than 10 s counts as a failure (undefined), so the "Sign-in problem" page shows.
export async function fetchGithubUser(env: Env, code: string, redirectUri: string): Promise<GithubUser | undefined> {
  try {
    return await lookUpGithubUser(env, code, redirectUri);
  } catch (err) {
    if (err instanceof TimeoutError) return undefined;
    throw err;
  }
}

async function lookUpGithubUser(env: Env, code: string, redirectUri: string): Promise<GithubUser | undefined> {
  const githubFetch: FetchFn = (input, init) => fetch(input, init);
  const timeoutMessage = "GitHub did not answer within 10 s";
  const tokenRes = await timedFetch(githubFetch, "https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  }, GITHUB_TIMEOUT_MS, timeoutMessage);
  if (!tokenRes.ok) return undefined;
  const { access_token } = (await tokenRes.json()) as { access_token?: string };
  if (!access_token) return undefined;

  const userRes = await timedFetch(githubFetch, "https://api.github.com/user", {
    headers: { Authorization: `Bearer ${access_token}`, "User-Agent": "g-man-coaching", Accept: "application/vnd.github+json" },
  }, GITHUB_TIMEOUT_MS, timeoutMessage);
  if (!userRes.ok) return undefined;
  const { login, id } = (await userRes.json()) as { login?: unknown; id?: unknown };
  if (typeof login !== "string" || typeof id !== "number" || !Number.isSafeInteger(id)) return undefined;
  return { login, id: String(id) };
}

// Turn library errors into friendly pages (or a redirect back to Claude where that is safe).
function errorResponse(error: unknown): Response {
  if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
  if (error instanceof AuthorizationError) {
    return page("Sign-in problem", `<p>${esc(error.description)}</p><p>Please start again from Claude.</p>`, 400);
  }
  if (error instanceof CimdFetchError) {
    return page("Sign-in problem", "<p>The app asking for access could not be verified.</p>", 400);
  }
  throw error; // a real bug or outage: let it be a 500
}

// GET /authorize: Claude sends the user here. Show "Allow this app?".
async function showConsent(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  return page(
    "Connect to G Man Coaching",
    `<p><strong>${esc(details.clientName)}</strong> ${consentWording(env)}</p>
<p>After you allow, you will sign in with GitHub. Access will be sent to <strong>${esc(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p><strong>Warning:</strong> this sends access to an app on your own computer.</p>" : ""}
<form method="post">
<input type="hidden" name="handle" value="${esc(consent.handle)}">
<button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button>
</form>`,
    200,
    consent.headers,
  );
}

// POST /authorize: the user pressed Allow or Deny. On Allow, send them to GitHub.
async function handleConsentChoice(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
  headers.set("Location", githubAuthorizeUrl(env, new URL("/callback", request.url).toString(), state));
  return new Response(null, { status: 302, headers });
}

// GET /callback: GitHub sends the user back here. Check who they are, then finish (or refuse).
export async function handleCallback(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    // Recovers Claude's original request; refuses if the "state" or browser cookie does not match.
    const { request: original, headers } = await oauth.finishUpstream(request);
    const params = new URL(request.url).searchParams;

    // The user pressed Cancel at GitHub.
    if (params.get("error")) {
      headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
      return new Response(null, { status: 302, headers });
    }

    const code = params.get("code");
    const user = code ? await fetchGithubUser(env, code, new URL("/callback", request.url).toString()) : undefined;
    if (!user) return page("Sign-in problem", "<p>GitHub sign-in failed. Please try again.</p>", 400, headers);

    // THE gate: only the owner gets a token. Anyone else: refuse, issue nothing.
    if (!isAllowedUser(user, env)) return notAuthorised(user.login, headers);
    const { login, id } = user;

    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: login.toLowerCase(),
      metadata: { login, githubId: id },
      scope: original.scope,
      props: { login, githubId: id } satisfies AuthProps,
    });
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  } catch (error) {
    return errorResponse(error);
  }
}

// Routes for /authorize and /callback. Returns undefined for any other path.
export async function handleAuthRoutes(request: Request, env: Env): Promise<Response | undefined> {
  const { pathname } = new URL(request.url);
  try {
    if (pathname === "/authorize" && request.method === "GET") return await showConsent(request, env);
    if (pathname === "/authorize" && request.method === "POST") return await handleConsentChoice(request, env);
    if (pathname === "/callback" && request.method === "GET") return await handleCallback(request, env);
  } catch (error) {
    return errorResponse(error);
  }
  return undefined;
}
