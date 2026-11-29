// ═══════════════════════════════════════════════════════════════
//  achievements.js – Erfolge-Tracking API (Cloudflare Worker → Supabase)
//
//  ✅ HIER ÄNDERN: MENU_HANDLERS (neue Menüs andocken), Limits unten
//  ❌ NICHT ÄNDERN: slug() / ID-Format "<menu>:<kategorie>:<name>" –
//                   achievements_master.id hängt daran (siehe
//                   supabase/0001_erfolge.sql)
//
//  EINSTIEG: handleApiRequest() wird von worker.js für ALLE Pfade
//  unter /api/ aufgerufen. Alles andere (D1, Cron, Health) bleibt
//  unverändert in worker.js.
//
//  SPEICHER: Supabase (PostgreSQL) per REST (PostgREST) mit dem
//  Secret-Key – NICHT D1. Dadurch belasten Erfolge das D1-Free-Tier-
//  Limit (rows_read) nicht.
//
//  BENÖTIGTE UMGEBUNGSVARIABLEN:
//    SUPABASE_URL          (wrangler.toml → [vars], ist öffentlich)
//    SUPABASE_SERVICE_KEY  (Secret! npx wrangler secret put ...)
//
//  ENDPUNKTE:
//    ── Für die Mod (Token im Header "Authorization: Bearer <token>") ──
//    POST /api/link            { code, mc_uuid?, mc_name? } → { token }
//    POST /api/sync            { menu, entries[], mc_name? } → { accepted, rejected }
//    ── Für die App (Geräte-ID im Header "X-Device-Id") ──
//    POST /api/link/create     { device_id } → { code, expires_at }
//    GET  /api/link/status     → { linked, mc_name, linked_at, last_sync_at }
//    POST /api/link/unlink     → { ok }
//    GET  /api/achievements?menu=erfolge → Katalog + eigener Fortschritt
//    POST /api/achievements/manual { id, done } → { ok }
//
//  NEUES MENÜ ANDOCKEN (z.B. /jobs):
//    1. Handler-Funktion schreiben (Signatur wie syncTaskEntries)
//    2. In MENU_HANDLERS eintragen: jobs: syncJobEntries
//    3. In der Mod einen weiteren MenuScanner registrieren – der
//       Endpunkt /api/sync bleibt derselbe, nur "menu" ändert sich.
//
//  ÄNDERUNGEN (Erfolge-Update):
//    - NEU: Datei.
// ═══════════════════════════════════════════════════════════════

// ── Limits ───────────────────────────────────────────────────
const CODE_TTL_MS = 10 * 60 * 1000;      // Verknüpfungscode: 10 Minuten gültig
const MAX_BODY_CHARS = 64 * 1024;        // maximale Request-Größe
const MAX_ENTRIES_PER_SYNC = 300;        // Aufgaben pro /api/sync
const MAX_LINK_FAILURES = 10;            // Fehlversuche pro IP …
const LINK_FAIL_TTL_S = 600;             // … innerhalb von 10 Minuten
const PAGE_SIZE = 1000;                  // Supabase-Standardlimit pro Antwort
const MAX_PAGES = 20;                    // Sicherheitsgrenze beim Paging
const SUPABASE_TIMEOUT_MS = 8000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACH_ID_RE = /^[a-z0-9]{2,20}:[a-z0-9-]{1,60}:[a-z0-9-]{1,60}$/;
const MENU_RE = /^[a-z]{2,20}$/;

// ✅ HIER ÄNDERN: Menüs, die /api/sync verarbeiten kann.
// Schlüssel = Wert von "menu" im Request. Jeder Handler bekommt
// (env, deviceId, menu, body) und gibt ein Objekt für die Antwort zurück.
const MENU_HANDLERS = {
  erfolge: syncTaskEntries,
  // ← Weitere Menüs hier ergänzen, z.B.:
  // jobs: syncJobEntries,
};

// ── Routen ───────────────────────────────────────────────────
const ROUTES = {
  'POST /api/link/create': createLinkCode,
  'POST /api/link': redeemLink,
  'GET /api/link/status': linkStatus,
  'POST /api/link/unlink': unlinkDevice,
  'POST /api/sync': handleSync,
  'GET /api/achievements': getAchievements,
  'POST /api/achievements/manual': setManual,
};

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/**
 * Einstieg aus worker.js. Gibt für /api/-Pfade IMMER eine Response
 * zurück (auch 404/405), für alle anderen Pfade null.
 */
export async function handleApiRequest(request, env, url, cors) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (!path.startsWith('/api/')) return null;

  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    console.error('SUPABASE_URL oder SUPABASE_SERVICE_KEY fehlt.');
    return json({ error: 'backend_not_configured' }, 503, cors);
  }

  const route = ROUTES[`${request.method} ${path}`];
  if (!route) {
    const knownPath = Object.keys(ROUTES).some((r) => r.endsWith(` ${path}`));
    return json({ error: knownPath ? 'method_not_allowed' : 'not_found' }, knownPath ? 405 : 404, cors);
  }

  try {
    const result = await route(request, env, url);
    return json(result, 200, cors);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.code }, err.status, cors);
    console.error('Fehler in /api:', err);
    return json({ error: 'internal_error' }, 500, cors);
  }
}

// ═══════════════════════════════════════════════════════════════
//  Verknüpfung (Link-Code ↔ Token)
// ═══════════════════════════════════════════════════════════════

/** App: erzeugt einen 6-stelligen Code für die aktuelle Geräte-ID. */
async function createLinkCode(request, env) {
  const body = await readJson(request);
  const deviceId = requireDeviceId(body.device_id);
  const now = Date.now();
  const expiresAt = now + CODE_TTL_MS;

  // Abgelaufene Codes + alle älteren Codes dieses Geräts entfernen.
  await sb(env, `link_codes?or=(expires_at.lt.${now},device_id.eq.${deviceId})`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' },
  });

  // Kollisionen (Code schon vergeben) sind bei 1 Mio. Codes selten – bis
  // zu 5 Versuche reichen.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    const res = await sbRaw(env, 'link_codes', {
      method: 'POST',
      body: { code, device_id: deviceId, created_at: now, expires_at: expiresAt },
      headers: { Prefer: 'return=minimal' },
    });
    if (res.ok) return { code, expires_at: expiresAt };
    if (res.status !== 409) {
      console.error('link_codes Insert fehlgeschlagen:', res.status, res.data);
      throw new HttpError(502, 'db_error');
    }
  }
  throw new HttpError(503, 'code_generation_failed');
}

/** Mod: löst den Code gegen einen API-Token ein. */
async function redeemLink(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  await assertLinkNotThrottled(env, ip);

  const body = await readJson(request);
  const code = String(body.code ?? '').trim();
  if (!/^\d{6}$/.test(code)) {
    await registerLinkFailure(env, ip);
    throw new HttpError(400, 'invalid_code');
  }

  const rows = await sb(env, `link_codes?code=eq.${code}&select=code,device_id,expires_at&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || row.expires_at < Date.now()) {
    await registerLinkFailure(env, ip);
    throw new HttpError(404, 'code_unknown_or_expired');
  }

  // Code atomar einlösen: nur wer die Zeile tatsächlich löscht, bekommt
  // den Token (verhindert doppeltes Einlösen bei parallelen Requests).
  const deleted = await sb(env, `link_codes?code=eq.${code}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' },
  });
  if (!Array.isArray(deleted) || deleted.length === 0) {
    throw new HttpError(409, 'code_already_used');
  }

  const token = randomHex(32); // 64 Hex-Zeichen = 256 Bit
  const tokenHash = await sha256Hex(token);
  const mcName = cleanMcName(body.mc_name);

  await sb(env, 'device_links?on_conflict=device_id', {
    method: 'POST',
    body: {
      device_id: row.device_id,
      token_hash: tokenHash,
      mc_uuid: cleanMcUuid(body.mc_uuid),
      mc_name: mcName,
      linked_at: Date.now(),
      last_sync_at: null,
    },
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
  });

  return { ok: true, token, mc_name: mcName };
}

/** App: Verbindungsstatus. */
async function linkStatus(request, env) {
  const deviceId = requireDeviceId(request.headers.get('X-Device-Id'));
  const rows = await sb(
    env,
    `device_links?device_id=eq.${deviceId}&select=mc_name,linked_at,last_sync_at&limit=1`,
  );
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { linked: false, mc_name: null, linked_at: null, last_sync_at: null };
  return {
    linked: true,
    mc_name: row.mc_name ?? null,
    linked_at: row.linked_at ?? null,
    last_sync_at: row.last_sync_at ?? null,
  };
}

/** App: Verbindung trennen (Token wird sofort ungültig, Fortschritt bleibt). */
async function unlinkDevice(request, env) {
  const deviceId = requireDeviceId(request.headers.get('X-Device-Id'));
  await Promise.all([
    sb(env, `device_links?device_id=eq.${deviceId}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    }),
    sb(env, `link_codes?device_id=eq.${deviceId}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=minimal' },
    }),
  ]);
  return { ok: true };
}

// ── Brute-Force-Bremse für /api/link (pro IP, über KV) ───────
// Nur FEHLVERSUCHE schreiben in KV (Free-Tier: ~1.000 Writes/Tag,
// siehe MONITORING.md) – im Normalbetrieb praktisch nie. Fällt KV
// aus, wird NICHT gesperrt (fail-open), damit die Verknüpfung weiter
// funktioniert.

async function assertLinkNotThrottled(env, ip) {
  try {
    const count = Number(await env.HEALTH_KV.get(`rl:link:${ip}`)) || 0;
    if (count >= MAX_LINK_FAILURES) throw new HttpError(429, 'too_many_attempts');
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
}

async function registerLinkFailure(env, ip) {
  try {
    const key = `rl:link:${ip}`;
    const count = (Number(await env.HEALTH_KV.get(key)) || 0) + 1;
    await env.HEALTH_KV.put(key, String(count), { expirationTtl: LINK_FAIL_TTL_S });
  } catch (err) {
    console.error('Link-Fehlversuch konnte nicht gezählt werden:', err);
  }
}

// ═══════════════════════════════════════════════════════════════
//  Sync (Mod → Worker → Supabase)
// ═══════════════════════════════════════════════════════════════

async function handleSync(request, env) {
  const link = await authenticate(request, env);
  const body = await readJson(request);

  const menu = String(body.menu ?? '');
  const handler = MENU_HANDLERS[menu];
  if (!handler) throw new HttpError(400, 'unknown_menu');

  const result = await handler(env, link.device_id, menu, body);

  // Letzten Sync (und ggf. aktualisierten Spielernamen) vermerken.
  const patch = { last_sync_at: Date.now() };
  const mcName = cleanMcName(body.mc_name);
  if (mcName) patch.mc_name = mcName;
  await sb(env, `device_links?device_id=eq.${link.device_id}`, {
    method: 'PATCH',
    body: patch,
    headers: { Prefer: 'return=minimal' },
  });

  return { ok: true, menu, ...result };
}

/** Prüft den Bearer-Token und liefert die zugehörige device_links-Zeile. */
async function authenticate(request, env) {
  const match = (request.headers.get('Authorization') ?? '').match(/^Bearer ([0-9a-f]{64})$/);
  if (!match) throw new HttpError(401, 'invalid_token');

  const hash = await sha256Hex(match[1]);
  const rows = await sb(env, `device_links?token_hash=eq.${hash}&select=device_id&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) throw new HttpError(401, 'invalid_token');
  return row;
}

/**
 * Handler für Menüs mit "Aufgabe mit Zielwert und Fortschritt"
 * (aktuell: erfolge). Erwartet body.entries:
 *   [{ category, name, goal, progress, done, icon?, slot? }, …]
 *
 * 1. Katalog: unbekannte Aufgaben werden angelegt, bekannte aktualisiert
 *    (Auto-Discovery per UPSERT).
 * 2. Fortschritt: überschreibt den Stand des Geräts ("Server-Wahrheit").
 *    Reihenfolge ist wichtig – user_achievements hat einen Fremdschlüssel
 *    auf achievements_master.
 */
async function syncTaskEntries(env, deviceId, menu, body) {
  if (!Array.isArray(body.entries)) throw new HttpError(400, 'entries_missing');
  if (body.entries.length > MAX_ENTRIES_PER_SYNC) throw new HttpError(413, 'too_many_entries');

  const now = Date.now();
  const masterById = new Map(); // Duplikate im selben Request zusammenfassen
  const userById = new Map();
  let rejected = 0;

  for (const raw of body.entries) {
    const entry = normalizeTaskEntry(raw);
    if (!entry) {
      rejected++;
      continue;
    }

    const id = `${menu}:${entry.categorySlug}:${entry.nameSlug}`;
    masterById.set(id, {
      id,
      menu,
      category: entry.category,
      name: entry.name,
      goal: entry.goal,
      icon: entry.icon,
      sort_order: entry.slot,
      last_seen_at: now,
    });
    userById.set(id, {
      device_id: deviceId,
      achievement_id: id,
      progress: entry.progress,
      done: entry.done ? 1 : 0,
      source: 'mod',
      updated_at: now,
    });
  }

  if (masterById.size > 0) {
    await sb(env, 'achievements_master?on_conflict=id', {
      method: 'POST',
      body: [...masterById.values()],
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });
    await sb(env, 'user_achievements?on_conflict=device_id,achievement_id', {
      method: 'POST',
      body: [...userById.values()],
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });
  }

  return { accepted: masterById.size, rejected };
}

/**
 * Prüft/bereinigt eine Aufgabe aus dem Request. Gibt null zurück, wenn
 * sie unbrauchbar ist (wird dann als "rejected" gezählt).
 */
function normalizeTaskEntry(raw) {
  if (raw === null || typeof raw !== 'object') return null;

  const category = cleanText(raw.category, 40);
  const name = cleanText(raw.name, 60);
  const goal = cleanInt(raw.goal, 1, 1e12);
  if (!category || !name || goal === null) return null;

  const categorySlug = slug(category);
  const nameSlug = slug(name);
  if (!categorySlug || !nameSlug) return null;

  let progress = raw.progress === undefined ? 0 : cleanInt(raw.progress, 0, 1e12);
  if (progress === null) return null;

  // "done" ist erledigt, wenn gemeldet ODER Zielwert erreicht.
  const done = raw.done === true || progress >= goal;
  progress = done ? goal : progress;

  const icon =
    typeof raw.icon === 'string'
      ? raw.icon.toLowerCase().replace(/^minecraft:/, '')
      : null;
  const slot = raw.slot === undefined || raw.slot === null ? null : cleanInt(raw.slot, 0, 255);

  return {
    category,
    name,
    categorySlug,
    nameSlug,
    goal,
    progress,
    done,
    icon: icon && /^[a-z0-9_]{1,64}$/.test(icon) ? icon : null,
    slot,
  };
}

// ═══════════════════════════════════════════════════════════════
//  App-Endpunkte: Katalog + Fortschritt lesen, manuell abhaken
// ═══════════════════════════════════════════════════════════════

/** Katalog des Menüs + Fortschritt des Geräts, zu EINER Liste verschmolzen. */
async function getAchievements(request, env, url) {
  const deviceId = requireDeviceId(request.headers.get('X-Device-Id'));
  const menu = url.searchParams.get('menu') ?? 'erfolge';
  if (!MENU_RE.test(menu)) throw new HttpError(400, 'invalid_menu');

  const [master, user] = await Promise.all([
    fetchAll(
      env,
      `achievements_master?menu=eq.${menu}` +
        `&select=id,category,name,goal,icon,sort_order` +
        `&order=category.asc,sort_order.asc.nullslast,name.asc,id.asc`,
    ),
    fetchAll(
      env,
      `user_achievements?device_id=eq.${deviceId}&achievement_id=like.${menu}:*` +
        `&select=achievement_id,progress,done,done_at,source&order=achievement_id.asc`,
    ),
  ]);

  const progressById = new Map(user.map((u) => [u.achievement_id, u]));
  const achievements = master.map((m) => {
    const p = progressById.get(m.id);
    return {
      id: m.id,
      category: m.category,
      name: m.name,
      goal: m.goal,
      icon: m.icon ?? null,
      sort: m.sort_order ?? null,
      progress: p?.progress ?? 0,
      done: p?.done === 1,
      done_at: p?.done_at ?? null,
      source: p?.source ?? null,
    };
  });

  return { menu, achievements };
}

/**
 * Manuelles Abhaken in der App (für Nutzer ohne Mod). Berührt nur
 * done/source/updated_at – ein vorhandener Fortschritt bleibt erhalten.
 * Die Mod überschreibt den Stand beim nächsten Sync wieder.
 */
async function setManual(request, env) {
  const deviceId = requireDeviceId(request.headers.get('X-Device-Id'));
  const body = await readJson(request);
  const id = String(body.id ?? '');
  if (!ACH_ID_RE.test(id) || typeof body.done !== 'boolean') {
    throw new HttpError(400, 'invalid_input');
  }

  const res = await sbRaw(env, 'user_achievements?on_conflict=device_id,achievement_id', {
    method: 'POST',
    body: {
      device_id: deviceId,
      achievement_id: id,
      done: body.done ? 1 : 0,
      source: 'manual',
      updated_at: Date.now(),
    },
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
  });

  // 409 = Fremdschlüssel verletzt → Aufgabe existiert nicht im Katalog.
  if (res.status === 409) throw new HttpError(404, 'unknown_achievement');
  if (!res.ok) {
    console.error('Manuelles Abhaken fehlgeschlagen:', res.status, res.data);
    throw new HttpError(502, 'db_error');
  }
  return { ok: true };
}

// ═══════════════════════════════════════════════════════════════
//  Supabase-REST-Helfer
// ═══════════════════════════════════════════════════════════════

/** Roher Aufruf: wirft NICHT bei HTTP-Fehlern, gibt { ok, status, data } zurück. */
async function sbRaw(env, path, { method = 'GET', body, headers = {} } = {}) {
  const key = env.SUPABASE_SERVICE_KEY;
  const reqHeaders = { apikey: key, Accept: 'application/json', ...headers };
  // Neue "sb_secret_…"-Keys sind KEIN JWT und gehören nur in "apikey".
  // Alte service_role-Keys (JWT, beginnen mit "eyJ") brauchen zusätzlich
  // den Authorization-Header.
  if (key.startsWith('eyJ')) reqHeaders.Authorization = `Bearer ${key}`;
  if (body !== undefined) reqHeaders['Content-Type'] = 'application/json';

  const base = env.SUPABASE_URL.replace(/\/+$/, '');
  const res = await fetch(`${base}/rest/v1/${path}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { ok: res.ok, status: res.status, data };
}

/** Wie sbRaw, wirft aber bei jedem HTTP-Fehler einen 502. */
async function sb(env, path, options) {
  const res = await sbRaw(env, path, options);
  if (!res.ok) {
    console.error(`Supabase ${options?.method ?? 'GET'} ${path.split('?')[0]} → ${res.status}`, res.data);
    throw new HttpError(502, 'db_error');
  }
  return res.data;
}

/**
 * Lädt alle Zeilen einer Abfrage seitenweise. Der Offset wächst um die
 * TATSÄCHLICH erhaltene Zeilenzahl, abgebrochen wird erst bei einer
 * leeren Seite – funktioniert damit auch bei einem niedrigeren
 * Server-Limit (gleiches Prinzip wie catalog_repository.dart in der App).
 */
async function fetchAll(env, path) {
  const rows = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const chunk = await sb(env, `${path}&limit=${PAGE_SIZE}&offset=${rows.length}`);
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    rows.push(...chunk);
  }
  return rows;
}

// ═══════════════════════════════════════════════════════════════
//  Eingabe-Prüfung & Hilfsfunktionen
// ═══════════════════════════════════════════════════════════════

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_CHARS) throw new HttpError(413, 'body_too_large');
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'invalid_json');
  }
  return data;
}

function requireDeviceId(value) {
  const id = String(value ?? '').trim().toLowerCase();
  if (!UUID_RE.test(id)) throw new HttpError(400, 'invalid_device_id');
  return id;
}

/** Entfernt Minecraft-Farbcodes (§x) + doppelte Leerzeichen; null bei leer/zu lang. */
function cleanText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/§./g, '').replace(/\s+/g, ' ').trim();
  if (!text || [...text].length > maxLen) return null;
  return text;
}

/** Ganzzahl im Bereich [min, max] oder null. */
function cleanInt(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const int = Math.trunc(value);
  return int >= min && int <= max ? int : null;
}

function cleanMcName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_. -]{1,32}$/.test(value.trim())
    ? value.trim()
    : null;
}

function cleanMcUuid(value) {
  return typeof value === 'string' && /^[0-9a-fA-F-]{32,36}$/.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

/**
 * Stabiler Schlüssel-Teil aus einem Anzeigenamen:
 * "Kohle Klopper" → "kohle-klopper", "Äxte & Co." → "aexte-co".
 */
function slug(text) {
  return text
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

/** 6-stelliger Code, gleichverteilt (ohne Modulo-Verzerrung). */
function randomCode() {
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    // 4.294.000.000 = 4294 × 1.000.000 → jede Ziffernfolge gleich wahrscheinlich
    if (buf[0] < 4294000000) return String(buf[0] % 1000000).padStart(6, '0');
  }
}

function randomHex(byteCount) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteCount));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
