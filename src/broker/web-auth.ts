import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';

const TICKET_TTL_MS = 5 * 60_000;
const MAX_TICKETS = 20;
const MAX_SESSIONS = 20;

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

function digest(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function page(title: string, body: string, head = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${head}<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0c10;color:#e8ecf3;font:16px/1.6 system-ui,sans-serif}main{max-width:30rem;padding:2rem}h1{font-size:1.35rem;margin:0 0 .5rem}p{color:#b3bccb;margin:.5rem 0}code{color:#4fd1c5;background:#151a22;padding:.1rem .4rem;border-radius:4px}</style></head><body><main>${body}</main></body></html>`;
}

/**
 * Loopback is shared by every user on the machine, so the dashboard needs its own login. Only
 * someone who can read the owner's 0600 Unix socket can ask for a ticket.
 */
export class WebAuth {
  private readonly tickets = new Map<string, number>();
  private readonly sessions = new Set<string>();

  constructor(
    private readonly baseUrl: string,
    private readonly sessionDir: string,
  ) {}

  // Cookies ignore ports: without the port in the name, two sessions would sign each other out.
  private get cookieName(): string {
    return `dev_squad_${new URL(this.baseUrl).port}`;
  }

  createLogin(): { url: string; expiresAt: string } {
    const now = Date.now();
    for (const [key, expires] of this.tickets) {
      if (expires <= now || this.tickets.size >= MAX_TICKETS) this.tickets.delete(key);
    }
    const ticket = crypto.randomBytes(32).toString('base64url');
    const expires = now + TICKET_TTL_MS;
    this.tickets.set(digest(ticket), expires);
    return {
      url: `${this.baseUrl}/login?ticket=${ticket}`,
      expiresAt: new Date(expires).toISOString(),
    };
  }

  /**
   * A private page that forwards to the login link. Open this instead of the link: command-line
   * arguments are visible to other users in the process list.
   */
  writeLauncher(url: string): string {
    const file = path.join(this.sessionDir, 'open-dashboard.html');
    fs.rmSync(file, { force: true });
    fs.writeFileSync(
      file,
      page(
        'Opening dev-squad',
        `<h1>Opening the dashboard</h1><p><a style="color:#4fd1c5" href="${url}">Continue</a></p>`,
        `<meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${url}">`,
      ),
      { mode: 0o600 },
    );
    return file;
  }

  isSignedIn(req: http.IncomingMessage): boolean {
    for (const pair of (req.headers.cookie ?? '').split(';')) {
      const eq = pair.indexOf('=');
      if (eq === -1 || pair.slice(0, eq).trim() !== this.cookieName) continue;
      if (this.sessions.has(digest(pair.slice(eq + 1).trim()))) return true;
    }
    return false;
  }

  handleLogin(ticket: string | null, res: http.ServerResponse): void {
    const key = digest(ticket ?? '');
    const expires = this.tickets.get(key);
    this.tickets.delete(key);
    if (expires === undefined || expires <= Date.now()) {
      this.sendSignedOut(res, 'This sign-in link has expired or was already used.');
      return;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const oldest = this.sessions.values().next().value;
    if (this.sessions.size >= MAX_SESSIONS && oldest) this.sessions.delete(oldest);
    this.sessions.add(digest(token));
    // A page rather than a 302: browsers withhold a Strict cookie from a redirect that began
    // on another site or file.
    res.writeHead(200, {
      ...PAGE_HEADERS,
      'Set-Cookie': `${this.cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`,
    });
    res.end(page('Signed in', '<h1>Signed in</h1><p><a style="color:#4fd1c5" href="/">Open the dashboard</a></p>', '<meta http-equiv="refresh" content="0;url=/">'));
  }

  sendSignedOut(res: http.ServerResponse, reason = 'This dashboard is private to the person running the session.'): void {
    res.writeHead(401, PAGE_HEADERS);
    res.end(
      page(
        'dev-squad: sign in',
        `<h1>Sign in to dev-squad</h1><p>${reason}</p><p>Type <code>/web</code> in the cockpit, or run <code>dev-squad web</code> in the project folder, to get a new link.</p>`,
      ),
    );
  }
}
