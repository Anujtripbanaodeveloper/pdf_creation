/**
 * Settings of the web version, kept in the Blob store:
 * - company details typed in Settings, laid over config/profiles.json (an empty field falls back
 *   to the file, so details filled in there reach both the PC window and the web);
 * - the Claude API key, encrypted (AES-256-GCM) with a key derived from SESSION_SECRET. An
 *   ANTHROPIC_API_KEY environment variable on Vercel works too.
 */
import crypto from 'node:crypto';
import { companyStatus, loadProfiles, PROFILE_TEXT } from '../../render.mjs';
import { MODEL } from '../../app/readers/claude.mjs';
import { derivedKey } from './auth.mjs';
import { HttpError } from './http.mjs';
import { getSettings, saveSettings } from './store.mjs';
import { dbOn, KEEP_PDF_HOURS } from './db.mjs';

export const PROFILE_FIELDS = Object.keys(PROFILE_TEXT);

/** config/profiles.json with the company details saved on the web laid over it. */
export async function effectiveProfiles() {
  const profiles = loadProfiles();
  const saved = await getSettings('company');
  const key = companyStatus(null, profiles).key;
  for (const f of PROFILE_FIELDS) {
    const v = saved[f];
    if (typeof v === 'string' && v.trim()) profiles[key][f] = v.trim();
  }
  return profiles;
}

export async function saveCompany(body) {
  const saved = { ...(await getSettings('company', { maxAgeMs: 0 })) };
  for (const f of PROFILE_FIELDS) {
    if (!(f in body)) continue;
    const v = String(body[f] ?? '').trim().slice(0, 300);
    if (v) saved[f] = v;
    else delete saved[f];
  }
  const profiles = loadProfiles();
  const key = companyStatus(null, profiles).key;
  if (!saved.name && /\{\{|^\s*$/.test(String(profiles[key].name ?? ''))) throw new HttpError(400, 'The company name cannot be empty.');
  await saveSettings('company', saved);
}

// ---------------------------------------------------------------- the Claude key

function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', derivedKey('bnt-claude-key'), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function open(box) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', derivedKey('bnt-claude-key'), Buffer.from(box.iv, 'base64'));
    d.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null; // SESSION_SECRET changed since it was saved: the key must be entered again
  }
}

/** The saved key, or null. */
export async function claudeKey() {
  const s = await getSettings('claude');
  return s.box ? open(s.box) : null;
}

export async function saveClaudeKey(key) {
  await saveSettings('claude', key ? { box: seal(key), saved: new Date().toISOString() } : {});
}

export async function claudeState() {
  const key = await claudeKey();
  const source = key ? 'key' : process.env.ANTHROPIC_API_KEY ? 'environment' : null;
  return { connected: Boolean(source), source, model: MODEL };
}

/** What the page needs to know: the company (with what is still missing), Claude, and who is signed in (user null: nobody). */
export async function status(user = null) {
  const profiles = await effectiveProfiles();
  const company = companyStatus(null, profiles);
  const p = profiles[company.key];
  const details = Object.fromEntries(PROFILE_FIELDS.map((f) => [f, typeof p[f] === 'string' && !p[f].includes('{{') ? p[f] : '']));
  return {
    mode: 'web',
    user: user ? { username: user.username, name: user.name, role: user.role, mustChange: Boolean(user.mustChange) } : null,
    company: { ...company, details, logos: company.logos.map((l) => ({ key: l.key, label: l.label, url: `/logos/${encodeURIComponent(String(l.file).split('/').pop())}` })) },
    sample: company.gaps.length > 0,
    claude: await claudeState(),
    keepHours: KEEP_PDF_HOURS, // a copy's PDF is deleted after this long
    records: dbOn(), // booking records in the database: the History searches all of them
  };
}
