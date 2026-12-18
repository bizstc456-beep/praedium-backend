// Every email Praedium sends uses the shared layout in lib/emailLayout.js.
// Templates built with renderEmail() pass through untouched; anything still
// sending a plain HTML fragment is wrapped in the same layout, so no email
// goes out unbranded.
const { wrapLegacy, LOGO_URL } = require('./emailLayout');

const EMAIL_LOGO_URL = LOGO_URL;

function brandEmailHtml(html, lang) {
  const body = String(html || '');
  const fr = lang ? lang === 'fr' : /\b(Bonjour|Votre|vous)\b/.test(body);
  return wrapLegacy(body, fr ? 'fr' : 'en');
}

module.exports = { EMAIL_LOGO_URL, brandEmailHtml };
