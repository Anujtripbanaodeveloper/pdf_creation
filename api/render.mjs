/**
 * Makes a customer copy on the web: the same renderJob as the command line and the PC window,
 * printed with @sparticuz/chromium, checked with web/server/verify.mjs, and kept in the history
 * (one blob per copy: the PDF, its booking data, the options, the REPORT and who made it).
 *
 * No sign-in is needed. The person types their name ("Made by"): it is kept with the copy for the
 * History and never reaches the PDF (buildRequest takes only the print options). The answer
 * carries a token for this copy (web/server/auth.mjs) so the same browser can show it, replace it
 * or delete it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderJob, companyStatus, warmBrowser } from '../render.mjs';
import { buildRequest } from '../app/options.mjs';
import { problemsIn } from '../app/ui/check.js';
import { HttpError, json, sameSite, readJson, guarded } from '../web/server/http.mjs';
import { optionalUser, copyToken, copyTokenOk } from '../web/server/auth.mjs';
import { saveCopy, deleteCopy, parseCopyKey, nameSlug } from '../web/server/store.mjs';
import { limit } from '../web/server/limit.mjs';
import { effectiveProfiles } from '../web/server/settings.mjs';
import { verifyPdfJs } from '../web/server/verify.mjs';

/** The name typed under "Made by": one line, 2–60 characters. */
function madeByName(value) {
  const name = String(value ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return name.length >= 2 ? name : null;
}

async function makeCopy(request) {
  sameSite(request);
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST.');
  await limit(request, 'render');
  const { user, renew } = await optionalUser(request);
  const body = await readJson(request, 2 * 1024 * 1024);
  const madeBy = madeByName(body.madeBy) ?? madeByName(user?.name);
  if (!madeBy) throw new HttpError(400, 'Type your name under “Made by” first. It is kept in the History and not printed on the copy.');
  const job = structuredClone(body.job ?? null);
  const problems = problemsIn(job);
  if (problems.length) throw new HttpError(400, problems.map((p) => p.text).join(' '));
  const profiles = await effectiveProfiles();
  const company = companyStatus(null, profiles);
  job.request = buildRequest(body.request, company, job);

  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'copy-'));
  try {
    const result = await renderJob(job, { out, sample: company.gaps.length > 0, profiles, verifier: verifyPdfJs });
    const pdf = fs.readFileSync(result.file);
    const fileName = path.basename(result.file);
    const by = nameSlug(madeBy);
    const record = {
      v: 1,
      made: new Date().toISOString(),
      by,
      byName: madeBy,
      account: user?.username ?? null,
      source: { file: String(body.file ?? '').slice(0, 200) || null, reader: String(body.reader ?? '').slice(0, 20) || null },
      ok: result.ok,
      sample: result.sample,
      request: job.request,
      job,
      report: result.report,
    };
    const saved = await saveCopy({ by, fileName, record, pdf });
    // "Update the copy": the copy this browser made a moment ago gives way to the new one.
    let replaced = false;
    const before = parseCopyKey(body.replace?.key);
    if (before && before.key !== saved.key && copyTokenOk(before.key, body.replace?.t)) {
      await deleteCopy(before.key);
      replaced = true;
    }
    console.log('[render]', JSON.stringify({ pages: result.report.pages, ok: result.ok, sample: result.sample, kb: Math.round(pdf.length / 1024), replaced }));
    const response = json({ key: saved.key, t: copyToken(saved.key), at: saved.at, by, byName: madeBy, name: fileName, report: result.report, ok: result.ok, sample: result.sample, canDelete: true, replaced });
    if (renew) response.headers.append('Set-Cookie', renew);
    return response;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/** GET /api/render?warm, asked for by the page as it opens: the first copy then skips unpacking Chromium. */
async function warm(request) {
  sameSite(request);
  await limit(request, 'warm');
  await warmBrowser();
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

export default {
  fetch(request) {
    if (request.method === 'GET' && new URL(request.url).searchParams.has('warm')) return guarded('render', () => warm(request));
    return guarded('render', () => makeCopy(request));
  },
};
