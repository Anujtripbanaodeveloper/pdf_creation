/**
 * The choices made on the "Check & choose" screen (logo, price, Prepared for, notes) turned into
 * the job's `request`. The window on the PC (app/server.mjs) and the web version (api/render.mjs)
 * both use it, so a copy comes out the same from either.
 */
export class OptionsError extends Error {}

/** options: what the page sent; company: companyStatus() of render.mjs. */
export function buildRequest(options, company, job) {
  const r = options ?? {};
  const price = String(r.price ?? 'HIDE').toUpperCase();
  if (!['HIDE', 'SOURCE', 'CUSTOM'].includes(price)) throw new OptionsError('Choose how to show the price.');
  const logo = company.logos.some((l) => l.key === r.logo) ? r.logo : company.defaultLogo;
  const notes = String(r.notes ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 20).map((x) => x.slice(0, 500));
  const request = { company: company.key, logo, price, customer: String(r.customer ?? '').trim().slice(0, 200) || null, notes };
  if (price === 'CUSTOM') {
    const amount = Number(String(r.amount ?? '').replace(/[,\s₹]/g, ''));
    if (!(amount > 0) || amount > 1e9) throw new OptionsError('Enter the price the customer paid.');
    const gstText = String(r.gst ?? '').replace(/[,\s₹]/g, '');
    const gst = gstText === '' ? null : Number(gstText);
    if (gst !== null && !(gst >= 0 && gst <= 1e9)) throw new OptionsError('GST must be an amount, or left empty.');
    request.custom = { amount, gst, gst_mode: r.gstMode === 'extra' ? 'extra' : 'included' };
  }
  if (price === 'SOURCE' && !job?.source_price) throw new OptionsError('This ticket shows no fare to copy. Choose another price option.');
  return request;
}
