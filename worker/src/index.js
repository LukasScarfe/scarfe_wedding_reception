/* ══════════════════════════════════════════════════════════════════
   RSVP API — a thin, stateless proxy in front of a private GitHub repo.

   The repo (env.GITHUB_OWNER/GITHUB_REPO) is the entire datastore:
     guests.json          the invite list, entered ahead of time
     rsvps/<id>.json       one file per household: the current reply,
                           plus every earlier version under "history"

   A household having already replied is simply "does rsvps/<id>.json
   exist" — no database, no KV, nothing else to keep in sync. Only this
   worker holds the token that can read or write that repo; the browser
   never sees it and the repo is never fetched client-side.
   ══════════════════════════════════════════════════════════════════ */

const GITHUB_API = 'https://api.github.com';
const MAX_MESSAGE_LEN = 600;
const MAX_DIETARY_LEN = 300;
const MAX_NAME_LEN = 80;

export default {
  async fetch(request, env) {
    const origin = env.ALLOWED_ORIGIN;
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders(origin) });
    }

    try {
      if (request.method === 'POST' && url.pathname === '/lookup') {
        return await handleLookup(request, env, origin);
      }
      if (request.method === 'POST' && url.pathname === '/rsvp') {
        return await handleRsvp(request, env, origin);
      }
    } catch (err) {
      return json({ error: 'Something went wrong. Please try again.' }, 500, origin);
    }

    return json({ error: 'Not found' }, 404, origin);
  },
};

/* ─────────────────────────── /lookup ─────────────────────────── */

async function handleLookup(request, env, origin) {
  const body = await safeJson(request);
  if (!body) return json({ error: 'Invalid request.' }, 400, origin);

  const turnstileError = await checkTurnstile(body.turnstileToken, request, env);
  if (turnstileError) return json({ error: turnstileError }, 400, origin);

  if (!normalize(body.firstName) && !normalize(body.lastName)) {
    return json({ error: 'Enter your first or last name.' }, 400, origin);
  }

  const guests = await readJsonFile(env, 'guests.json');
  if (!guests) {
    return json({ error: 'Guest list is not set up yet.' }, 500, origin);
  }

  const matches = findInvites(guests.data, body.firstName, body.lastName);

  // Ask for more rather than list the other households.
  if (matches.length > 1) {
    return json({
      found: false,
      message: 'More than one invitation fits that name. Enter your full first and last name as they appear on your invitation, or reach out to Lukas or Michelle directly.',
    }, 200, origin);
  }

  const invite = matches[0];
  if (!invite) {
    return json({
      found: false,
      message: "We couldn't find an invitation under that name. Check the spelling, try just your first or last name, or reach out to Lukas or Michelle directly.",
    }, 200, origin);
  }

  const existing = await readJsonFile(env, `rsvps/${invite.id}.json`);

  return json({
    found: true,
    id: invite.id,
    guests: invite.guests,
    plusOnes: invite.guests.map(isPlusOne),
    alreadyResponded: !!existing,
    response: existing ? publicResponse(invite, existing.data) : null,
  }, 200, origin);
}

/* ─────────────────────────── /rsvp ─────────────────────────── */

async function handleRsvp(request, env, origin) {
  const body = await safeJson(request);
  if (!body) return json({ error: 'Invalid request.' }, 400, origin);

  const turnstileError = await checkTurnstile(body.turnstileToken, request, env);
  if (turnstileError) return json({ error: turnstileError }, 400, origin);

  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || !/^[a-z0-9-]+$/.test(id)) {
    return json({ error: 'Invalid invitation reference.' }, 400, origin);
  }

  // Re-validate against the guest list rather than trusting the client.
  // Ids are guessable ("smith-family"), so the name used to look the
  // invite up has to lead to it, and only it, here too.
  const guests = await readJsonFile(env, 'guests.json');
  const matches = guests ? findInvites(guests.data, body.firstName, body.lastName) : [];
  const invite = matches[0];
  if (matches.length !== 1 || invite.id !== id) {
    return json({ error: 'Invitation not found. Please refresh the page and look up your name again.' }, 404, origin);
  }

  const submittedGuests = Array.isArray(body.guests) ? body.guests : [];
  if (submittedGuests.length !== invite.guests.length) {
    return json({ error: 'Response does not match the invitation.' }, 400, origin);
  }

  const cleanGuests = invite.guests.map((name, i) => {
    const g = submittedGuests[i] || {};
    return {
      name,
      ...(isPlusOne(name) && { plusOneName: clampText(g.plusOneName, MAX_NAME_LEN) }),
      attending: g.attending === true,
      dietary: clampText(g.dietary, MAX_DIETARY_LEN),
    };
  });

  const existing = await readJsonFile(env, `rsvps/${id}.json`);
  const { history = [], ...previous } = existing ? existing.data : {};

  const now = new Date().toISOString();
  const record = {
    id,
    respondedAt: existing ? previous.respondedAt : now,
    ...(existing && { updatedAt: now }),
    guests: cleanGuests,
    message: clampText(body.message, MAX_MESSAGE_LEN),
  };

  if (existing) {
    const same = JSON.stringify([record.guests, record.message]) === JSON.stringify([previous.guests, previous.message]);
    if (same) return json({ ok: true, updated: true }, 200, origin);
    record.history = [...history, previous]; // oldest first, never trimmed
  }

  const created = await writeJsonFile(
    env,
    `rsvps/${id}.json`,
    record,
    `RSVP${existing ? ' updated' : ''}: ${invite.guests[0]}${invite.guests.length > 1 ? ' & family' : ''}`,
    existing ? existing.sha : undefined
  );

  if (!created) {
    return json({ error: 'Could not save your RSVP. Please try again in a moment.' }, 502, origin);
  }

  return json({ ok: true, updated: !!existing }, 200, origin);
}

// What a returning household gets back to edit. The history stays
// private. Matched by name, so editing guests.json later is safe.
function publicResponse(invite, record) {
  return {
    message: record.message,
    guests: invite.guests.map((name) => {
      const g = record.guests.find((r) => r.name === name);
      return g ? { attending: g.attending, dietary: g.dietary, plusOneName: g.plusOneName } : null;
    }),
  };
}

/* ─────────────────────────── GitHub helpers ─────────────────────────── */

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'scarfe-rsvp-worker',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

async function readJsonFile(env, path) {
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}?ref=${env.GITHUB_BRANCH}`;
  const res = await fetch(url, { headers: ghHeaders(env) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub read failed: ${res.status}`);

  const body = await res.json();
  const text = b64DecodeUtf8(body.content);
  return { data: JSON.parse(text), sha: body.sha };
}

// Pass the sha of the version being replaced; GitHub refuses the write if
// the file has changed since, so no version is ever silently lost.
async function writeJsonFile(env, path, data, message, sha) {
  const url = `${GITHUB_API}/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      content: b64EncodeUtf8(JSON.stringify(data, null, 2)),
      branch: env.GITHUB_BRANCH,
      sha,
    }),
  });
  return res.ok;
}

/* ─────────────────────────── misc helpers ─────────────────────────── */

async function checkTurnstile(token, request, env) {
  if (!env.TURNSTILE_SECRET) return null; // not configured — skip
  if (!token) return 'Please complete the verification check.';

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: env.TURNSTILE_SECRET,
      response: token,
      remoteip: request.headers.get('CF-Connecting-IP') || undefined,
    }),
  });
  const outcome = await res.json();
  return outcome.success ? null : 'Verification failed. Please try again.';
}

async function safeJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// An unnamed plus-one is listed as "Guest of <name>" in guests.json, and
// the page offers a box for their real name.
function isPlusOne(name) {
  return name.startsWith('Guest of ');
}

// Compare names by their letters and digits alone, so accents, straight
// or curly apostrophes, hyphens, full stops and spacing never matter:
// "O’Brien" = "O'Brien" = "OBrien", "Anne-Marie" = "Anne Marie".
function nameWords(str) {
  return (typeof str === 'string' ? str : '')
    .normalize('NFD') // splits é into e + accent; the accent is then dropped
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function normalize(str) {
  return nameWords(str).join('');
}

// Does what was typed fit this name? Blank fits anything, and the start
// of any word is enough: "Anne" or "Marie" fits "Anne-Marie". A single
// letter has to be the whole name.
function partFits(typed, name) {
  if (!typed || typed === normalize(name)) return true;
  if (typed.length < 2) return false;
  const words = nameWords(name);
  return words.some((_, i) => words.slice(i).join('').startsWith(typed));
}

// Every invite the typed name could mean. A complete first and last name
// wins outright, so "Anne Smith" is not held up by an "Anne-Marie Smith".
function findInvites(guests, firstName, lastName) {
  const first = normalize(firstName);
  const last = normalize(lastName);
  if (!first && !last) return [];

  const exact = !first || !last ? [] : guests.filter((entry) =>
    entry.match.some((m) => normalize(m.first) === first && normalize(m.last) === last)
  );
  if (exact.length) return exact;

  return guests.filter((entry) =>
    entry.match.some((m) => partFits(first, m.first) && partFits(last, m.last))
  );
}

function clampText(str, max) {
  return (typeof str === 'string' ? str : '').trim().slice(0, max);
}

function b64EncodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  bytes.forEach((b) => { binary += String.fromCharCode(b); });
  return btoa(binary);
}

function b64DecodeUtf8(b64) {
  const binary = atob(b64.replace(/\n/g, ''));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  });
}
