// Error reports to Heimdall (Sentry-compatible ingest), without dependencies: a git pull is the whole update,
// so there is no npm install and no @sentry/node. The DSN lives in the code on purpose, so every office
// (also in a colleague's Docker container) reports without any configuration. Only crashes and page errors
// are sent: a stack trace with paths relative to this folder, the version and the OS. Never session content.
// Off with AGENT_OFFICE_NO_ERROR_REPORTS=1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DSN = 'https://d4abbc2a45d492b2e12c551e41713664@heimdall.vanemmerik.net/9';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_PER_RUN = 30; // a loop that keeps throwing must not flood Heimdall

function parseDsn(dsn) {
  const u = new URL(dsn);
  return { key: u.username, url: `${u.protocol}//${u.host}/api/${u.pathname.replace(/^\/+/, '')}/envelope/` };
}

/** V8 stack → Sentry frames (oldest first). Paths inside the office become relative; others keep only their file name. */
export function parseStack(stack = '', root = ROOT) {
  const frames = [];
  for (const line of String(stack).split('\n')) {
    // V8: "    at fn (file:1:2)" or "    at file:1:2"; Firefox/Safari: "fn@url:1:2"
    const m = line.match(/^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/) || line.match(/^\s*([^@\s]*)@(.+?):(\d+):(\d+)$/);
    if (!m) continue;
    let file = m[2].replace(/^file:\/\//, '').replace(/^https?:\/\/[^/]+\//, 'web/');
    const inApp = file.startsWith(root + path.sep) || file.startsWith('web/');
    if (file.startsWith(root + path.sep)) file = path.relative(root, file).split(path.sep).join('/');
    else if (!inApp && !file.startsWith('node:')) file = path.basename(file); // no home folders or user names
    frames.unshift({ function: m[1] || '?', filename: file, lineno: +m[3], colno: +m[4], in_app: inApp });
  }
  return frames;
}

const HOME = os.homedir();
/** Replace the home folder (and with it the user name) by ~. */
export const scrubHome = (s, home = HOME) => (home && home.length > 1 ? String(s).split(home).join('~') : String(s));

/** Turn anything thrown into a Sentry exception value. */
function exceptionOf(err) {
  const e = err instanceof Error ? err : { name: 'Error', message: typeof err === 'string' ? err : JSON.stringify(err), stack: '' };
  return { type: e.name || 'Error', value: scrubHome(String(e.message || '').slice(0, 1000)), stacktrace: { frames: parseStack(e.stack) } };
}

export function createReporter({ dsn = DSN, enabled = !process.env.AGENT_OFFICE_NO_ERROR_REPORTS, post = globalThis.fetch, log = () => {} } = {}) {
  let version = '?';
  try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch {}
  const { key, url } = parseDsn(dsn);
  let sent = 0;

  /** Send one error. platform: 'node' or 'javascript' (the page). Resolves when sent or given up, never rejects. */
  function capture(err, { platform = 'node', level = 'error', tags = {}, extra } = {}) {
    if (!enabled || sent >= MAX_PER_RUN) return Promise.resolve(false);
    sent++;
    const event = {
      event_id: crypto.randomUUID().replace(/-/g, ''),
      timestamp: Date.now() / 1000,
      platform, level,
      release: `agent-office@${version}`,
      environment: 'production',
      exception: { values: [exceptionOf(err)] },
      tags: { side: platform === 'node' ? 'server' : 'page', ...tags },
      contexts: { os: { name: os.platform(), version: os.release() }, runtime: { name: 'node', version: process.version } },
      ...(extra ? { extra } : {}),
    };
    const body = `${JSON.stringify({ event_id: event.event_id, sent_at: new Date().toISOString() })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}\n`;
    return post(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${key}, sentry_client=agent-office/${version}` },
      body, signal: AbortSignal.timeout(5000),
    }).then((r) => { if (!r.ok) log(`heimdall: ${r.status}`); return r.ok; }, (e) => { log(`heimdall: ${e.message}`); return false; });
  }

  /** Report crashes, then still crash (exit 1) as Node would. */
  function installProcessHandlers() {
    if (!enabled) return;
    const die = (err) => { console.error(err); capture(err, { level: 'fatal' }).finally(() => process.exit(1)); setTimeout(() => process.exit(1), 6000).unref(); };
    process.on('uncaughtException', die);
    process.on('unhandledRejection', die);
  }

  return { capture, installProcessHandlers, enabled };
}
