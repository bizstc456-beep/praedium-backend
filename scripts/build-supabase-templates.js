// Builds the Supabase Auth email templates (Authentication -> Emails) from
// the same layout as every other Praedium email. Run:
//   node scripts/build-supabase-templates.js
// then paste each file from supabase-templates/ into Supabase.
//
// Each template holds a French and an English version. Supabase fills
// .Data with the user's metadata; preferred_language is set at signup, when
// a tenant is invited, and when someone changes their language. French is
// the default when it's missing.
const fs = require('fs');
const path = require('path');
const mail = require('../lib/emailLayout');

const URL = '{{ .ConfirmationURL }}';
const pick = (fr, en) => `{{ $fr := true }}{{ with .Data.preferred_language }}{{ if eq . "en" }}{{ $fr = false }}{{ end }}{{ end }}{{ if $fr }}${fr}{{ else }}${en}{{ end }}\n`;

const templates = {
  'confirm-signup': {
    subject: 'Confirmez votre courriel / Confirm your email - Praedium',
    fr: mail.renderEmail({
      lang: 'fr', eyebrow: 'Bienvenue', title: 'Confirmez votre courriel',
      preheader: 'Un dernier clic pour activer votre compte Praedium.',
      blocks: [
        mail.p('Merci de vous être inscrit à Praedium! Confirmez votre adresse courriel pour activer votre compte.'),
        mail.button('Confirmer mon courriel', URL),
        mail.note('Vous n’avez pas créé de compte? Ignorez simplement ce courriel.'),
      ],
    }),
    en: mail.renderEmail({
      lang: 'en', eyebrow: 'Welcome', title: 'Confirm your email',
      preheader: 'One last click to activate your Praedium account.',
      blocks: [
        mail.p('Thanks for signing up for Praedium! Confirm your email address to activate your account.'),
        mail.button('Confirm my email', URL),
        mail.note('Didn’t create an account? You can simply ignore this email.'),
      ],
    }),
  },
  'reset-password': {
    subject: 'Réinitialiser votre mot de passe / Reset your password - Praedium',
    fr: mail.renderEmail({
      lang: 'fr', eyebrow: 'Sécurité du compte', title: 'Réinitialiser votre mot de passe',
      blocks: [
        mail.p('Nous avons reçu une demande pour réinitialiser le mot de passe de votre compte Praedium.'),
        mail.button('Choisir un nouveau mot de passe', URL),
        mail.callout('<strong>Ce n’est pas vous?</strong> Votre mot de passe ne changera pas tant que vous ne cliquez pas sur le bouton. Vous pouvez ignorer ce courriel.'),
      ],
    }),
    en: mail.renderEmail({
      lang: 'en', eyebrow: 'Account security', title: 'Reset your password',
      blocks: [
        mail.p('We received a request to reset the password on your Praedium account.'),
        mail.button('Choose a new password', URL),
        mail.callout('<strong>Didn’t request this?</strong> Your password won’t change unless you click the button. You can safely ignore this email.'),
      ],
    }),
  },
  'invite-user': {
    subject: 'Votre portail locataire Praedium / Your Praedium tenant portal',
    fr: mail.renderEmail({
      lang: 'fr', eyebrow: 'Portail locataire', title: 'Votre propriétaire vous invite',
      blocks: [
        mail.p('Votre propriétaire gère votre logement avec Praedium. Créez votre mot de passe pour accéder à votre portail locataire :'),
        mail.list(['votre bail', 'l’historique de vos paiements et vos reçus', 'vos demandes d’entretien']),
        mail.button('Créer mon mot de passe', URL),
        mail.note('Ce lien est personnel et expire après un certain temps. S’il ne fonctionne plus, demandez à votre propriétaire de vous renvoyer l’invitation. Vous ne vous attendiez pas à ce courriel? Ignorez-le simplement.'),
      ],
      footer: 'Une question sur votre logement? Contactez votre propriétaire. Un problème avec le portail? Écrivez à <a href="mailto:support@praedium.pro" style="color:#8a795c;">support@praedium.pro</a>',
    }),
    en: mail.renderEmail({
      lang: 'en', eyebrow: 'Tenant portal', title: 'Your landlord invited you',
      blocks: [
        mail.p('Your landlord manages your home with Praedium. Create your password to open your tenant portal:'),
        mail.list(['your lease', 'your payment history and receipts', 'your maintenance requests']),
        mail.button('Create my password', URL),
        mail.note('This link is personal and expires after a while. If it no longer works, ask your landlord to send the invitation again. Weren’t expecting this email? You can simply ignore it.'),
      ],
      footer: 'Questions about your home? Contact your landlord. Trouble with the portal? Write to <a href="mailto:support@praedium.pro" style="color:#8a795c;">support@praedium.pro</a>',
    }),
  },
};

const dir = path.join(__dirname, '..', 'supabase-templates');
fs.mkdirSync(dir, { recursive: true });
for (const [name, t] of Object.entries(templates)) {
  fs.writeFileSync(path.join(dir, `${name}.html`), pick(t.fr, t.en));
  console.log(`${name}.html  subject: ${t.subject}`);
}
