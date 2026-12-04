const { EMAIL_LOGO_URL, brandEmailHtml } = require('../lib/emailBrand');

describe('brandEmailHtml', () => {
  test('adds the logo header above an email body', () => {
    const html = brandEmailHtml('<p>Hello</p>');
    expect(html).toContain(EMAIL_LOGO_URL);
    expect(html.indexOf(EMAIL_LOGO_URL)).toBeLessThan(html.indexOf('<p>Hello</p>'));
  });
  test('does not add a second logo to a template that already has one', () => {
    const own = `<img src="${EMAIL_LOGO_URL}"><p>Hi</p>`;
    expect(brandEmailHtml(own)).toBe(own);
  });
});
