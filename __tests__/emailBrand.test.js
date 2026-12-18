const { EMAIL_LOGO_URL, brandEmailHtml } = require('../lib/emailBrand');
const mail = require('../lib/emailLayout');

const count = (html, s) => html.split(s).length - 1;

describe('brandEmailHtml', () => {
  test('wraps a plain fragment in the shared layout, logo first', () => {
    const html = brandEmailHtml('<p>Hello</p>');
    expect(count(html, EMAIL_LOGO_URL)).toBe(1);
    expect(html.indexOf(EMAIL_LOGO_URL)).toBeLessThan(html.indexOf('<p>Hello</p>'));
    expect(html).toContain('praedium.pro');
  });
  test('leaves an email built with renderEmail untouched', () => {
    const own = mail.renderEmail({ title: 'Hi', blocks: [mail.p('Body')] });
    expect(brandEmailHtml(own)).toBe(own);
    expect(count(own, EMAIL_LOGO_URL)).toBe(1);
  });
  test('French fragments get the French footer', () => {
    expect(brandEmailHtml('<p>Bonjour Marie</p>')).toContain('Écrivez-nous');
  });
});

describe('renderEmail', () => {
  test('escapes the title and hides empty detail rows', () => {
    const html = mail.renderEmail({ title: '<b>x</b>', blocks: [mail.details([['A', '1'], ['B', '']])] });
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).toContain('>A<');
    expect(html).not.toContain('>B<');
  });
  test('the button becomes full width on phones', () => {
    const html = mail.renderEmail({ blocks: [mail.button('Go', 'https://x.test')] });
    expect(html).toContain('.pd-btn{width:100% !important;}');
    expect(html).toContain('href="https://x.test"');
  });
});
