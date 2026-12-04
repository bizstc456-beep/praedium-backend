// Every email Praedium sends opens with the same branded header: the gold
// Praedium logo on a black band. sendEmail() adds it automatically, so each
// email template only has to write its own content.
const EMAIL_LOGO_URL = 'https://app.praedium.pro/praedium-logo-email-v2.png';

const EMAIL_HEADER = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#070707;">
  <tr>
    <td align="center" style="background-color:#070707;padding:26px 16px;">
      <img src="${EMAIL_LOGO_URL}" width="96" height="96" alt="Praedium" style="display:block;border:0;outline:none;text-decoration:none;">
    </td>
  </tr>
</table>
<div style="height:24px;line-height:24px;font-size:1px;">&nbsp;</div>`;

// Templates that already draw the logo themselves are left as they are.
function brandEmailHtml(html) {
  const body = String(html || '');
  if (body.includes(EMAIL_LOGO_URL)) return body;
  return EMAIL_HEADER + body;
}

module.exports = { EMAIL_LOGO_URL, brandEmailHtml };
