// One layout for every email Praedium sends: black header with the logo,
// a white card on a warm background, left-aligned text, a full-width button
// on phones, and a small footer. Templates describe their content with the
// helpers below; renderEmail() turns it into a complete, mobile-friendly
// HTML document.

const LOGO_URL = 'https://app.praedium.pro/praedium-logo-email-v2.png';
const MARKER = '<!--pd-email-v3-->';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const C = {
  page: '#f4efe4', card: '#ffffff', ink: '#1c1711', text: '#3d352a', muted: '#7a6f5f',
  line: '#ece4d3', soft: '#f8f3e8', gold: '#9c6b1d', btn: '#c79a3d', btnDark: '#8a5f17', btnInk: '#1d1405',
};

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---- Blocks (each returns an HTML row for the card) ----
const row = (inner, pad = '0 0 16px 0') => `<tr><td class="pd-row" style="padding:${pad};">${inner}</td></tr>`;

function p(html) {
  return row(`<p style="margin:0;font-family:${FONT};font-size:16px;line-height:1.6;color:${C.text};">${html}</p>`);
}

function greeting(lang, firstName) {
  const hi = lang === 'fr' ? 'Bonjour' : 'Hi';
  return p(`${hi}${firstName ? ` ${esc(firstName)}` : ''},`);
}

function button(label, url) {
  return row(`<table role="presentation" class="pd-btn" cellpadding="0" cellspacing="0" style="border-collapse:separate;">
<tr><td align="center" bgcolor="${C.btn}" style="border-radius:10px;background-color:${C.btn};background-image:linear-gradient(135deg,#e2b85a 0%,#b5832c 100%);border-bottom:3px solid ${C.btnDark};">
<a href="${esc(url)}" target="_blank" style="display:block;padding:14px 28px;font-family:${FONT};font-size:16px;font-weight:700;line-height:1.3;color:${C.btnInk};text-decoration:none;text-align:center;border-radius:10px;">${esc(label)}</a>
</td></tr></table>`, '8px 0 22px 0');
}

// A small box of label/value pairs (amounts, dates, addresses).
function details(rows) {
  const lines = rows.filter((r) => r && r[1] !== undefined && r[1] !== null && r[1] !== '').map(([k, v], i) => `<tr>
<td style="padding:${i ? '10px' : '0'} 0 0 0;font-family:${FONT};font-size:13px;line-height:1.4;color:${C.muted};">${esc(k)}</td></tr>
<tr><td style="padding:2px 0 0 0;font-family:${FONT};font-size:15px;line-height:1.5;color:${C.ink};font-weight:600;">${v}</td></tr>`).join('');
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${C.soft};border-radius:10px;">
<tr><td style="padding:16px 18px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${lines}</table></td></tr></table>`, '4px 0 20px 0');
}

// A highlighted box for one important sentence.
function callout(html) {
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${C.soft};border-left:3px solid ${C.btn};border-radius:8px;">
<tr><td style="padding:14px 16px;font-family:${FONT};font-size:15px;line-height:1.55;color:${C.text};">${html}</td></tr></table>`, '4px 0 20px 0');
}

function list(items) {
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items.map((it) => `<tr>
<td valign="top" style="width:18px;padding:0 0 8px 0;font-family:${FONT};font-size:16px;line-height:1.55;color:${C.gold};">•</td>
<td style="padding:0 0 8px 0;font-family:${FONT};font-size:16px;line-height:1.55;color:${C.text};">${it}</td></tr>`).join('')}</table>`);
}

// A large figure (an amount, a date) with a small caption under it.
function figure(value, caption) {
  return row(`<p style="margin:0;font-family:${FONT};font-size:32px;line-height:1.2;font-weight:800;color:${C.ink};">${value}</p>${caption ? `<p style="margin:4px 0 0 0;font-family:${FONT};font-size:14px;line-height:1.5;color:${C.muted};">${caption}</p>` : ''}`, '0 0 18px 0');
}

function note(html) {
  return row(`<p style="margin:0;font-family:${FONT};font-size:13px;line-height:1.55;color:${C.muted};">${html}</p>`);
}

function divider() {
  return row(`<div style="height:1px;line-height:1px;font-size:1px;background-color:${C.line};">&nbsp;</div>`, '6px 0 20px 0');
}

// ---- The full document ----
function renderEmail({ lang = 'en', preheader = '', eyebrow = '', title = '', blocks = [], footer = '' } = {}) {
  const fr = lang === 'fr';
  const head = [
    eyebrow ? row(`<p style="margin:0;font-family:${FONT};font-size:12px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:${C.gold};">${esc(eyebrow)}</p>`, '0 0 8px 0') : '',
    title ? row(`<h1 style="margin:0;font-family:${FONT};font-size:24px;line-height:1.3;font-weight:800;color:${C.ink};">${esc(title)}</h1>`, '0 0 18px 0') : '',
  ].join('');
  const foot = footer || (fr
    ? 'Des questions? Écrivez-nous à <a href="mailto:support@praedium.pro" style="color:#8a795c;">support@praedium.pro</a>'
    : 'Questions? Write to <a href="mailto:support@praedium.pro" style="color:#8a795c;">support@praedium.pro</a>');
  return `<!DOCTYPE html>${MARKER}
<html lang="${fr ? 'fr' : 'en'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<title>${esc(title || 'Praedium')}</title>
<style>
  body{margin:0;padding:0;background-color:${C.page};}
  a{color:${C.gold};}
  @media only screen and (max-width:600px){
    .pd-outer{padding:0 !important;}
    .pd-card{border-radius:0 !important;}
    .pd-inner{padding:26px 20px 8px 20px !important;}
    .pd-btn{width:100% !important;}
    h1{font-size:22px !important;}
  }
</style></head>
<body style="margin:0;padding:0;background-color:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:${C.page};">
<tr><td align="center" class="pd-outer" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="pd-card" style="max-width:560px;background-color:${C.card};border-radius:14px;overflow:hidden;">
<tr><td align="center" style="background-color:#070707;padding:18px 16px;">
<img src="${LOGO_URL}" width="84" height="84" alt="Praedium" style="display:block;border:0;outline:none;text-decoration:none;width:84px;height:84px;">
</td></tr>
<tr><td class="pd-inner" style="padding:34px 36px 12px 36px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${head}${blocks.join('')}</table>
</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td style="padding:18px 20px 8px 20px;font-family:${FONT};font-size:12px;line-height:1.6;color:#8a795c;text-align:center;">${foot}</td></tr>
<tr><td style="padding:0 20px 24px 20px;font-family:${FONT};font-size:11.5px;line-height:1.6;color:#a3967f;text-align:center;">Praedium · ${fr ? 'Saint-Constant (Québec)' : 'Saint-Constant, Quebec'} · <a href="https://praedium.pro" style="color:#a3967f;">praedium.pro</a></td></tr>
</table>
</td></tr></table>
</body></html>`;
}

// Older templates that send a plain HTML fragment still get the same shell.
function wrapLegacy(html, lang) {
  const body = String(html || '');
  if (body.includes(MARKER)) return body;
  return renderEmail({ lang, blocks: [row(`<div style="font-family:${FONT};font-size:16px;line-height:1.6;color:${C.text};">${body}</div>`)] });
}

module.exports = { renderEmail, wrapLegacy, p, greeting, button, details, callout, list, figure, note, divider, esc, MARKER, LOGO_URL };
