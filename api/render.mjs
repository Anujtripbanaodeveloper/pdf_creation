/**
 * Makes a customer copy on the web: the same renderJob as the command line and the PC window,
 * printed with @sparticuz/chromium, checked with web/server/verify.mjs, and kept in the history
 * (one blob per copy: the PDF, its booking data, the options and the REPORT).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderJob, companyStatus } from '../render.mjs';
import { validateJob } from '../app/readers/check.mjs';
import { buildRequest } from '../app/options.mjs';
import { HttpError, json, sameSite, readJson, guarded } from '../web/server/http.mjs';
import { requireUser } from '../web/server/auth.mjs';
import { saveCopy } from '../web/server/store.mjs';
import { effectiveProfiles } from '../web/server/settings.mjs';
import { verifyPdfJs } from '../web/server/verify.mjs';

async function makeCopy(request) {
  sameSite(request);
  if (request.method !== 'POST') throw new HttpError(405, 'Use POST.');
  const { user, renew } = await requireUser(request);
  const body = await readJson(request, 4 * 1024 * 1024);
  const job = structuredClone(body.job ?? null);
  const problems = validateJob(job);
  if (problems.length) throw new HttpError(400, `The booking data has problems: ${problems.join(' ')}`);
  const profiles = await effectiveProfiles();
  const company = companyStatus(null, profiles);
  job.request = buildRequest(body.request, company, job);

  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'copy-'));
  try {
    const result = await renderJob(job, { out, sample: company.gaps.length > 0, profiles, verifier: verifyPdfJs });
    const pdf = fs.readFileSync(result.file);
    const fileName = path.basename(result.file);
    const record = {
      v: 1,
      made: new Date().toISOString(),
      by: user.username,
      byName: user.name,
      source: { file: String(body.file ?? '').slice(0, 200) || null, reader: String(body.reader ?? '').slice(0, 20) || null },
      ok: result.ok,
      sample: result.sample,
      request: job.request,
      job,
      report: result.report,
    };
    const saved = await saveCopy({ by: user.username, fileName, record, pdf });
    console.log('[render]', JSON.stringify({ pages: result.report.pages, ok: result.ok, sample: result.sample, kb: Math.round(pdf.length / 1024) }));
    const response = json({ key: saved.key, at: saved.at, by: user.username, name: fileName, report: result.report, ok: result.ok, sample: result.sample, canDelete: true });
    if (renew) response.headers.append('Set-Cookie', renew);
    return response;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

export default {
  fetch(request) {
    return guarded('render', () => makeCopy(request));
  },
};
