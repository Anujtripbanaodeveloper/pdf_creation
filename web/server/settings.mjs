/**
 * The website's company details, typed in Settings and kept in the Blob store. They lie over
 * config/profiles.json: an empty field falls back to the file, so details filled in there reach
 * both the PC window and the website.
 */
import { HISTORY_DAYS, PROFILE_FIELDS, pageStatus } from '../../app/options.mjs';
import { companyStatus, loadProfiles } from '../../render.mjs';
import { HttpError } from './http.mjs';
import { getSettings, saveSettings } from './store.mjs';

/** config/profiles.json with the company details saved on the website laid over it. */
export async function effectiveProfiles() {
  const profiles = loadProfiles();
  const saved = await getSettings('company');
  const { key } = companyStatus(null, profiles);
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
  const { key } = companyStatus(null, profiles);
  if (!saved.name && /\{\{|^\s*$/.test(String(profiles[key].name ?? ''))) throw new HttpError(400, 'The company name cannot be empty.');
  await saveSettings('company', saved);
}

/** What the page needs to know: the company, how long things are kept, and who is signed in (null: nobody). */
export async function status(user = null) {
  return {
    ...pageStatus(await effectiveProfiles()),
    historyDays: HISTORY_DAYS,
    user: user && { username: user.username, name: user.name, role: user.role, mustChange: Boolean(user.mustChange) },
  };
}
