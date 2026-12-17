// ============================================
// FILE: server.js - PRAEDIUM BACKEND
// ============================================

const dotenv = require('dotenv');

// Load .env only in development, not in production (Railway)
if (process.env.NODE_ENV !== 'production') {
  dotenv.config();
}

// Sentry must be required and initialized before express (and the other
// libraries below) are required, so its auto-instrumentation can patch
// them. Safe to leave running everywhere -- with no SENTRY_DSN set (e.g. a
// local dev machine that doesn't have one), it quietly no-ops instead of
// throwing. Its default integrations already cover uncaught exceptions and
// unhandled promise rejections (an async route handler that throws without
// a try/catch, which would otherwise just crash the process with nothing
// to show for it), on top of the explicit capture below.
const Sentry = require('@sentry/node');
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'development',
  tracesSampleRate: 0.1,
});

// Every catch block in this file already does `console.error(message, err)`
// -- forward those to Sentry too, so a bug shows up as an event instead of
// only existing in Railway's logs until a customer complains.
const originalConsoleError = console.error.bind(console);
console.error = (...args) => {
  originalConsoleError(...args);
  const error = args.find((a) => a instanceof Error);
  if (error) {
    Sentry.captureException(error);
  } else {
    Sentry.captureMessage(args.map(String).join(' '), 'error');
  }
};

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');
const twilio = require('twilio');
const { Resend } = require('resend');
const { receiptNumberFor, formatCentsCAD, generateReceipt, buildRentReceiptEmail } = require('./lib/receipts');
const { EMAIL_LOGO_URL, brandEmailHtml } = require('./lib/emailBrand');
const { analyzePayments, extractJson } = require('./lib/paymentAnalysis');
const {
  addMonths: addMonthsStr,
  addDays: addDaysStr,
  formatLongDate,
  escapeHtml,
  buildRenewalNoticeHtml,
  buildRenewalNoticeEmail,
  renewalFollowUp,
  planRenewalRollover,
  isPngDataUrl,
} = require('./lib/renewalNotice');
const { buildRenewalNoticePdf } = require('./lib/renewalPdf');
const { createFounding } = require('./lib/founding');
const { createPartners } = require('./lib/partners');
const { parseInteracEmail, parseGmailForwardingConfirmation, matchTenant, normalize: normalizeName } = require('./lib/interac');
const Anthropic = require('@anthropic-ai/sdk');
const multer = require('multer');
const cron = require('node-cron');
const crypto = require('crypto');

// ============================================
// INITIALIZE ALL SERVICES
// ============================================

const app = express();

// Railway sits in front of this app behind a reverse proxy, so req.ip would
// otherwise resolve to the proxy's address for every request. Trusting the
// first proxy hop lets express-rate-limit key on the real client IP.
app.set('trust proxy', 1);

// Middleware
// crossOriginResourcePolicy defaults to "same-origin" in helmet, which would
// block the frontend (a different origin - Vercel vs Railway) from reading
// API responses via fetch. Loosen just that piece; keep helmet's other
// defaults (CSP, etc. - mostly inert for a pure JSON API anyway).
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// Allowed origins for browser requests. FRONTEND_URL can be a single origin
// or a comma-separated list (e.g. if the site is reachable at both the www
// and apex domain). Both the www and apex praedium.pro variants are allowed
// by default so a DNS/Vercel domain change doesn't silently break CORS, and
// a trailing slash on any configured origin is tolerated. localhost is
// always allowed for local dev.
const allowedOrigins = (process.env.FRONTEND_URL || 'https://www.praedium.pro,https://praedium.pro')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .concat(['http://localhost:3000']);

// Public: founding-landlord spots left. The marketing site (praedium.pro)
// reads it too, so it answers any origin; registered before the app-wide
// CORS check below. It only returns counts, never who the members are.
app.get('/api/public/founding-offer', cors(), async (req, res) => {
  try {
    const spots = await founding.getSpots();
    res.set('Cache-Control', 'public, max-age=60');
    res.json(spots);
  } catch (err) {
    res.json({ active: false, limit: 0, taken: 0, remaining: 0 });
  }
});

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (curl, mobile apps, server-to-server, Stripe webhooks)
    if (!origin) {
      return callback(null, true);
    }
    const normalizedOrigin = origin.replace(/\/$/, '');
    if (allowedOrigins.includes(normalizedOrigin)) {
      return callback(null, true);
    }
    // Log the actual rejected origin so a mismatch (wrong domain, http vs
    // https, a Vercel preview URL) is visible in Railway logs instead of
    // just "Not allowed by CORS" with no context.
    console.error(`CORS rejected origin: "${origin}" (allowed: ${allowedOrigins.join(', ')})`);
    return callback(new Error('Not allowed by CORS'));
  },
  // Lets the app read the file name of PDF downloads.
  exposedHeaders: ['Content-Disposition'],
}));

// Rate limiting: general API traffic gets a generous cap, auth endpoints
// (prone to abuse - credential stuffing, spam signups) get a tighter one.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later.' },
});
app.use('/api/', apiLimiter);
app.use('/api/auth/', authLimiter);
// AI features (receipt scanning, lease review, payment insights) call Claude,
// which costs money per request -- a tighter cap keeps a runaway script or
// a stuck button from running up the bill.
const aiLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many AI requests. Please wait a few minutes and try again.' },
});

// The Stripe webhook route needs the raw request body (not JSON-parsed) to
// verify the signature, so it must be excluded from the global JSON parser.
app.use((req, res, next) => {
  if (req.originalUrl === '/api/webhooks/stripe' || req.originalUrl === '/api/webhooks/resend-inbound') {
    return next();
  }
  // 300kb leaves room for a drawn signature (a PNG sent as text).
  return express.json({ limit: '300kb' })(req, res, next);
});

// Supabase (Database)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Stripe (Payments)
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const founding = createFounding({ supabase, stripe });
const partners = createPartners({ supabase });

// Stripe API version "2025-03-31" ("Basil") and later removed
// current_period_end/current_period_start from the top-level Subscription
// object -- they now live on each subscription item instead
// (subscription.items.data[0].current_period_end). We don't pin an
// apiVersion above, so this account runs whatever version is set as the
// Stripe Dashboard default, which can be Basil or newer. Reading the item's
// value first (falling back to the subscription's own field for safety)
// works on either version instead of silently storing null.
// https://docs.stripe.com/changelog/basil/2025-03-31/migrate-to-subscription-item-current-period-start-and-end-attributes
function getSubscriptionPeriodEnd(subscription) {
  return (
    subscription?.items?.data?.[0]?.current_period_end ??
    subscription?.current_period_end ??
    null
  );
}

// Subscription tiers and the unit-cap math live in lib/planLogic.js so they
// can be unit-tested without a database, Stripe, or Twilio -- see
// __tests__/planLogic.test.js. Never redefine these here; edit that file.
const {
  PLAN_TIERS,
  DEFAULT_PLAN_TIER,
  UNITS_BY_PROPERTY_TYPE,
  inferUnitCount,
  isValidTierKey,
  resolveTierKey,
} = require('./lib/planLogic');

// Monthly price per tier, fetched live from Stripe rather than hardcoded --
// the actual dollar amounts only ever live in Stripe (as Price objects
// referenced by the STRIPE_PRICE_* env vars), so asking Stripe directly
// means this never drifts out of sync with a price changed in the
// dashboard. Cached in memory for a few minutes since prices essentially
// never change between requests and this is called on every admin
// dashboard load.
let tierPriceCache = { fetchedAt: 0, prices: null };
async function getTierMonthlyPrices() {
  const CACHE_TTL_MS = 10 * 60 * 1000;
  if (tierPriceCache.prices && (Date.now() - tierPriceCache.fetchedAt) < CACHE_TTL_MS) {
    return tierPriceCache.prices;
  }
  const prices = {};
  for (const [tierKey, tier] of Object.entries(PLAN_TIERS)) {
    const priceId = process.env[tier.priceEnvVar];
    if (!priceId) {
      prices[tierKey] = 0;
      continue;
    }
    try {
      const price = await stripe.prices.retrieve(priceId);
      prices[tierKey] = (price.unit_amount || 0) / 100;
    } catch (err) {
      console.error(`Failed to fetch Stripe price for tier "${tierKey}":`, err.message);
      prices[tierKey] = 0;
    }
  }
  tierPriceCache = { fetchedAt: Date.now(), prices };
  return prices;
}

// Sums inferred unit counts across every property a landlord owns -- the
// basis for enforcing their plan's unit cap. Safe to call from any route
// even though inferUnitCount is defined later in this file: routes only
// run after the whole module (and therefore inferUnitCount) has loaded.
async function getUnitUsageForUser(userId) {
  const { data: props, error } = await supabase
    .from('properties')
    .select('property_type')
    .eq('user_id', userId);
  if (error) throw error;
  return (props || []).reduce((sum, p) => sum + inferUnitCount(p.property_type), 0);
}

// Looks up a landlord's plan tier, falling back to Starter if the customers
// row has no plan_tier yet (e.g. it predates this column) or holds an
// unrecognized value.
async function getPlanTierForUser(userId) {
  const { data: customer } = await supabase
    .from('customers')
    .select('plan_tier')
    .eq('user_id', userId)
    .single();
  const tierKey = customer && customer.plan_tier;
  return PLAN_TIERS[tierKey] ? tierKey : DEFAULT_PLAN_TIER;
}

// Twilio (SMS)
const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);

// Resend (transactional email). Optional in dev/until configured --
// RESEND_API_KEY unset just means sendEmail() below logs a warning and
// no-ops instead of crashing, same spirit as the rest of this file's
// "missing env var" handling.
const resendClient = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const MAIL_FROM = process.env.MAIL_FROM || 'Praedium <noreply@mail.praedium.pro>';

// Claude (AI)
const anthropic = new Anthropic({
  apiKey: process.env.CLAUDE_API_KEY
});

// File uploads (documents) -- held in memory, then streamed to Supabase
// Storage. 15MB cap covers scanned leases/IDs comfortably. fileFilter keeps
// this to the document/photo types the app actually handles -- an upload
// endpoint with no type check will happily store an .html or .svg file,
// which is a real (if modest) risk once it's handed back out via a signed
// URL and opened in a browser tab.
const DOCUMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (DOCUMENT_MIME_TYPES.has(file.mimetype)) return cb(null, true);
    const err = new Error('Unsupported file type. Upload a PDF, Word document, or image.');
    err.isFileFilterError = true;
    cb(err);
  },
});

// Narrower variant for the tenant maintenance-request photo -- images only.
const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) return cb(null, true);
    const err = new Error('Unsupported file type. Upload an image.');
    err.isFileFilterError = true;
    cb(err);
  },
});

// ============================================
// AUTH HELPERS
// ============================================

// Landlords who are allowed to see the Admin Dashboard.
// Configure via ADMIN_EMAILS="a@x.com,b@y.com" in Railway; falls back to the founder account.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'bizstc456@gmail.com')
  .split(',')
  .map(e => e.trim().toLowerCase())
  .filter(Boolean);

// Verifies the Supabase access token sent as "Authorization: Bearer <token>"
// and returns the authenticated user, or null if missing/invalid.
async function getAuthenticatedUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return null;

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user;
}

// Express middleware: requires a valid session, attaches req.user.
// A team member (see features/team.js) is switched to the account owner's
// id here, so every route below works on the owner's data for them.
async function requireAuth(req, res, next) {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Missing or invalid session' });
  }
  req.user = user;
  const refused = await teamAccess.apply(req, user);
  if (refused) return res.status(refused[0]).json({ error: refused[1], code: 'team_restricted' });
  next();
}

// Express middleware: requires a valid session AND an admin email.
async function requireAdmin(req, res, next) {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Missing or invalid session' });
  }
  if (!ADMIN_EMAILS.includes((user.email || '').toLowerCase())) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  req.user = user;
  next();
}

// Express middleware: blocks a landlord whose billing isn't in good
// standing from using the core product, while always leaving billing and
// account routes reachable (otherwise there'd be no way to fix it) and
// never touching the tenant portal, which is a different actor entirely --
// a landlord's unpaid invoice is never a reason to lock their tenants out
// of their own portal. "Good standing" means actively trialing/active via
// Stripe, or never having been through Checkout at all yet but still
// inside the 30-day registration trial window (trial_ends_at, set at
// signup -- see /api/auth/register). Admins always pass. Fails OPEN on an
// unexpected error: a billing-check bug should never be the reason the
// whole app goes down for every landlord.
async function requireActiveBilling(req, res, next) {
  try {
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (isAdmin) return next();

    const { data: customer } = await supabase
      .from('customers')
      .select('subscription_status, trial_ends_at')
      .eq('user_id', req.user.id)
      .single();

    // No customer row at all -- not this middleware's problem to diagnose;
    // let the route itself handle a missing account.
    if (!customer) return next();

    const status = customer.subscription_status;

    if (status === 'trialing' || status === 'active') {
      return next();
    }

    if (!status) {
      // Never been through Stripe Checkout -- still fine as long as the
      // registration-time trial window hasn't run out yet.
      const trialEnds = customer.trial_ends_at ? new Date(customer.trial_ends_at) : null;
      if (trialEnds && trialEnds > new Date()) {
        return next();
      }
    }

    // past_due, canceled, or an expired never-subscribed trial.
    return res.status(402).json({
      error: 'Your Praedium subscription needs attention before you can continue.',
      code: 'billing_required',
      subscription_status: status || 'trial_expired',
    });
  } catch (error) {
    console.error('requireActiveBilling check failed, allowing request through:', error);
    return next();
  }
}

// Express middleware: requires a valid session that is linked to a tenant
// record (tenants.auth_user_id), for the tenant self-service portal.
// Attaches the tenant row as req.tenant.
async function requireTenantAuth(req, res, next) {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Missing or invalid session' });
  }

  const { data: tenant, error } = await supabase
    .from('tenants')
    .select('*')
    .eq('auth_user_id', user.id)
    .single();

  if (error || !tenant) {
    return res.status(403).json({ error: 'No tenant portal account is linked to this login' });
  }

  req.user = user;
  req.tenant = tenant;
  next();
}

// Team members: resolves a teammate's login to the account owner (used by
// requireAuth above). Its account routes must come before server.js's own.
const teamFeature = require('./features/team');
const teamAccess = teamFeature.createTeamAccess(supabase);
teamFeature.registerEarly(app, { supabase, requireAuth });

// ============================================
// AUTHENTICATION ROUTES
// ============================================

// Register new landlord
// ---------- Referral program rules ----------
// A landlord who signs up with someone's code gets a longer trial than the
// standard one ("give a month, get a month"), and the referrer earns one free
// month per referred landlord who pays, up to REFERRAL_MAX_FREE_MONTHS.
const STANDARD_TRIAL_DAYS = 30;
const REFERRAL_TRIAL_DAYS = 60;
const REFERRAL_MAX_FREE_MONTHS = 12;

// The longer trial only applies to a referred account's FIRST checkout --
// someone who cancels and re-subscribes later gets the standard trial,
// same as everyone else.
function getTrialDaysForCustomer(customer) {
  if (customer && customer.referred_by && !customer.stripe_subscription_id) {
    return REFERRAL_TRIAL_DAYS;
  }
  return STANDARD_TRIAL_DAYS;
}

// Common consumer mailbox providers: two strangers can easily share one of
// these, so a matching domain says nothing about who owns the account.
const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.ca', 'outlook.com',
  'live.com', 'live.ca', 'msn.com', 'yahoo.com', 'yahoo.ca', 'icloud.com',
  'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com',
  'videotron.ca', 'bell.net', 'sympatico.ca', 'rogers.com', 'shaw.ca',
  'telus.net', 'cogeco.ca', 'gmx.com'
]);

// Collapses the usual ways one person makes "different" addresses for the
// same inbox: case, +tags (felix+2@...) and, for Gmail, dots in the name.
function normalizeEmail(email) {
  const [rawLocal = '', rawDomain = ''] = String(email || '').trim().toLowerCase().split('@');
  let local = rawLocal.split('+')[0];
  let domain = rawDomain === 'googlemail.com' ? 'gmail.com' : rawDomain;
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return { local, domain, full: `${local}@${domain}` };
}

// True when a referral looks like the same person (or the same company)
// on both sides: the same inbox, or the same private company domain.
function isLikelySelfReferral(newEmail, referrerEmail) {
  if (!newEmail || !referrerEmail) return false;
  const a = normalizeEmail(newEmail);
  const b = normalizeEmail(referrerEmail);
  if (a.full === b.full) return true;
  return a.domain === b.domain && !PUBLIC_EMAIL_DOMAINS.has(a.domain);
}

// Where a new signup came from: the "How did you hear about us?" answer
// plus the first-touch campaign data the app saw (UTM tags, ad click ids,
// referrer, landing page). Everything is whitelisted and trimmed; unknown
// keys are dropped. Returns null when there is nothing to save.
const HEARD_ABOUT_OPTIONS = ['google', 'facebook', 'instagram', 'linkedin', 'video', 'word_of_mouth', 'professional', 'podcast_event', 'ai_assistant', 'ad', 'other'];
const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid', 'referrer', 'landing_page', 'first_seen_at'];
function cleanAcquisition(body) {
  const out = {};
  const heard = typeof body.heard_about === 'string' ? body.heard_about.trim() : '';
  if (HEARD_ABOUT_OPTIONS.includes(heard)) out.heard_about = heard;
  const detail = typeof body.heard_about_detail === 'string' ? body.heard_about_detail.trim().slice(0, 200) : '';
  if (detail) out.heard_about_detail = detail;
  const raw = body.attribution && typeof body.attribution === 'object' ? body.attribution : {};
  const attribution = {};
  ATTRIBUTION_KEYS.forEach((k) => {
    if (typeof raw[k] === 'string' && raw[k].trim()) attribution[k] = raw[k].trim().slice(0, 300);
  });
  if (Object.keys(attribution).length) out.attribution = attribution;
  return Object.keys(out).length ? out : null;
}

app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name, phone, referred_by_code, partner_code } = req.body;

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    // Optional referral code, typed into the signup form (or pre-filled
    // from a ?ref= link). It can't be a self-referral -- this account
    // doesn't exist yet -- but it can be a typo. Since the person can see
    // and edit the field, reject an unknown code with a clear error so they
    // can fix it or clear it, rather than silently dropping it and leaving
    // them thinking it was applied.
    let referredBy = null;
    const cleanedReferralCode = typeof referred_by_code === 'string'
      ? referred_by_code.trim().toUpperCase()
      : '';
    if (cleanedReferralCode) {
      const { data: referrer } = await supabase
        .from('customers')
        .select('referral_code, email')
        .eq('referral_code', cleanedReferralCode)
        .maybeSingle();
      if (!referrer?.referral_code) {
        return res.status(400).json({
          error: 'That referral code was not found. Check it or leave the field empty.',
          code: 'invalid_referral_code'
        });
      }
      if (isLikelySelfReferral(email, referrer.email)) {
        return res.status(400).json({
          error: 'This referral code belongs to you or your company, so it can\'t be used for this account. Leave the field empty to continue.',
          code: 'self_referral'
        });
      }
      referredBy = referrer.referral_code;
    }

    // emailRedirectTo sends them straight to the mandatory plan-selection
    // page once they click the confirmation link, instead of Supabase's
    // default landing spot (the Site URL, which is the dashboard root).
    // /subscribe has no sidebar and no way to reach app data -- it's the
    // actual gate that keeps an unpaid signup out of the product, not
    // just a convenience redirect (App.js also blocks every core route
    // for a logged-in user with no subscription, as a second line of
    // defense if this ever lands somewhere else).
    const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');
    const { data: authData, error: authError } = await supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${frontendUrl}/subscribe` }
    });

    if (authError) {
      return res.status(400).json({ error: authError.message });
    }

    // No code-tracked free grace period here anymore -- card collection
    // now happens immediately via Stripe Checkout (see RegisterPage.js,
    // which sends the new landlord straight to /payment). Leaving
    // trial_ends_at unset means requireActiveBilling's fallback finds no
    // trial window and returns 402 billing_required on their very first
    // dashboard request, which is exactly what routes them to checkout.
    // Existing accounts that already have a trial_ends_at from before this
    // change keep their already-granted free window untouched.
    const { data: customer, error: dbError } = await supabase
      .from('customers')
      .insert([
        {
          user_id: authData.user.id,
          email,
          name,
          phone,
          status: 'active',
          plan_tier: DEFAULT_PLAN_TIER,
          // Every account gets a shareable code from day one, not just
          // customers who turn out to refer someone -- generated here
          // rather than left to a DB default so it's guaranteed unique
          // against the same collision space Postgres would use anyway.
          referral_code: crypto.randomBytes(5).toString('hex').toUpperCase(),
          referred_by: referredBy,
          // Explicit, never left to the column's own default. The
          // customers.subscription_status column was found to have a
          // DEFAULT of 'active' set directly in the Supabase schema --
          // meaning every signup was getting has_subscription: true before
          // ever touching Stripe, no webhook involved. The default has been
          // dropped at the DB level too, but setting this explicitly here
          // means a new signup can never silently start "subscribed" again,
          // even if that column default gets reintroduced by accident down
          // the line (a future migration, a Supabase UI edit, etc).
          subscription_status: null
        }
      ])
      .select();

    if (dbError) {
      console.error('Register: customers insert failed:', dbError);
      // Never surface a raw Postgres error to the person signing up --
      // "duplicate key value violates unique constraint ..." reads as a
      // broken product. The one case worth telling them about specifically
      // is their email already having an account (most often because
      // Supabase silently reuses an existing unconfirmed auth user and
      // resends its confirmation email, so signUp() above succeeded even
      // though this insert can't, since a customers row for that email
      // already exists); anything else gets a generic, still-friendly
      // fallback.
      if (dbError.code === '23505') {
        return res.status(409).json({
          error: 'An account with this email already exists. Try signing in, or use "Forgot password" if you need to reset it.'
        });
      }
      return res.status(500).json({ error: 'Something went wrong creating your account. Please try again.' });
    }

    // Signup source, saved in a separate step so that a database without
    // the new columns yet (sql/marketing_attribution.sql not run) can never
    // block an account from being created.
    const acquisition = cleanAcquisition(req.body || {});
    if (acquisition) {
      const { error: acqError } = await supabase.from('customers').update(acquisition).eq('user_id', authData.user.id);
      if (acqError) console.error('Register: signup source not saved (has sql/marketing_attribution.sql been run?):', acqError.message);
    }

    // Affiliate partner from a partner link (lib/partners.js). Best-effort.
    if (partner_code) await partners.attachToNewAccount(authData.user.id, partner_code);

    // Onboarding automation: welcome the new landlord by text as soon as
    // their account exists, mirroring the tenant welcome-SMS flow. Phone is
    // optional at registration, and this is best-effort -- a failed text
    // never fails account creation, which has already succeeded by this
    // point.
    if (phone) {
      try {
        const welcomeMessage = await generateLandlordWelcomeMessage(name);
        await sendSMS(phone, welcomeMessage, authData.user.id);
      } catch (smsError) {
        console.error('Landlord welcome SMS failed:', smsError);
      }
    }

    res.json({
      success: true,
      customer: customer[0],
      user: authData.user
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Login
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password
    });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({
      success: true,
      user: data.user,
      session: data.session
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// PROPERTY MANAGEMENT ROUTES
// ============================================

// Create property
app.post('/api/properties', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { address, city, province, postal_code, property_type, bedrooms, bathrooms, notes } = req.body;

    if (!address || !city) {
      return res.status(400).json({ error: 'Address and city are required' });
    }

    const newUnits = inferUnitCount(property_type);
    const tierKey = await getPlanTierForUser(req.user.id);
    const tier = PLAN_TIERS[tierKey];
    const currentUnits = await getUnitUsageForUser(req.user.id);
    if (currentUnits + newUnits > tier.maxUnits) {
      return res.status(403).json({
        error: `Adding this property would put you at ${currentUnits + newUnits} units, over your ${tier.label} plan's ${tier.maxUnits}-unit limit. Upgrade your plan to add more.`,
        code: 'plan_limit_reached',
        plan_tier: tierKey,
        max_units: tier.maxUnits,
        current_units: currentUnits
      });
    }

    const { data, error } = await supabase
      .from('properties')
      .insert([
        {
          user_id: req.user.id,
          address,
          city,
          province,
          postal_code,
          property_type,
          bedrooms,
          bathrooms,
          notes,
          created_at: new Date()
        }
      ])
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, property: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all properties for a landlord
app.get('/api/properties/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's properties" });
    }

    const { data, error } = await supabase
      .from('properties')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: true });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, properties: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update a property you own. user_id is never accepted from the client --
// ownership can't be transferred through this route.
app.put('/api/properties/:property_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    if (fetchError || !existing) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (existing.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this property' });
    }

    const { address, city, province, postal_code, property_type, bedrooms, bathrooms, notes } = req.body;

    if (property_type) {
      const { data: currentProp } = await supabase
        .from('properties')
        .select('property_type')
        .eq('id', property_id)
        .single();
      const oldUnits = inferUnitCount(currentProp && currentProp.property_type);
      const newUnits = inferUnitCount(property_type);
      if (newUnits > oldUnits) {
        const tierKey = await getPlanTierForUser(existing.user_id);
        const tier = PLAN_TIERS[tierKey];
        const currentTotalUnits = await getUnitUsageForUser(existing.user_id);
        const projectedUnits = currentTotalUnits - oldUnits + newUnits;
        if (projectedUnits > tier.maxUnits) {
          return res.status(403).json({
            error: `Changing this property's type would put you at ${projectedUnits} units, over your ${tier.label} plan's ${tier.maxUnits}-unit limit. Upgrade your plan to add more.`,
            code: 'plan_limit_reached',
            plan_tier: tierKey,
            max_units: tier.maxUnits,
            current_units: currentTotalUnits
          });
        }
      }
    }

    const updates = { address, city, province, postal_code, property_type, bedrooms, bathrooms, notes };

    const { data, error } = await supabase
      .from('properties')
      .update(updates)
      .eq('id', property_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, property: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a property (and everything under it) you manage. Removes its
// tenants' payments and documents, the tenants themselves, the property's
// own documents, then the property. There's no undo -- the frontend confirms first.
app.delete('/api/properties/:property_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    if (fetchError || !existing) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (existing.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this property' });
    }

    const { data: tenants } = await supabase
      .from('tenants')
      .select('id')
      .eq('property_id', property_id);
    const tenantIds = (tenants || []).map(t => t.id);

    const docFilter = tenantIds.length
      ? `property_id.eq.${property_id},tenant_id.in.(${tenantIds.join(',')})`
      : `property_id.eq.${property_id}`;
    const { data: docs } = await supabase
      .from('documents')
      .select('storage_path')
      .or(docFilter);
    if (docs && docs.length) {
      await supabase.storage.from(DOCUMENTS_BUCKET).remove(docs.map(d => d.storage_path));
      await supabase.from('documents').delete().or(docFilter);
    }

    if (tenantIds.length) {
      await supabase.from('payments').delete().in('tenant_id', tenantIds);
    }

    await supabase.from('tenants').delete().eq('property_id', property_id);

    const { error } = await supabase.from('properties').delete().eq('id', property_id);
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// TENANT MANAGEMENT ROUTES
// ============================================

// Postgres rejects '' for a date column -- the lease-date fields come from
// optional <input type="date"> elements, which send '' when left blank.
// Normalize those (and undefined/null) to a real null before they hit the DB.
function toNullableDate(value) {
  return value ? value : null;
}

// Add a tenant (a unit + its lease) to a property you own
// Rent due day (1-31) from the request: a valid whole number, or null.
function toRentDueDay(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 31 ? n : null;
}

// Day of the month from a "YYYY-MM-DD" lease date, or null.
function dayFromDateString(value) {
  const match = /^\d{4}-\d{2}-(\d{2})/.exec(String(value || ''));
  return match ? Number(match[1]) : null;
}

const PAYMENT_PREFS = ['etransfer', 'cheque', 'cash', 'pad', 'other'];
const toPaymentPref = (v) => (PAYMENT_PREFS.includes(v) ? v : null);

app.post('/api/tenants', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const {
      property_id, name, email, phone, unit_label, rent_amount, lease_start_date, lease_end_date,
      lowest_rent_disclosed_amount, lowest_rent_disclosure_note,
      is_month_to_month, planned_rent_change_date, rent_due_day, payment_method_pref,
    } = req.body;
    const tenantLanguage = ['en', 'fr'].includes(req.body.preferred_language) ? req.body.preferred_language : null;

    if (!property_id || !name || !phone) {
      return res.status(400).json({ error: 'property_id, name, and phone are required' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id, address')
      .eq('id', property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this property' });
    }

    const { data, error } = await supabase
      .from('tenants')
      .insert([
        {
          property_id,
          name,
          email,
          phone,
          unit_label,
          rent_amount,
          lease_start_date: toNullableDate(lease_start_date),
          lease_end_date: toNullableDate(lease_end_date),
          lowest_rent_disclosed_amount: lowest_rent_disclosed_amount || null,
          lowest_rent_disclosure_note: lowest_rent_disclosure_note || null,
          ...(payment_method_pref !== undefined ? { payment_method_pref: toPaymentPref(payment_method_pref) } : {}),
          ...(req.body.auto_confirm_declarations !== undefined ? { auto_confirm_declarations: !!req.body.auto_confirm_declarations } : {}),
          ...(tenantLanguage ? { preferred_language: tenantLanguage } : {}),
          is_month_to_month: !!is_month_to_month,
          planned_rent_change_date: toNullableDate(planned_rent_change_date),
          rent_due_day: toRentDueDay(rent_due_day) ?? dayFromDateString(lease_start_date),
          created_at: new Date()
        }
      ])
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    const newTenant = data[0];

    // Lease-signed automation: fire a welcome SMS as soon as a tenant/lease
    // is created. Best-effort -- a failed text never fails tenant creation.
    try {
      const welcomeMessage = await generateWelcomeMessage(newTenant.name, property.address, newTenant.unit_label, newTenant.preferred_language);
      await sendSMS(newTenant.phone, welcomeMessage, property.user_id);
    } catch (smsError) {
      console.error('Welcome SMS failed:', smsError);
    }

    // Same automation chain: if an email was given, send the portal invite
    // right away too instead of making the landlord click "Invite to
    // Portal" as a separate step. Best-effort, same as the SMS above -- no
    // email on file just means this is skipped (the manual button still
    // works later once one's added).
    if (newTenant.email) {
      try {
        await inviteTenantToPortal(newTenant);
      } catch (inviteError) {
        console.error('Automatic portal invite failed:', inviteError);
      }
    }

    res.json({ success: true, tenant: newTenant });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update a tenant/lease you manage
app.put('/api/tenants/:tenant_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const {
      name, email, phone, unit_label, rent_amount, lease_start_date, lease_end_date,
      lowest_rent_disclosed_amount, lowest_rent_disclosure_note,
      is_month_to_month, planned_rent_change_date, rent_due_day, payment_method_pref,
    } = req.body;
    const updates = {
      name,
      email,
      phone,
      unit_label,
      rent_amount,
      lease_start_date: toNullableDate(lease_start_date),
      lease_end_date: toNullableDate(lease_end_date),
      lowest_rent_disclosed_amount: lowest_rent_disclosed_amount || null,
      lowest_rent_disclosure_note: lowest_rent_disclosure_note || null,
      is_month_to_month: !!is_month_to_month,
      planned_rent_change_date: toNullableDate(planned_rent_change_date),
    };
    if (rent_due_day !== undefined) {
      updates.rent_due_day = toRentDueDay(rent_due_day) ?? dayFromDateString(lease_start_date);
    }
    if (payment_method_pref !== undefined) updates.payment_method_pref = toPaymentPref(payment_method_pref);
    if (req.body.auto_confirm_declarations !== undefined) updates.auto_confirm_declarations = !!req.body.auto_confirm_declarations;
    if (['en', 'fr'].includes(req.body.preferred_language)) updates.preferred_language = req.body.preferred_language;

    const { data, error } = await supabase
      .from('tenants')
      .update(updates)
      .eq('id', tenant_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, tenant: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a tenant (lease ended / unit vacated) you manage. Cascades to that
// tenant's payments and documents so nothing orphaned is left behind.
app.delete('/api/tenants/:tenant_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const { data: docs } = await supabase
      .from('documents')
      .select('storage_path')
      .eq('tenant_id', tenant_id);
    if (docs && docs.length) {
      await supabase.storage.from(DOCUMENTS_BUCKET).remove(docs.map(d => d.storage_path));
      await supabase.from('documents').delete().eq('tenant_id', tenant_id);
    }

    await supabase.from('payments').delete().eq('tenant_id', tenant_id);

    const { error } = await supabase.from('tenants').delete().eq('id', tenant_id);
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get tenants for a single property you own
app.get('/api/tenants/:property_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id } = req.params;

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's tenants" });
    }

    const { data, error } = await supabase
      .from('tenants')
      .select('*')
      .eq('property_id', property_id);

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, tenants: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// PAYMENT TRACKING ROUTES
// ============================================

// Mark a payment as paid for a tenant you manage
app.post('/api/payments/mark-paid', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id, amount, payment_date, payment_method, send_receipt } = req.body;

    if (!tenant_id || !amount) {
      return res.status(400).json({ error: 'tenant_id and amount are required' });
    }

    const { data: tenantData, error: tenantError } = await supabase
      .from('tenants')
      .select('name, phone, email, unit_label, preferred_language, property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenantData) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id, address')
      .eq('id', tenantData.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const result = await recordRentPayment({
      tenantId: tenant_id,
      tenantData,
      property,
      amount,
      paymentDate: payment_date,
      paymentMethod: payment_method,
      sendReceipt: send_receipt !== false,
    });
    if (result.error) return res.status(400).json({ error: result.error });
    await resolveDeclarationsFor(tenant_id, amount, result.payment.id);

    res.json({ success: true, payment: result.payment, message: result.message, receipt: result.receipt });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Records a rent payment, texts the tenant a confirmation and emails the
// receipt. Used when the landlord records a payment and when an Interac
// e-Transfer is matched automatically.
// tenantData: { name, phone, email, unit_label, preferred_language }
// property: { user_id, address }
async function recordRentPayment({ tenantId, tenantData, property, amount, paymentDate, paymentMethod, sendReceipt = true, source = 'manual', interacReference = null }) {
  const { data: paymentData, error: paymentError } = await supabase
    .from('payments')
    .insert([{
      tenant_id: tenantId,
      amount,
      payment_date: paymentDate || new Date(),
      payment_method: paymentMethod,
      status: 'paid',
      created_at: new Date(),
      ...(source !== 'manual' ? { source } : {}),
      ...(interacReference ? { interac_reference: interacReference } : {}),
    }])
    .select();
  if (paymentError) return { error: paymentError.message };

  const tenantLang = tenantData.preferred_language === 'fr' ? 'fr' : 'en';

  // A payment is already recorded at this point -- a failed confirmation
  // text is logged but shouldn't make the request look like it failed.
  // amount is in cents, so the text gets the formatted dollar amount.
  let message = null;
  if (tenantData.phone) {
    try {
      message = await generatePaymentConfirmationMessage(tenantData.name, formatCentsCAD(amount, tenantLang), tenantLang);
      await sendSMS(tenantData.phone, message, property.user_id);
    } catch (smsError) {
      console.error('Payment confirmation SMS failed:', smsError);
    }
  }

  const landlordName = await getLandlordDisplayName(property.user_id);
  const receipt = generateReceipt(paymentData[0], {
    tenantName: tenantData.name,
    landlordName,
    address: property.address,
    unitLabel: tenantData.unit_label,
  });
  receipt.landlord_signature = await getLandlordSignature(property.user_id);

  // Receipt by email: on by default, skipped when the landlord unticks it
  // or the tenant has no email. Best-effort, like the SMS.
  let receiptEmailed = false;
  if (sendReceipt && tenantData.email) {
    try {
      const { subject, html } = buildRentReceiptEmail(tenantLang, receipt);
      const sent = await sendEmail(tenantData.email, subject, html);
      receiptEmailed = !!sent;
    } catch (emailError) {
      console.error('Payment receipt email failed:', emailError);
    }
  }

  return { payment: paymentData[0], message, receipt: { ...receipt, emailed_to: receiptEmailed ? tenantData.email : null } };
}
// Cancel the most recently recorded payment for a tenant you manage
app.delete('/api/payments/:tenant_id/latest', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenantData, error: tenantError } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenantData) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenantData.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const { data: latestPayment, error: latestError } = await supabase
      .from('payments')
      .select('id')
      .eq('tenant_id', tenant_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    if (latestError || !latestPayment) {
      return res.status(404).json({ error: 'No payment found to cancel' });
    }

    const { error: deleteError } = await supabase
      .from('payments')
      .delete()
      .eq('id', latestPayment.id);
    if (deleteError) {
      return res.status(400).json({ error: deleteError.message });
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get payment history for a tenant you manage
app.get('/api/payments/:tenant_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenantData, error: tenantError } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenantData) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenantData.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's payments" });
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*')
      .eq('tenant_id', tenant_id)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, payments: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all payments for a property you own
app.get('/api/payments/property/:property_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id } = req.params;

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's payments" });
    }

    const { data: tenants, error: tenantError } = await supabase
      .from('tenants')
      .select('id')
      .eq('property_id', property_id);

    if (tenantError) {
      return res.status(400).json({ error: tenantError.message });
    }

    const tenantIds = tenants.map(t => t.id);
    if (tenantIds.length === 0) {
      return res.json({ success: true, payments: [] });
    }

    const { data, error } = await supabase
      .from('payments')
      .select('*, tenants(name, phone)')
      .in('tenant_id', tenantIds)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, payments: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// AI FEATURES
// ============================================
// All three read data the landlord already has (a receipt photo, a lease,
// payments recorded in Praedium) and return a draft the landlord checks.
// Nothing is saved automatically.

const AI_MODEL = 'claude-opus-5';
const AI_FILE_TYPES = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'application/pdf': 'document',
};

// Turns an uploaded file into a Claude content block, or null when Claude
// can't read that type (HEIC photos, Word files).
function fileToClaudeBlock(file) {
  const kind = AI_FILE_TYPES[file.mimetype];
  if (!kind) return null;
  return {
    type: kind,
    source: { type: 'base64', media_type: file.mimetype, data: file.buffer.toString('base64') },
  };
}

async function askClaudeForJson(content, { maxTokens = 4096, effort = 'low' } = {}) {
  const response = await anthropic.messages.create({
    model: AI_MODEL,
    max_tokens: maxTokens,
    output_config: { effort },
    messages: [{ role: 'user', content }],
  });
  return extractJson(extractClaudeText(response));
}

async function assertManagesTenant(req, tenantId) {
  const { data: tenant } = await supabase.from('tenants').select('*').eq('id', tenantId).single();
  if (!tenant) return { error: [404, 'Tenant not found'] };
  const { data: property } = await supabase.from('properties').select('user_id, address').eq('id', tenant.property_id).single();
  const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
  if (!property || (property.user_id !== req.user.id && !isAdmin)) return { error: [403, 'You do not manage this tenant'] };
  return { tenant, property };
}

const aiLang = (req) => (req.query.lang === 'fr' || req.body?.lang === 'fr' ? 'fr' : 'en');

// ---------- 1. Receipt scanning ----------
app.post('/api/expenses/scan-receipt', aiLimiter, requireAuth, requireActiveBilling, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const block = fileToClaudeBlock(req.file);
    if (!block) {
      return res.status(400).json({ error: 'Upload a photo (JPG, PNG, WEBP) or a PDF of the receipt.', code: 'unsupported_file' });
    }
    const data = await askClaudeForJson([
      block,
      { type: 'text', text: `This is a receipt or invoice for an expense on a rental property in Canada.
Return ONLY a JSON object, no other text:
{"amount": total paid in dollars as a number including taxes (null if unreadable),
 "date": "YYYY-MM-DD" (null if not shown),
 "vendor": business name (null if not shown),
 "category": one of ${JSON.stringify(EXPENSE_CATEGORIES)},
 "description": what was bought or done, under 80 characters}
Category guide: repairs = repairs, maintenance, hardware, contractors, cleaning, snow removal; insurance = insurance premiums; taxes = municipal or school taxes; mortgage = mortgage payments; utilities = electricity, heating, water, gas, internet; management = property management or bookkeeping fees; other = anything else.` },
    ]);
    const amount = Number(data.amount);
    res.json({
      success: true,
      amount_cents: Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) : null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(data.date || '')) ? data.date : null,
      vendor: data.vendor ? String(data.vendor).slice(0, 120) : null,
      category: EXPENSE_CATEGORIES.includes(data.category) ? data.category : 'other',
      description: data.description ? String(data.description).slice(0, 200) : null,
    });
  } catch (error) {
    console.error('Receipt scan failed:', error);
    res.status(502).json({ error: 'Could not read this receipt. Try a clearer photo, or enter it by hand.', code: 'ai_failed' });
  }
});

// ---------- 2. Lease review ----------
app.post('/api/tenants/:tenant_id/lease-review', aiLimiter, requireAuth, requireActiveBilling, upload.single('file'), async (req, res) => {
  try {
    const check = await assertManagesTenant(req, req.params.tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const block = fileToClaudeBlock(req.file);
    if (!block) {
      return res.status(400).json({ error: 'Upload the lease as a PDF or as photos (JPG, PNG).', code: 'unsupported_file' });
    }
    const lang = aiLang(req);
    const data = await askClaudeForJson([
      block,
      { type: 'text', text: `You are helping an independent landlord in Quebec, Canada review a residential lease (bail de logement).
Read the lease and return ONLY a JSON object, no other text, written in ${lang === 'fr' ? 'Canadian French' : 'English'}:
{"summary": 2 sentences describing the lease,
 "tenant_names": [names of the tenants],
 "unit": unit or apartment number (null if none),
 "address": dwelling address (null if not shown),
 "lease_start": "YYYY-MM-DD" or null,
 "lease_end": "YYYY-MM-DD" or null (null for an indeterminate lease),
 "rent_amount": monthly rent in dollars as a number, or null,
 "rent_due_day": day of the month rent is due as a number, or null,
 "services_included": [short items, e.g. heating, hot water, appliances, parking],
 "lowest_rent_disclosed": the lowest rent paid in the last 12 months written in section G, as a number, or null,
 "uses_mandatory_form": true if this is the mandatory Tribunal administratif du logement lease form, false if not, null if unsure,
 "flags": [{"level": "warning" or "info", "title": short title, "detail": one or two sentences}]}
For flags, check for things a Quebec landlord should know about, and only flag what you actually see in the document:
- the lease is not on the mandatory TAL form;
- section G (lowest rent in the last 12 months) is empty or missing;
- a security or damage deposit beyond the first rent payment in advance (not allowed in Quebec);
- post-dated cheques being required;
- penalty clauses, automatic late fees beyond interest, or clauses waiving a tenant's rights;
- missing signatures, missing dates, or rent and dates that don't add up;
- anything else unusual. Add an "info" flag for useful facts (e.g. the notice window for the next renewal).
Be factual and brief. This is a checklist, not legal advice.` },
    ], { maxTokens: 8000, effort: 'medium' });

    const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
    res.json({
      success: true,
      review: {
        summary: data.summary || '',
        tenant_names: Array.isArray(data.tenant_names) ? data.tenant_names.slice(0, 6).map(String) : [],
        unit: data.unit ? String(data.unit) : null,
        address: data.address ? String(data.address) : null,
        lease_start: day(data.lease_start),
        lease_end: day(data.lease_end),
        rent_amount: num(data.rent_amount),
        rent_due_day: num(data.rent_due_day) && num(data.rent_due_day) >= 1 && num(data.rent_due_day) <= 31 ? num(data.rent_due_day) : null,
        services_included: Array.isArray(data.services_included) ? data.services_included.slice(0, 12).map(String) : [],
        lowest_rent_disclosed: num(data.lowest_rent_disclosed),
        uses_mandatory_form: typeof data.uses_mandatory_form === 'boolean' ? data.uses_mandatory_form : null,
        flags: Array.isArray(data.flags)
          ? data.flags.slice(0, 12).map((f) => ({
            level: f && f.level === 'warning' ? 'warning' : 'info',
            title: String((f && f.title) || '').slice(0, 120),
            detail: String((f && f.detail) || '').slice(0, 600),
          }))
          : [],
      },
    });
  } catch (error) {
    console.error('Lease review failed:', error);
    res.status(502).json({ error: 'Could not review this lease. Try a clearer PDF, or try again in a moment.', code: 'ai_failed' });
  }
});

// ---------- 3. Tenant payment insights ----------
app.get('/api/tenants/:tenant_id/payment-insights', aiLimiter, requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const check = await assertManagesTenant(req, req.params.tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    const { tenant } = check;
    const { data: payments } = await supabase
      .from('payments')
      .select('payment_date, created_at, amount, status')
      .eq('tenant_id', tenant.id);

    const stats = analyzePayments({
      payments: payments || [],
      rentAmount: tenant.rent_amount || 0,
      rentDueDay: tenant.rent_due_day,
      leaseStart: tenant.lease_start_date,
    });

    // The numbers above are the source of truth; the AI only writes them up.
    let summary = null;
    if (stats.months_considered >= 2) {
      const lang = aiLang(req);
      try {
        const firstName = String(tenant.name || '').split(' ')[0] || 'This tenant';
        const response = await anthropic.messages.create({
          model: AI_MODEL,
          max_tokens: 1024,
          output_config: { effort: 'low' },
          messages: [{ role: 'user', content: `Write a short note for a landlord about their tenant's rent payment habits, in ${lang === 'fr' ? 'Canadian French' : 'English'}.
Use only these figures from the landlord's own records (no other assumptions about the tenant):
tenant first name: ${firstName}
${JSON.stringify(stats)}
"on_time" means paid within 2 days of the due date. Write 2 or 3 plain sentences: the pattern, the trend, then one practical suggestion (for example keep the automatic reminders, offer to move the due day closer to payday, or have a friendly conversation). No headings, no bullet points, no judgement of the person.` }],
        });
        summary = extractClaudeText(response).trim();
      } catch (aiError) {
        console.error('Payment insights summary failed:', aiError);
      }
    }

    res.json({ success: true, tenant_name: tenant.name, stats, summary });
  } catch (error) {
    console.error('Payment insights failed:', error);
    res.status(500).json({ error: 'Could not analyze payments right now.' });
  }
});

// ============================================
// EXPENSE TRACKING ROUTES
// ============================================
// Expenses are property-level (repairs, insurance, taxes, mortgage,
// utilities, management, other) and store user_id directly, unlike
// tenants/payments -- so listing/ownership checks don't need a join back
// through properties.

const EXPENSE_CATEGORIES = ['repairs', 'insurance', 'taxes', 'mortgage', 'utilities', 'management', 'other'];

// Add an expense for a property you own
app.post('/api/expenses', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id, category, amount, expense_date, notes } = req.body;

    if (!property_id || !amount || !expense_date) {
      return res.status(400).json({ error: 'property_id, amount, and expense_date are required' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this property' });
    }

    const safeCategory = EXPENSE_CATEGORIES.includes(category) ? category : 'other';

    const { data, error } = await supabase
      .from('expenses')
      .insert([{
        user_id: property.user_id,
        property_id,
        category: safeCategory,
        amount,
        expense_date,
        notes: notes || null,
        created_at: new Date(),
      }])
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, expense: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update an expense you own
app.put('/api/expenses/:expense_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { expense_id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('expenses')
      .select('user_id')
      .eq('id', expense_id)
      .single();
    if (fetchError || !existing) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (existing.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this expense' });
    }

    const { category, amount, expense_date, notes } = req.body;
    const updates = {
      category: EXPENSE_CATEGORIES.includes(category) ? category : 'other',
      amount,
      expense_date,
      notes: notes || null,
    };

    const { data, error } = await supabase
      .from('expenses')
      .update(updates)
      .eq('id', expense_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, expense: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete an expense you own
app.delete('/api/expenses/:expense_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { expense_id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('expenses')
      .select('user_id')
      .eq('id', expense_id)
      .single();
    if (fetchError || !existing) {
      return res.status(404).json({ error: 'Expense not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (existing.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this expense' });
    }

    const { error } = await supabase.from('expenses').delete().eq('id', expense_id);
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// All expenses for a landlord, across every property (used by the Reports page)
app.get('/api/expenses/landlord/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's expenses" });
    }

    const { data, error } = await supabase
      .from('expenses')
      .select('*')
      .eq('user_id', user_id)
      .order('expense_date', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, expenses: data || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Expenses for a single property you own
app.get('/api/expenses/property/:property_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id } = req.params;

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's expenses" });
    }

    const { data, error } = await supabase
      .from('expenses')
      .select('*')
      .eq('property_id', property_id)
      .order('expense_date', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, expenses: data || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// REPORTING ROUTES
// ============================================
// Income/expense report for a date range -- real money in and real money
// out only (paid payments, recorded expenses). Deliberately doesn't try to
// project "expected" rent over an arbitrary range (that gets fuzzy fast once
// tenants move in/out mid-range); the Dashboard's current-month numbers
// already cover "expected vs collected" for the present month.
app.get('/api/reports/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's reports" });
    }

    const today = new Date();
    const defaultStart = new Date(today.getFullYear(), 0, 1).toISOString().slice(0, 10);
    const defaultEnd = today.toISOString().slice(0, 10);
    const start = req.query.start || defaultStart;
    const end = req.query.end || defaultEnd;

    const { data: properties, error: propsError } = await supabase
      .from('properties')
      .select('id, address')
      .eq('user_id', user_id);
    if (propsError) return res.status(400).json({ error: propsError.message });

    const propertyIds = properties.map(p => p.id);

    const { data: tenants } = await supabase
      .from('tenants')
      .select('id, property_id, name, unit_label')
      .in('property_id', propertyIds.length ? propertyIds : ['00000000-0000-0000-0000-000000000000']);

    const tenantToProperty = {};
    (tenants || []).forEach(t => { tenantToProperty[t.id] = t.property_id; });
    const tenantIds = (tenants || []).map(t => t.id);

    let payments = [];
    if (tenantIds.length) {
      const { data } = await supabase
        .from('payments')
        .select('*')
        .in('tenant_id', tenantIds)
        .eq('status', 'paid')
        .gte('payment_date', start)
        .lte('payment_date', end);
      payments = data || [];
    }

    const { data: expensesData } = await supabase
      .from('expenses')
      .select('*')
      .eq('user_id', user_id)
      .gte('expense_date', start)
      .lte('expense_date', end);
    const expenses = expensesData || [];

    const incomeByProperty = {};
    payments.forEach(p => {
      const propertyId = tenantToProperty[p.tenant_id];
      if (!propertyId) return;
      incomeByProperty[propertyId] = (incomeByProperty[propertyId] || 0) + (p.amount || 0);
    });

    const expensesByProperty = {};
    const expensesByCategory = {};
    expenses.forEach(e => {
      expensesByProperty[e.property_id] = (expensesByProperty[e.property_id] || 0) + (e.amount || 0);
      expensesByCategory[e.category] = (expensesByCategory[e.category] || 0) + (e.amount || 0);
    });

    const propertyReports = properties.map(p => {
      const income = incomeByProperty[p.id] || 0;
      const propertyExpenses = expensesByProperty[p.id] || 0;
      return {
        id: p.id,
        address: p.address,
        income,
        expenses: propertyExpenses,
        net: income - propertyExpenses,
      };
    });

    const totalIncome = payments.reduce((sum, p) => sum + (p.amount || 0), 0);
    const totalExpenses = expenses.reduce((sum, e) => sum + (e.amount || 0), 0);

    // Line items for the CSV export and the tax-season summary.
    const addressById = {};
    properties.forEach(p => { addressById[p.id] = p.address; });
    const tenantById = {};
    (tenants || []).forEach(t => { tenantById[t.id] = t; });
    const transactions = [
      ...payments.map(p => ({
        type: 'income',
        date: String(p.payment_date || p.created_at || '').slice(0, 10),
        property_id: tenantToProperty[p.tenant_id] || null,
        address: addressById[tenantToProperty[p.tenant_id]] || null,
        tenant_name: tenantById[p.tenant_id] ? tenantById[p.tenant_id].name : null,
        unit_label: tenantById[p.tenant_id] ? tenantById[p.tenant_id].unit_label : null,
        method: p.payment_method || null,
        category: null,
        notes: null,
        receipt_number: receiptNumberFor(p.id),
        amount: p.amount || 0,
      })),
      ...expenses.map(e => ({
        type: 'expense',
        date: String(e.expense_date || e.created_at || '').slice(0, 10),
        property_id: e.property_id,
        address: addressById[e.property_id] || null,
        tenant_name: null,
        unit_label: null,
        method: null,
        category: e.category,
        notes: e.notes || null,
        receipt_number: null,
        amount: e.amount || 0,
      })),
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    res.json({
      success: true,
      range: { start, end },
      transactions,
      summary: {
        income: totalIncome,
        expenses: totalExpenses,
        net: totalIncome - totalExpenses,
      },
      expenses_by_category: Object.entries(expensesByCategory).map(([category, amount]) => ({ category, amount })),
      properties: propertyReports,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// INSIGHTS ROUTES
// ============================================
// Portfolio-level cash flow and occupancy for landlords who think of
// themselves as investors, not just rent collectors. Occupancy is inferred
// from property_type -- there's no explicit unit-count field on properties,
// so a duplex/triplex/fourplex is assumed to be exactly that many units and
// everything else (single-family, condo, unset) is one.
// UNITS_BY_PROPERTY_TYPE / inferUnitCount now come from lib/planLogic.js (required near the top of this file).

app.get('/api/insights/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's insights" });
    }

    const { data: properties, error: propsError } = await supabase
      .from('properties')
      .select('id, address, property_type')
      .eq('user_id', user_id);
    if (propsError) return res.status(400).json({ error: propsError.message });

    const propertyIds = properties.map(p => p.id);

    const { data: tenants } = await supabase
      .from('tenants')
      .select('id, property_id, rent_amount')
      .in('property_id', propertyIds.length ? propertyIds : ['00000000-0000-0000-0000-000000000000']);
    const tenantList = tenants || [];
    const tenantIds = tenantList.map(t => t.id);

    // Last N calendar months, oldest to newest, including the current
    // (partial) month. N comes from ?months= (3, 6, or 12; default 6).
    const allowedMonthRanges = [3, 6, 12];
    const requestedMonths = parseInt(req.query.months, 10);
    const monthsCount = allowedMonthRanges.includes(requestedMonths) ? requestedMonths : 6;
    const now = new Date();
    const months = [];
    for (let i = monthsCount - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({ year: d.getFullYear(), month: d.getMonth(), label: d.toLocaleString('en-US', { month: 'short' }) });
    }

    const windowStart = new Date(months[0].year, months[0].month, 1).toISOString().slice(0, 10);
    const windowEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0).toISOString().slice(0, 10);

    let payments = [];
    if (tenantIds.length) {
      const { data } = await supabase
        .from('payments')
        .select('tenant_id, amount, payment_date')
        .in('tenant_id', tenantIds)
        .eq('status', 'paid')
        .gte('payment_date', windowStart)
        .lte('payment_date', windowEnd);
      payments = data || [];
    }

    const { data: expensesData } = await supabase
      .from('expenses')
      .select('property_id, amount, category, expense_date')
      .eq('user_id', user_id)
      .gte('expense_date', windowStart)
      .lte('expense_date', windowEnd);
    const expenses = expensesData || [];

    const monthKey = (year, month) => `${year}-${String(month + 1).padStart(2, '0')}`;
    const incomeByMonth = {};
    const expensesByMonth = {};
    months.forEach(m => { incomeByMonth[monthKey(m.year, m.month)] = 0; expensesByMonth[monthKey(m.year, m.month)] = 0; });

    payments.forEach(p => {
      if (!p.payment_date) return;
      const d = new Date(p.payment_date);
      const key = monthKey(d.getFullYear(), d.getMonth());
      if (key in incomeByMonth) incomeByMonth[key] += (p.amount || 0);
    });
    expenses.forEach(e => {
      if (!e.expense_date) return;
      const d = new Date(e.expense_date);
      const key = monthKey(d.getFullYear(), d.getMonth());
      if (key in expensesByMonth) expensesByMonth[key] += (e.amount || 0);
    });

    const cashFlow = months.map(m => {
      const key = monthKey(m.year, m.month);
      const income = incomeByMonth[key] || 0;
      const expensesTotal = expensesByMonth[key] || 0;
      return { month: key, label: m.label, income, expenses: expensesTotal, net: income - expensesTotal };
    });

    const expensesByCategoryMap = {};
    expenses.forEach(e => {
      expensesByCategoryMap[e.category] = (expensesByCategoryMap[e.category] || 0) + (e.amount || 0);
    });

    // Per-property occupancy + current rent roll (what's currently leased,
    // not a particular month's collected payments).
    const tenantsByProperty = {};
    tenantList.forEach(t => {
      if (!tenantsByProperty[t.property_id]) tenantsByProperty[t.property_id] = [];
      tenantsByProperty[t.property_id].push(t);
    });

    let totalUnits = 0;
    let totalOccupied = 0;
    let totalRentRoll = 0;
    let totalVacancyLoss = 0;

    const propertyInsights = properties.map(p => {
      const propTenants = tenantsByProperty[p.id] || [];
      const units = inferUnitCount(p.property_type);
      const occupied = Math.min(propTenants.length, units);
      const vacant = Math.max(units - occupied, 0);
      const income = propTenants.reduce((sum, t) => sum + (t.rent_amount || 0), 0);
      const avgRent = occupied > 0 ? Math.round(income / occupied) : 0;
      const vacancyLoss = vacant * avgRent;

      totalUnits += units;
      totalOccupied += occupied;
      totalRentRoll += income;
      totalVacancyLoss += vacancyLoss;

      return {
        id: p.id,
        address: p.address,
        property_type: p.property_type,
        units,
        occupied,
        vacant,
        income,
        vacancy_loss: vacancyLoss,
      };
    });

    // A wholly-vacant property has no in-property rent to average from --
    // fall back to the portfolio's own average occupied rent so it still
    // gets a loss estimate instead of $0.
    const portfolioAvgRent = totalOccupied > 0 ? Math.round(totalRentRoll / totalOccupied) : 0;
    propertyInsights.forEach(p => {
      if (p.vacant > 0 && p.occupied === 0 && portfolioAvgRent > 0) {
        const extra = p.vacant * portfolioAvgRent;
        totalVacancyLoss += extra - p.vacancy_loss;
        p.vacancy_loss = extra;
      }
    });

    const currentMonth = cashFlow[cashFlow.length - 1] || { income: 0, expenses: 0, net: 0 };
    const previousMonth = cashFlow.length > 1 ? cashFlow[cashFlow.length - 2] : null;
    const netChangePct = previousMonth && previousMonth.net > 0
      ? Math.round(((currentMonth.net - previousMonth.net) / previousMonth.net) * 100)
      : null;

    res.json({
      success: true,
      summary: {
        net_cash_flow: currentMonth.net,
        net_change_pct: netChangePct,
        occupancy_units: totalUnits,
        occupancy_occupied: totalOccupied,
        occupancy_pct: totalUnits > 0 ? Math.round((totalOccupied / totalUnits) * 100) : 0,
        vacancy_loss: totalVacancyLoss,
        avg_rent_per_unit: totalOccupied > 0 ? Math.round(totalRentRoll / totalOccupied) : 0,
      },
      cash_flow: cashFlow,
      expenses_by_category: Object.entries(expensesByCategoryMap).map(([category, amount]) => ({ category, amount })),
      properties: propertyInsights,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// DOCUMENT MANAGEMENT ROUTES
// ============================================
// Files live in the private "documents" Supabase Storage bucket, one row per
// file in the "documents" table. A document is attached to a tenant (lease,
// ID copy, ...) or directly to a property (insurance policy, deed, ...),
// never both at once.

const DOCUMENTS_BUCKET = 'documents';

// Returns the landlord user_id that owns this tenant/property, or null.
async function resolveDocumentOwner(tenant_id, property_id) {
  if (tenant_id) {
    const { data: tenant } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (!tenant) return null;
    const { data: property } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    return property?.user_id || null;
  }
  if (property_id) {
    const { data: property } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', property_id)
      .single();
    return property?.user_id || null;
  }
  return null;
}

// Upload a document for a tenant or a property you manage.
// multipart/form-data fields: file, and either tenant_id or property_id, plus optional category.
app.post('/api/documents/upload', requireAuth, requireActiveBilling, upload.single('file'), async (req, res) => {
  try {
    const { tenant_id, property_id, category } = req.body;
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    if (!tenant_id && !property_id) {
      return res.status(400).json({ error: 'tenant_id or property_id is required' });
    }

    const ownerId = await resolveDocumentOwner(tenant_id, property_id);
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (!ownerId || (ownerId !== req.user.id && !isAdmin)) {
      return res.status(403).json({ error: 'You do not manage this tenant or property' });
    }

    const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_');
    const storagePath = `${req.user.id}/${tenant_id || property_id}/${Date.now()}-${safeName}`;

    const { error: uploadError } = await supabase.storage
      .from(DOCUMENTS_BUCKET)
      .upload(storagePath, req.file.buffer, { contentType: req.file.mimetype });
    if (uploadError) {
      return res.status(400).json({ error: uploadError.message });
    }

    const { data, error } = await supabase
      .from('documents')
      .insert([{
        user_id: req.user.id,
        tenant_id: tenant_id || null,
        property_id: property_id || null,
        file_name: req.file.originalname,
        storage_path: storagePath,
        mime_type: req.file.mimetype,
        file_size: req.file.size,
        category: category || 'other',
        created_at: new Date(),
      }])
      .select();

    if (error) {
      // Insert failed -- remove the file we just uploaded so storage never
      // ends up with an orphaned object that has no matching row.
      await supabase.storage.from(DOCUMENTS_BUCKET).remove([storagePath]);
      return res.status(400).json({ error: error.message });
    }

    const { data: signed } = await supabase.storage
      .from(DOCUMENTS_BUCKET)
      .createSignedUrl(storagePath, 3600);

    res.json({ success: true, document: { ...data[0], url: signed?.signedUrl || null } });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// List documents for a tenant you manage
app.get('/api/documents/tenant/:tenant_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;
    const ownerId = await resolveDocumentOwner(tenant_id, null);
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (!ownerId || (ownerId !== req.user.id && !isAdmin)) {
      return res.status(403).json({ error: "Cannot view another user's documents" });
    }

    const { data, error } = await supabase
      .from('documents')
      .select('*')
      .eq('tenant_id', tenant_id)
      .order('created_at', { ascending: false });
    if (error) return res.status(400).json({ error: error.message });

    const withUrls = await Promise.all((data || []).map(async (doc) => {
      const { data: signed } = await supabase.storage
        .from(DOCUMENTS_BUCKET)
        .createSignedUrl(doc.storage_path, 3600);
      return { ...doc, url: signed?.signedUrl || null };
    }));

    res.json({ success: true, documents: withUrls });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// List documents attached directly to a property you manage (building-level
// docs only -- a tenant's own documents come from the route above).
app.get('/api/documents/property/:property_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { property_id } = req.params;
    const ownerId = await resolveDocumentOwner(null, property_id);
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (!ownerId || (ownerId !== req.user.id && !isAdmin)) {
      return res.status(403).json({ error: "Cannot view another user's documents" });
    }

    const { data, error } = await supabase
      .from('documents')
      .select('*')
      .eq('property_id', property_id)
      .order('created_at', { ascending: false });
    if (error) return res.status(400).json({ error: error.message });

    const withUrls = await Promise.all((data || []).map(async (doc) => {
      const { data: signed } = await supabase.storage
        .from(DOCUMENTS_BUCKET)
        .createSignedUrl(doc.storage_path, 3600);
      return { ...doc, url: signed?.signedUrl || null };
    }));

    res.json({ success: true, documents: withUrls });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a document you own
app.delete('/api/documents/:document_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { document_id } = req.params;

    const { data: doc, error: fetchError } = await supabase
      .from('documents')
      .select('*')
      .eq('id', document_id)
      .single();
    if (fetchError || !doc) {
      return res.status(404).json({ error: 'Document not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (doc.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this document' });
    }

    await supabase.storage.from(DOCUMENTS_BUCKET).remove([doc.storage_path]);
    const { error } = await supabase.from('documents').delete().eq('id', document_id);
    if (error) return res.status(400).json({ error: error.message });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// TENANT PORTAL & MAINTENANCE ROUTES
// ============================================
// Tenants get invite-only accounts (landlord triggers a Supabase invite
// email; the tenant sets a password and logs in with email+password from
// then on -- same recovery-link pattern as the landlord forgot-password
// flow). A tenant's Supabase auth user is linked back to their tenants row
// via tenants.auth_user_id. v1 scope is view-only lease/payment info plus
// maintenance request submission -- no in-portal payments yet.

const MAINTENANCE_STATUSES = ['open', 'in_progress', 'resolved'];

// Invite a tenant you manage to create their portal login
// Sends the Supabase portal-invite email to a tenant and records the
// resulting auth_user_id. Shared by the manual "Invite to Portal" button
// and the automatic invite fired when a tenant/lease is created with an
// email on file. Throws on failure -- callers decide how to handle that
// (an HTTP error response for the manual route, a logged no-op for the
// automatic one).
async function inviteTenantToPortal(tenant) {
  const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');

  const { data: inviteData, error: inviteError } = await supabase.auth.admin.inviteUserByEmail(
    tenant.email,
    {
      redirectTo: `${frontendUrl}/tenant/set-password`,
      // Lets the Supabase "Invite user" email template show French or
      // English: {{ if eq .Data.preferred_language "fr" }}…{{ else }}…{{ end }}
      data: { preferred_language: tenant.preferred_language === 'fr' ? 'fr' : 'en', role: 'tenant' },
    }
  );

  if (inviteError) {
    throw new Error(inviteError.message);
  }

  const { error: updateError } = await supabase
    .from('tenants')
    .update({ auth_user_id: inviteData.user.id, invited_at: new Date() })
    .eq('id', tenant.id);

  if (updateError) {
    throw new Error(updateError.message);
  }

  return inviteData.user.id;
}

app.post('/api/tenants/:tenant_id/invite', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('*')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    if (!tenant.email) {
      return res.status(400).json({ error: 'Add an email address for this tenant before inviting them' });
    }
    if (tenant.auth_user_id) {
      return res.status(400).json({ error: 'This tenant already has a portal account' });
    }

    await inviteTenantToPortal(tenant);

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Tenant portal: my lease/rental info
app.get('/api/tenant-portal/me', requireTenantAuth, async (req, res) => {
  try {
    const { data: propertyRow, error: propertyError } = await supabase
      .from('properties')
      .select('address, user_id')
      .eq('id', req.tenant.property_id)
      .single();
    if (propertyError || !propertyRow) {
      return res.status(404).json({ error: 'Property not found' });
    }

    const landlordName = await getLandlordDisplayName(propertyRow.user_id);
    const landlordSignature = await getLandlordSignature(propertyRow.user_id);
    const property = { address: propertyRow.address };
    const { renewal_tenant_signature: _sig, renewal_notice: _notice, etransfer_senders: _senders, ...tenant } = req.tenant;
    // How to pay rent, from the landlord's settings.
    const { data: payTo } = await supabase
      .from('customers').select('etransfer_email, cheque_payable_to, email').eq('user_id', propertyRow.user_id).single();
    const paymentInfo = {
      method: req.tenant.payment_method_pref || null,
      etransfer_email: (payTo && (payTo.etransfer_email || payTo.email)) || null,
      cheque_payable_to: (payTo && payTo.cheque_payable_to) || landlordName,
      payment_code: await getOrCreatePaymentCode(req.tenant),
      declarations: await recentDeclarations(req.tenant.id),
    };
    res.json({ success: true, tenant, property, landlord_name: landlordName, landlord_signature: landlordSignature, payment_info: paymentInfo });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Tenant portal: update my own language preference (EN/FR toggle)
app.put('/api/tenant-portal/language', requireTenantAuth, async (req, res) => {
  try {
    const { preferred_language } = req.body;
    if (!['en', 'fr'].includes(preferred_language)) {
      return res.status(400).json({ error: 'Unsupported language' });
    }

    const { data: tenant, error } = await supabase
      .from('tenants')
      .update({ preferred_language })
      .eq('id', req.tenant.id)
      .select('id, preferred_language')
      .single();

    if (error) {
      console.error('Tenant language update failed:', error.message);
      return res.status(500).json({ error: 'Failed to save language preference' });
    }

    return res.status(200).json(tenant);
  } catch (err) {
    console.error('Tenant language update error', err);
    return res.status(500).json({ error: 'Failed to save language preference' });
  }
});

// Tenant portal: my payment history + current balance
app.get('/api/tenant-portal/payments', requireTenantAuth, async (req, res) => {
  try {
    const { data: payments, error } = await supabase
      .from('payments')
      .select('*')
      .eq('tenant_id', req.tenant.id)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    // Same current-month balance math used on the landlord's tenant list,
    // so "amount due" here always matches what the landlord sees.
    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const collectedThisMonth = (payments || [])
      .filter(p => p.status === 'paid' && new Date(p.created_at) >= startOfMonth)
      .reduce((sum, p) => sum + (p.amount || 0), 0);
    const expected = req.tenant.rent_amount || 0;
    const pending = Math.max(expected - collectedThisMonth, 0);

    res.json({
      success: true,
      payments: (payments || []).map(p => ({ ...p, receipt_number: receiptNumberFor(p.id) })),
      balance: {
        rent_amount: expected,
        collected_this_month: collectedThisMonth,
        pending_amount: pending,
        status: pending > 0 ? 'pending' : 'paid',
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Tenant portal: my maintenance requests
app.get('/api/tenant-portal/maintenance', requireTenantAuth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('maintenance_requests')
      .select('*')
      .eq('tenant_id', req.tenant.id)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    const withPhotoUrls = await Promise.all((data || []).map(async (r) => {
      if (!r.photo_path) return r;
      const { data: signed } = await supabase.storage
        .from(DOCUMENTS_BUCKET)
        .createSignedUrl(r.photo_path, 3600);
      return { ...r, photo_url: signed?.signedUrl || null };
    }));

    res.json({ success: true, requests: withPhotoUrls });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Tenant portal: submit a new maintenance request. Accepts multipart/form-data
// (title, description, and an optional 'photo' file) so a tenant can attach a
// picture of the issue -- plain JSON with no photo still works the same way.
app.post('/api/tenant-portal/maintenance', requireTenantAuth, uploadImage.single('photo'), async (req, res) => {
  try {
    const { title, description } = req.body;
    if (!title) {
      return res.status(400).json({ error: 'title is required' });
    }

    let photoPath = null;
    if (req.file) {
      const safeName = req.file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_');
      photoPath = `maintenance/${req.tenant.id}/${Date.now()}-${safeName}`;
      const { error: uploadError } = await supabase.storage
        .from(DOCUMENTS_BUCKET)
        .upload(photoPath, req.file.buffer, { contentType: req.file.mimetype });
      if (uploadError) {
        return res.status(400).json({ error: uploadError.message });
      }
    }

    const { data, error } = await supabase
      .from('maintenance_requests')
      .insert([
        {
          tenant_id: req.tenant.id,
          property_id: req.tenant.property_id,
          title,
          description: description || '',
          status: 'open',
          photo_path: photoPath,
          created_at: new Date(),
          updated_at: new Date(),
        },
      ])
      .select();

    if (error) {
      if (photoPath) {
        await supabase.storage.from(DOCUMENTS_BUCKET).remove([photoPath]);
      }
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, request: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Landlord view: all maintenance requests across your properties
app.get('/api/maintenance/landlord/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's maintenance requests" });
    }

    const { data: properties, error: propsError } = await supabase
      .from('properties')
      .select('id, address')
      .eq('user_id', user_id);
    if (propsError) return res.status(400).json({ error: propsError.message });

    const propertyIds = properties.map(p => p.id);
    if (propertyIds.length === 0) {
      return res.json({ success: true, requests: [] });
    }

    const { data: requests, error } = await supabase
      .from('maintenance_requests')
      .select('*, tenants(name, unit_label), properties(address), vendors(id, name, trade, phone)')
      .in('property_id', propertyIds)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    const withPhotoUrls = await Promise.all((requests || []).map(async (r) => {
      if (!r.photo_path) return r;
      const { data: signed } = await supabase.storage
        .from(DOCUMENTS_BUCKET)
        .createSignedUrl(r.photo_path, 3600);
      return { ...r, photo_url: signed?.signedUrl || null };
    }));

    res.json({ success: true, requests: withPhotoUrls });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Landlord: update a maintenance request's status and/or assigned vendor.
// vendor_id is optional -- omit it to leave the assignment untouched, or
// pass null to unassign. When provided, it must be one of this same
// landlord's own vendors, never another landlord's contact.
app.put('/api/maintenance/:request_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { request_id } = req.params;
    const { status, vendor_id } = req.body;
    const vendorIdProvided = Object.prototype.hasOwnProperty.call(req.body, 'vendor_id');

    if (!MAINTENANCE_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${MAINTENANCE_STATUSES.join(', ')}` });
    }

    const { data: request, error: requestError } = await supabase
      .from('maintenance_requests')
      .select('property_id')
      .eq('id', request_id)
      .single();
    if (requestError || !request) {
      return res.status(404).json({ error: 'Maintenance request not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', request.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this request' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this property' });
    }

    if (vendorIdProvided && vendor_id) {
      const { data: vendor, error: vendorError } = await supabase
        .from('vendors')
        .select('id, user_id')
        .eq('id', vendor_id)
        .single();
      if (vendorError || !vendor || (vendor.user_id !== property.user_id && !isAdmin)) {
        return res.status(400).json({ error: 'Vendor not found' });
      }
    }

    const updates = { status, updated_at: new Date() };
    if (vendorIdProvided) updates.vendor_id = vendor_id || null;

    const { data: before } = await supabase
      .from('maintenance_requests').select('status, title, tenant_id').eq('id', request_id).single();

    const { data, error } = await supabase
      .from('maintenance_requests')
      .update(updates)
      .eq('id', request_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    // Let the tenant know when work starts or is done, in their language.
    if (before && before.tenant_id && before.status !== status && status !== 'open') {
      try {
        const { data: t } = await supabase.from('tenants').select('name, email, preferred_language').eq('id', before.tenant_id).single();
        if (t && t.email) {
          const fr = t.preferred_language === 'fr';
          const title = escapeHtml(before.title || '');
          const subject = status === 'resolved'
            ? (fr ? 'Votre demande d’entretien est réglée' : 'Your maintenance request is resolved')
            : (fr ? 'Votre demande d’entretien est en cours' : 'Your maintenance request is in progress');
          const body = status === 'resolved'
            ? (fr ? `Votre demande « ${title} » a été marquée comme réglée. Si le problème persiste, vous pouvez faire une nouvelle demande dans votre portail.` : `Your request “${title}” was marked as resolved. If the problem is still there, you can send a new request from your portal.`)
            : (fr ? `Votre locateur s’occupe de votre demande « ${title} ».` : `Your landlord is working on your request “${title}”.`);
          await sendEmail(t.email, subject, `<p>${fr ? 'Bonjour' : 'Hi'} ${escapeHtml((t.name || '').split(' ')[0])},</p><p>${body}</p>`);
        }
      } catch (e) {
        console.error('Maintenance status email failed:', e.message);
      }
    }

    res.json({ success: true, request: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// VENDOR CONTACTS (electrician, plumber, cleaner, etc.)
// ============================================
// Vendors are landlord-level, not tied to a single property -- a quick
// address book of go-to people for maintenance jobs. V1 is contact info
// only; a later version may add referral tracking.

const VENDOR_TRADES = ['general', 'plumbing', 'electrical', 'hvac', 'cleaning', 'landscaping', 'pest_control', 'locksmith', 'other'];

// List a landlord's vendors
app.get('/api/vendors/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's vendors" });
    }

    const { data, error } = await supabase
      .from('vendors')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: true });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, vendors: data || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Add a vendor
app.post('/api/vendors', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { trade, name, phone, email } = req.body;

    if (!name || !phone) {
      return res.status(400).json({ error: 'name and phone are required' });
    }

    const safeTrade = VENDOR_TRADES.includes(trade) ? trade : 'general';

    const { data, error } = await supabase
      .from('vendors')
      .insert([{
        user_id: req.user.id,
        trade: safeTrade,
        name,
        phone,
        email: email || null,
        created_at: new Date(),
      }])
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, vendor: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update a vendor you own
app.put('/api/vendors/:vendor_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { vendor_id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('vendors')
      .select('user_id')
      .eq('id', vendor_id)
      .single();
    if (fetchError || !existing) {
      return res.status(404).json({ error: 'Vendor not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (existing.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this vendor' });
    }

    const { trade, name, phone, email } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'name and phone are required' });
    }

    const updates = {
      trade: VENDOR_TRADES.includes(trade) ? trade : 'general',
      name,
      phone,
      email: email || null,
    };

    const { data, error } = await supabase
      .from('vendors')
      .update(updates)
      .eq('id', vendor_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, vendor: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete a vendor you own
app.delete('/api/vendors/:vendor_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { vendor_id } = req.params;

    const { data: existing, error: fetchError } = await supabase
      .from('vendors')
      .select('user_id')
      .eq('id', vendor_id)
      .single();
    if (fetchError || !existing) {
      return res.status(404).json({ error: 'Vendor not found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (existing.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this vendor' });
    }

    const { error } = await supabase.from('vendors').delete().eq('id', vendor_id);
    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// LEASE RENEWAL ALERTS
// ============================================
// Quebec's Tribunal administratif du logement (TAL) requires landlords to
// give notice of a rent increase or other lease change within a fixed
// window before the lease ends, or the lease renews automatically on its
// existing terms. The window is 3-6 months before the end date for a lease
// of 12 months or more, and 1-2 months before the end date for a shorter
// fixed term. This is a general-reference calculation to flag upcoming
// deadlines, not legal advice -- confirm exact requirements for your
// situation before acting on it.

function addMonths(date, n) {
  const d = new Date(date);
  d.setMonth(d.getMonth() + n);
  return d;
}

function monthsBetween(start, end) {
  const s = new Date(start);
  const e = new Date(end);
  return (e.getFullYear() - s.getFullYear()) * 12 + (e.getMonth() - s.getMonth());
}

function computeRenewalWindow(tenant) {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const today = new Date();

  // Month-to-month (indeterminate-term) lease: there's no lease end date to
  // count back from. Quebec's notice rule for these is different -- it's
  // 1-2 months before whichever effective date the landlord picks for a
  // rent increase or other change, not tied to any lease end. With no
  // planned date yet, there's no window to compute at all -- just flag that
  // one hasn't been set.
  if (tenant.is_month_to_month) {
    if (!tenant.planned_rent_change_date) {
      return {
        bracket: '1-2 months before your planned change date',
        window_start: null,
        window_end: null,
        status: 'month_to_month_no_date',
        days_until_window_opens: null,
        days_until_window_closes: null,
      };
    }

    const changeDate = new Date(tenant.planned_rent_change_date);
    const windowStart = addMonths(changeDate, -2);
    const windowEnd = addMonths(changeDate, -1);

    let mtmStatus;
    if (today < windowStart) mtmStatus = 'upcoming';
    else if (today <= windowEnd) mtmStatus = 'in_window';
    else if (today <= changeDate) mtmStatus = 'window_passed';
    else mtmStatus = 'month_to_month_date_passed';

    return {
      bracket: '1-2 months before your planned change date',
      window_start: windowStart.toISOString().slice(0, 10),
      window_end: windowEnd.toISOString().slice(0, 10),
      status: mtmStatus,
      days_until_window_opens: Math.ceil((windowStart - today) / MS_PER_DAY),
      days_until_window_closes: Math.ceil((windowEnd - today) / MS_PER_DAY),
    };
  }

  if (!tenant.lease_end_date) return null;

  const end = new Date(tenant.lease_end_date);
  // Unknown lease start -- default to the standard (>= 12 month) bracket,
  // the most common case for a residential lease in Quebec.
  const durationMonths = tenant.lease_start_date
    ? monthsBetween(tenant.lease_start_date, tenant.lease_end_date)
    : 12;
  const isStandardTerm = durationMonths >= 12;

  const windowStart = isStandardTerm ? addMonths(end, -6) : addMonths(end, -2);
  const windowEnd = isStandardTerm ? addMonths(end, -3) : addMonths(end, -1);

  let status;
  if (today < windowStart) status = 'upcoming';
  else if (today <= windowEnd) status = 'in_window';
  else if (today <= end) status = 'window_passed';
  else status = 'lease_ended';

  return {
    bracket: isStandardTerm ? '3-6 months before lease end' : '1-2 months before lease end',
    window_start: windowStart.toISOString().slice(0, 10),
    window_end: windowEnd.toISOString().slice(0, 10),
    status,
    days_until_window_opens: Math.ceil((windowStart - today) / MS_PER_DAY),
    days_until_window_closes: Math.ceil((windowEnd - today) / MS_PER_DAY),
  };
}

// Landlord view: every tenant with a lease end date, annotated with their
// TAL notice window and where they stand in it.
app.get('/api/lease-renewals/landlord/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's lease renewals" });
    }

    const { data: properties, error: propsError } = await supabase
      .from('properties')
      .select('id, address')
      .eq('user_id', user_id);
    if (propsError) return res.status(400).json({ error: propsError.message });

    const propertyById = {};
    (properties || []).forEach(p => { propertyById[p.id] = p; });
    const propertyIds = properties.map(p => p.id);
    if (propertyIds.length === 0) {
      return res.json({ success: true, renewals: [] });
    }

    // Include every tenant with a fixed lease end date, plus every
    // month-to-month tenant -- computeRenewalWindow() returns null (and
    // gets filtered out below) for anyone who is neither, so this doesn't
    // need to be more precise than "could plausibly have a window".
    const { data: tenants, error: tenantsError } = await supabase
      .from('tenants')
      .select('*')
      .in('property_id', propertyIds)
      .or('lease_end_date.not.is.null,is_month_to_month.eq.true');
    if (tenantsError) return res.status(400).json({ error: tenantsError.message });

    // Yearly rent of each whole building: the TAL method spreads tax,
    // insurance and major-work costs over the units by their share of it.
    const { data: allRents } = await supabase
      .from('tenants')
      .select('property_id, rent_amount')
      .in('property_id', propertyIds);
    const buildingAnnualRent = {};
    (allRents || []).forEach((r) => {
      buildingAnnualRent[r.property_id] = (buildingAnnualRent[r.property_id] || 0) + (r.rent_amount || 0) * 12;
    });
    const todayStr = quebecToday();
    const landlordName = await getLandlordDisplayName(user_id);

    const renewals = (tenants || [])
      .map(t => {
        const window = computeRenewalWindow(t);
        if (!window) return null;
        return {
          tenant_id: t.id,
          tenant_name: t.name,
          unit_label: t.unit_label,
          property_id: t.property_id,
          property_address: propertyById[t.property_id]?.address || null,
          lease_start_date: t.lease_start_date,
          lease_end_date: t.lease_end_date,
          is_month_to_month: !!t.is_month_to_month,
          planned_rent_change_date: t.planned_rent_change_date,
          renewal_notice_sent_at: t.renewal_notice_sent_at,
          rent_amount: t.rent_amount,
          has_email: !!t.email,
          preferred_language: t.preferred_language === 'fr' ? 'fr' : (t.preferred_language === 'en' ? 'en' : null),
          renewal_new_rent: t.renewal_new_rent ?? null,
          renewal_effective_date: t.renewal_effective_date ?? null,
          renewal_new_end_date: t.renewal_new_end_date ?? null,
          renewal_response: t.renewal_response ?? null,
          renewal_response_at: t.renewal_response_at ?? null,
          follow_up: renewalFollowUp(t, todayStr),
          has_notice: !!t.renewal_notice,
          renewal_response_source: t.renewal_response_source ?? null,
          renewal_tenant_signed_at: t.renewal_tenant_signed_at ?? null,
          building_annual_rent: buildingAnnualRent[t.property_id] || 0,
          landlord_name: landlordName,
          ...window,
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        // Month-to-month tenants with no planned date yet have no window
        // to sort by -- push them to the end instead of letting Invalid
        // Date comparisons scatter them unpredictably.
        if (!a.window_start && !b.window_start) return 0;
        if (!a.window_start) return 1;
        if (!b.window_start) return -1;
        return new Date(a.window_start) - new Date(b.window_start);
      });

    res.json({ success: true, renewals });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ---------- Lease-modification notice ----------
// action: 'preview' (nothing saved), 'save' (keep the terms, e.g. when the
// landlord prints it), 'delivered' (saved + marked sent: handed over or
// mailed by the landlord), 'email' (saved, emailed to the tenant, marked sent).
// Today's date in Quebec as "YYYY-MM-DD". The server runs on UTC, which is
// already tomorrow after 7 or 8 PM in Quebec.
function quebecToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const RENEWAL_ACTIONS = ['preview', 'save', 'delivered', 'email'];
const isDateStr = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

function dwellingLabel(property, unitLabel, lang) {
  const street = [property.address, property.city].filter(Boolean).join(', ');
  const raw = String(unitLabel || '').trim();
  if (!raw) return street;
  const unit = /^(unit|suite|apt|apartment|app|logement|local|unité|unite)\b/i.test(raw)
    ? raw
    : `${lang === 'fr' ? 'app.' : 'apt.'} ${raw}`;
  return `${street}, ${unit}`;
}

app.post('/api/tenants/:tenant_id/renewal-notice', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const check = await assertManagesTenant(req, req.params.tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    const { tenant } = check;
    const b = req.body || {};
    const action = RENEWAL_ACTIONS.includes(b.action) ? b.action : 'preview';
    const lang = b.lang === 'fr' ? 'fr' : 'en';
    const newRent = Math.round(Number(b.new_rent));
    if (!Number.isFinite(newRent) || newRent <= 0) return res.status(400).json({ error: 'Enter the new monthly rent.' });
    if (!isDateStr(b.effective_date)) return res.status(400).json({ error: 'Choose the date the change starts.' });
    const newEndDate = !tenant.is_month_to_month && isDateStr(b.new_end_date) ? b.new_end_date : null;
    if (newEndDate && newEndDate <= b.effective_date) return res.status(400).json({ error: 'The new lease end must be after the start date.' });
    const landlordName = String(b.landlord_name || '').trim().slice(0, 120);
    if (!landlordName) return res.status(400).json({ error: 'Enter your name as it appears on the lease.' });

    const { data: property } = await supabase
      .from('properties').select('address, city, postal_code').eq('id', tenant.property_id).single();

    const notice = {
      landlordName,
      landlordAddress: String(b.landlord_address || '').trim().slice(0, 300),
      landlordPhone: String(b.landlord_phone || '').trim().slice(0, 40),
      landlordEmail: req.user.email || '',
      tenantName: tenant.name,
      dwelling: dwellingLabel(property || {}, tenant.unit_label, lang),
      leaseEnd: tenant.is_month_to_month ? null : (tenant.lease_end_date ? String(tenant.lease_end_date).slice(0, 10) : null),
      effectiveDate: b.effective_date,
      currentRent: tenant.rent_amount || 0,
      newRent,
      newEndDate,
      otherChanges: String(b.other_changes || '').slice(0, 1500),
      noticeDate: quebecToday(),
    };
    const useSignature = b.use_signature !== false;
    const landlordSignature = useSignature ? await getLandlordSignature(req.user.id) : null;
    const noticeHtml = buildRenewalNoticeHtml(lang, notice, { landlordSignature });
    if (action === 'preview') return res.json({ success: true, notice_html: noticeHtml, has_signature: !!landlordSignature });

    if (action === 'email' && !tenant.email) {
      return res.status(400).json({ error: 'This tenant has no email address. Download the PDF instead, or add their email first.' });
    }

    const updates = {
      renewal_new_rent: newRent,
      renewal_effective_date: b.effective_date,
      renewal_new_end_date: newEndDate,
      renewal_response: null,
      renewal_response_at: null,
      renewal_response_source: null,
      renewal_tenant_signature: null,
      renewal_tenant_signed_at: null,
      // The notice as sent, so the PDF, the tenant portal and later
      // downloads always show the same document.
      renewal_notice: { lang, use_signature: useSignature, ...notice },
    };
    if (action === 'delivered' || action === 'email') updates.renewal_notice_sent_at = new Date();
    const { data: saved, error: saveError } = await supabase
      .from('tenants').update(updates).eq('id', tenant.id).select('*').single();
    if (saveError) {
      console.error('Saving renewal notice failed:', saveError.message);
      return res.status(500).json({ error: 'Could not save the notice. If this keeps happening, the database update for lease renewals may not be applied yet.' });
    }

    let emailedTo = null;
    if (action === 'email') {
      const pdf = await buildRenewalNoticePdf(lang, notice, { landlordSignature });
      const { subject, html } = buildRenewalNoticeEmail(lang, notice, { portal: !!tenant.auth_user_id });
      await sendEmail(tenant.email, subject, html, [{ filename: renewalPdfName(lang, notice), content: pdf }]);
      emailedTo = tenant.email;
    }

    res.json({
      success: true,
      notice_html: noticeHtml,
      emailed_to: emailedTo,
      has_signature: !!landlordSignature,
      renewal: renewalFieldsFor(saved),
    });
  } catch (error) {
    console.error('Renewal notice failed:', error);
    res.status(500).json({ error: 'Could not prepare the notice right now.' });
  }
});

function renewalPdfName(lang, notice) {
  const who = String(notice.tenantName || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${lang === 'fr' ? 'avis-modification-bail' : 'lease-modification-notice'}-${who || 'tenant'}-${notice.noticeDate}.pdf`;
}

function renewalFieldsFor(t) {
  return {
    renewal_notice_sent_at: t.renewal_notice_sent_at,
    renewal_new_rent: t.renewal_new_rent,
    renewal_effective_date: t.renewal_effective_date,
    renewal_new_end_date: t.renewal_new_end_date,
    renewal_response: t.renewal_response,
    renewal_response_at: t.renewal_response_at,
    renewal_response_source: t.renewal_response_source ?? null,
    renewal_tenant_signed_at: t.renewal_tenant_signed_at ?? null,
    has_notice: !!t.renewal_notice,
    follow_up: renewalFollowUp(t, quebecToday()),
  };
}

function formatSignedAt(value, lang) {
  if (!value) return '';
  return new Intl.DateTimeFormat(lang === 'fr' ? 'fr-CA' : 'en-CA', {
    timeZone: 'America/Toronto', dateStyle: 'long', timeStyle: 'short',
  }).format(new Date(value));
}

// Everything needed to draw the saved notice for one tenant, with both
// signatures and the tenant's answer when there is one.
async function savedNoticeFor(tenant) {
  const stored = tenant.renewal_notice;
  if (!stored) return null;
  const { lang, use_signature: useSignature, ...notice } = stored;
  const { data: property } = await supabase.from('properties').select('user_id').eq('id', tenant.property_id).single();
  const landlordSignature = useSignature !== false && property ? await getLandlordSignature(property.user_id) : null;
  const signedOnline = tenant.renewal_response_source === 'tenant' && isPngDataUrl(tenant.renewal_tenant_signature);
  const opts = {
    landlordSignature,
    tenantAnswer: signedOnline ? tenant.renewal_response : null,
    tenantSignature: signedOnline ? tenant.renewal_tenant_signature : null,
    tenantSignedAt: signedOnline ? formatSignedAt(tenant.renewal_tenant_signed_at, lang) : null,
  };
  return { lang: lang === 'fr' ? 'fr' : 'en', notice, opts, landlordUserId: property && property.user_id };
}

async function sendNoticePdf(res, tenant) {
  const saved = await savedNoticeFor(tenant);
  if (!saved) return res.status(404).json({ error: 'No notice has been prepared for this tenant yet.' });
  const pdf = await buildRenewalNoticePdf(saved.lang, saved.notice, saved.opts);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${renewalPdfName(saved.lang, saved.notice)}"`);
  res.send(pdf);
}

// Landlord: the saved notice as a PDF (with the tenant's signed answer once
// they've answered online).
app.get('/api/tenants/:tenant_id/renewal-notice/pdf', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const check = await assertManagesTenant(req, req.params.tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    await sendNoticePdf(res, check.tenant);
  } catch (error) {
    console.error('Renewal notice PDF failed:', error);
    res.status(500).json({ error: 'Could not create the PDF right now.' });
  }
});

// The tenant's answer to the notice, entered by the landlord. response:
// accepted | refused | leaving | null (back to waiting). An answer the
// tenant signed online is their proof: it can only be reset to waiting
// (which lets them answer again), not swapped for another answer.
app.put('/api/tenants/:tenant_id/renewal-response', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const check = await assertManagesTenant(req, req.params.tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    const { response, response_date } = req.body || {};
    if (response !== null && !['accepted', 'refused', 'leaving'].includes(response)) {
      return res.status(400).json({ error: 'Unknown answer.' });
    }
    if (response !== null && check.tenant.renewal_response_source === 'tenant') {
      return res.status(409).json({ error: 'The tenant answered and signed online. Set it back to "Waiting for answer" first if they changed their mind.' });
    }
    const today = quebecToday();
    const updates = {
      renewal_response: response,
      renewal_response_at: response ? (isDateStr(response_date) ? response_date : today) : null,
      renewal_response_source: response ? 'landlord' : null,
      renewal_tenant_signature: null,
      renewal_tenant_signed_at: null,
    };
    const { data: saved, error } = await supabase
      .from('tenants').update(updates).eq('id', check.tenant.id).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the answer.' });
    res.json({ success: true, renewal: renewalFieldsFor(saved) });
  } catch (error) {
    res.status(500).json({ error: 'Could not save the answer.' });
  }
});

// ---------- Tenant portal: answer the notice online ----------
app.get('/api/tenant-portal/renewal', requireTenantAuth, async (req, res) => {
  try {
    const t = req.tenant;
    if (!t.renewal_notice_sent_at || !t.renewal_notice) return res.json({ success: true, renewal: null });
    const saved = await savedNoticeFor(t);
    const followUp = renewalFollowUp(t, quebecToday());
    res.json({
      success: true,
      renewal: {
        notice_html: buildRenewalNoticeHtml(saved.lang, saved.notice, saved.opts),
        sent_at: t.renewal_notice_sent_at,
        answer_by: followUp && followUp.answer_by ? followUp.answer_by : null,
        response: t.renewal_response || null,
        response_source: t.renewal_response_source || null,
        signed_at: t.renewal_tenant_signed_at || null,
        new_rent: t.renewal_new_rent,
        effective_date: t.renewal_effective_date,
      },
    });
  } catch (error) {
    console.error('Tenant renewal fetch failed:', error);
    res.status(500).json({ error: 'Could not load the notice.' });
  }
});

app.get('/api/tenant-portal/renewal/pdf', requireTenantAuth, async (req, res) => {
  try {
    if (!req.tenant.renewal_notice_sent_at) return res.status(404).json({ error: 'No notice to download.' });
    await sendNoticePdf(res, req.tenant);
  } catch (error) {
    console.error('Tenant renewal PDF failed:', error);
    res.status(500).json({ error: 'Could not create the PDF right now.' });
  }
});

app.post('/api/tenant-portal/renewal-response', requireTenantAuth, async (req, res) => {
  try {
    const t = req.tenant;
    const { response, signature_png } = req.body || {};
    if (!t.renewal_notice_sent_at || !t.renewal_notice) return res.status(404).json({ error: 'There is no notice to answer.' });
    if (t.renewal_response) return res.status(409).json({ error: 'You have already answered this notice. Contact your landlord if you need to change your answer.' });
    if (!['accepted', 'refused', 'leaving'].includes(response)) return res.status(400).json({ error: 'Choose your answer.' });
    if (!isPngDataUrl(signature_png) || String(signature_png).length > 200000) return res.status(400).json({ error: 'Sign in the box before sending.' });

    const now = new Date();
    const { data: saved, error } = await supabase
      .from('tenants')
      .update({
        renewal_response: response,
        renewal_response_at: quebecToday(),
        renewal_response_source: 'tenant',
        renewal_tenant_signature: signature_png,
        renewal_tenant_signed_at: now,
      })
      .eq('id', t.id)
      .is('renewal_response', null)
      .select('*')
      .single();
    if (error || !saved) return res.status(409).json({ error: 'Your answer could not be saved. Refresh the page and try again.' });

    // Tell the landlord right away, with the signed PDF attached.
    try {
      const notice = await savedNoticeFor(saved);
      const { data: landlord } = await supabase
        .from('customers').select('email, name, preferred_language').eq('user_id', notice.landlordUserId).single();
      if (landlord && landlord.email) {
        const lang = landlord.preferred_language === 'fr' ? 'fr' : 'en';
        const label = {
          en: { accepted: 'accepted the changes', refused: 'refused the changes (and is staying)', leaving: 'will leave when the lease ends' },
          fr: { accepted: 'a accepté les modifications', refused: 'a refusé les modifications (et reste dans le logement)', leaving: 'quittera le logement à la fin du bail' },
        }[lang][response];
        const deadline = response === 'refused' ? renewalFollowUp(saved, quebecToday()).tal_deadline : null;
        const subject = lang === 'fr' ? `${saved.name} a répondu à votre avis de renouvellement` : `${saved.name} answered your renewal notice`;
        const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e1912;font-size:15px;line-height:1.55">
<p>${lang === 'fr' ? 'Bonjour' : 'Hi'} ${escapeHtml((landlord.name || '').split(' ')[0])},</p>
<p><strong>${escapeHtml(saved.name)}</strong> ${label}${lang === 'fr' ? ', et a signé en ligne.' : ', and signed online.'}</p>
${deadline ? `<p>${lang === 'fr' ? `Pour demander au TAL de fixer le loyer, faites la demande d’ici le ${formatLongDate(deadline, 'fr')}.` : `To ask the TAL to set the rent, apply by ${formatLongDate(deadline, 'en')}.`}</p>` : ''}
<p>${lang === 'fr' ? 'L’avis signé est joint en PDF.' : 'The signed notice is attached as a PDF.'}</p>
<p><a href="https://app.praedium.pro/renewals" style="display:inline-block;background:#9c6b1d;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${lang === 'fr' ? 'Voir les renouvellements' : 'Open lease renewals'}</a></p>
</div>`;
        const pdf = await buildRenewalNoticePdf(notice.lang, notice.notice, notice.opts);
        await sendEmail(landlord.email, subject, html, [{ filename: renewalPdfName(notice.lang, notice.notice), content: pdf }]);
      }
    } catch (notifyError) {
      console.error('Renewal answer notification failed:', notifyError);
    }

    res.json({ success: true, response: saved.renewal_response, signed_at: saved.renewal_tenant_signed_at });
  } catch (error) {
    console.error('Tenant renewal answer failed:', error);
    res.status(500).json({ error: 'Your answer could not be saved.' });
  }
});

// Landlord: mark that you've sent the renewal/rent-change notice for a tenant
app.post('/api/tenants/:tenant_id/renewal-notice-sent', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const { data, error } = await supabase
      .from('tenants')
      .update({ renewal_notice_sent_at: new Date() })
      .eq('id', tenant_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, tenant: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Landlord: undo an accidental "notice sent" mark
app.delete('/api/tenants/:tenant_id/renewal-notice-sent', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id } = req.params;

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('property_id')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const { data, error } = await supabase
      .from('tenants')
      .update({ renewal_notice_sent_at: null })
      .eq('id', tenant_id)
      .select();

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, tenant: data[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// SMS MESSAGING ROUTES
// ============================================

// Get all tenants across every property owned by a landlord (for the message-composer)
app.get('/api/tenants/landlord/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's tenants" });
    }

    const { data: properties, error: propsError } = await supabase
      .from('properties')
      .select('id, address')
      .eq('user_id', user_id);
    if (propsError) return res.status(400).json({ error: propsError.message });

    const propertyIds = properties.map(p => p.id);
    if (propertyIds.length === 0) {
      return res.json({ success: true, tenants: [] });
    }

    const { data: tenants, error: tenantsError } = await supabase
      .from('tenants')
      .select('*')
      .in('property_id', propertyIds);
    if (tenantsError) return res.status(400).json({ error: tenantsError.message });

    // Same per-tenant status/renewal computation as the dashboard route, so
    // any screen listing tenants (Properties, Communication Center) can show
    // paid/pending and "lease ends soon" without a second round trip.
    const tenantIds = (tenants || []).map(t => t.id);
    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

    let payments = [];
    if (tenantIds.length) {
      const { data } = await supabase
        .from('payments')
        .select('*')
        .in('tenant_id', tenantIds)
        .gte('created_at', startOfMonth.toISOString());
      payments = data || [];
    }

    const collectedByTenant = {};
    payments
      .filter(p => p.status === 'paid')
      .forEach(p => {
        collectedByTenant[p.tenant_id] = (collectedByTenant[p.tenant_id] || 0) + (p.amount || 0);
      });

    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    const today = new Date();

    const tenantsWithStatus = (tenants || []).map(t => {
      const collected = collectedByTenant[t.id] || 0;
      const expected = t.rent_amount || 0;
      const pending = Math.max(expected - collected, 0);
      const daysUntilLeaseEnd = t.lease_end_date
        ? Math.ceil((new Date(t.lease_end_date) - today) / MS_PER_DAY)
        : null;
      // Use the same TAL notice-window math as the Lease Renewals page
      // instead of a flat "within 90 days" guess -- that flat heuristic
      // flags shorter leases weeks before their real (1-2 month) window
      // actually opens, and completely misses month-to-month tenants.
      const renewalWindow = computeRenewalWindow(t);
      // The signed answer image and the stored notice are only needed for
      // the PDF; keep the list light.
      const { renewal_tenant_signature: _sig, renewal_notice: _notice, ...rest } = t;
      return {
        ...rest,
        collected_this_month: collected,
        pending_amount: pending,
        status: pending > 0 ? 'pending' : 'paid',
        // Once the notice is sent, "lease ends soon" is handled: the renewal
        // status below takes over.
        renewal_soon: !t.renewal_notice_sent_at && !!renewalWindow && (renewalWindow.status === 'in_window' || renewalWindow.status === 'window_passed'),
        renewal_window_status: renewalWindow ? renewalWindow.status : null,
        renewal_follow_up: renewalFollowUp(t, quebecToday()),
        days_until_lease_end: daysUntilLeaseEnd,
      };
    });

    res.json({ success: true, tenants: tenantsWithStatus });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Send an SMS to one of your own tenants
app.post('/api/sms/send', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { tenant_id, message } = req.body;
    if (!tenant_id || !message) {
      return res.status(400).json({ error: 'Missing tenant_id or message' });
    }

    const { data: tenant, error: tenantError } = await supabase
      .from('tenants')
      .select('*')
      .eq('id', tenant_id)
      .single();
    if (tenantError || !tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const { data: property, error: propertyError } = await supabase
      .from('properties')
      .select('user_id')
      .eq('id', tenant.property_id)
      .single();
    if (propertyError || !property) {
      return res.status(404).json({ error: 'Property not found for this tenant' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (property.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'You do not manage this tenant' });
    }

    const result = await sendSMS(tenant.phone, message, property.user_id);

    res.json({
      success: true,
      message_sid: result.sid,
      status: result.status,
    });
  } catch (error) {
    console.error('Send SMS error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get SMS history (sent + received) for a landlord
app.get('/api/sms/inbox/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's messages" });
    }

    const { data, error } = await supabase
      .from('sms_messages')
      .select('*')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, messages: data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// SMS quick-action templates (Rent Due Reminder, Late Payment Notice,
// Payment Received, etc.) -- shared across all landlords, not per-user, so
// no ownership check is needed here.
app.get('/api/sms/templates', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('sms_templates')
      .select('*')
      .order('template_name', { ascending: true });

    if (error) {
      return res.status(400).json({ error: error.message });
    }

    res.json({ success: true, templates: data || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Twilio calls this when a tenant replies by SMS. Configure it as this number's
// "A message comes in" webhook (Twilio Console -> Phone Numbers -> your number).
app.post('/api/webhooks/twilio/inbound', express.urlencoded({ extended: false }), async (req, res) => {
  try {
    // Twilio signs every webhook request with X-Twilio-Signature so we can
    // confirm it actually came from Twilio -- without this, anyone who finds
    // this URL could POST a fake "From"/"Body" and have it recorded as an
    // inbound tenant message.
    const twilioSignature = req.headers['x-twilio-signature'];
    const webhookUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
    const isValidTwilioRequest = twilio.validateRequest(
      process.env.TWILIO_AUTH_TOKEN,
      twilioSignature,
      webhookUrl,
      req.body
    );
    if (!isValidTwilioRequest) {
      console.error('Twilio inbound webhook: signature validation failed, rejecting request');
      return res.status(403).send('Forbidden');
    }

    const from = req.body.From;
    const body = req.body.Body || '';
    const messageSid = req.body.MessageSid;

    const { data: tenant } = await supabase
      .from('tenants')
      .select('*')
      .eq('phone', from)
      .maybeSingle();

    let userId = null;
    if (tenant) {
      const { data: property } = await supabase
        .from('properties')
        .select('user_id')
        .eq('id', tenant.property_id)
        .single();
      userId = property?.user_id || null;
    }

    await supabase.from('sms_messages').insert([{
      user_id: userId,
      to_phone: from,
      message: body,
      status: 'received',
      twilio_sid: messageSid,
      created_at: new Date(),
    }]);

    res.set('Content-Type', 'text/xml');
    res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  } catch (error) {
    console.error('Twilio inbound webhook error:', error);
    res.set('Content-Type', 'text/xml');
    res.status(500).send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
  }
});

// ============================================
// BILLING ROUTES
// ============================================

// Create a hosted Stripe Checkout session for the $150/mo plan with a 30-day trial.
// Card is collected now (required to auto-convert to the paid plan after the trial),
// but nothing is charged until the trial ends.
// Current plan tier + unit usage for a landlord -- drives the pricing
// page's "current plan" state and the upgrade prompt when a create/edit is
// blocked by the unit cap.
app.get('/api/billing/plan/:user_id', requireAuth, async (req, res) => {
  try {
    const { user_id } = req.params;
    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'This billing account does not belong to you' });
    }

    const { data: customer } = await supabase
      .from('customers')
      .select('plan_tier, subscription_status, cancel_at_period_end, current_period_end, trial_ends_at, referred_by, stripe_subscription_id')
      .eq('user_id', user_id)
      .single();

    const tierKey = await getPlanTierForUser(user_id);
    const tier = PLAN_TIERS[tierKey];
    const currentUnits = await getUnitUsageForUser(user_id);
    // A customer has plan_tier = Starter by default from registration, before
    // they have ever been through checkout -- subscription_status is only
    // ever set by the Stripe webhook, so its presence is what actually means
    // "this tier is active", not just "this is the fallback tier".
    const subscriptionStatus = customer ? customer.subscription_status : null;
    const hasSubscription = Boolean(subscriptionStatus);

    res.json({
      success: true,
      plan_tier: tierKey,
      plan_label: tier.label,
      max_units: tier.maxUnits === Infinity ? null : tier.maxUnits,
      current_units: currentUnits,
      subscription_status: subscriptionStatus,
      has_subscription: hasSubscription,
      cancel_at_period_end: customer ? Boolean(customer.cancel_at_period_end) : false,
      current_period_end: customer ? customer.current_period_end : null,
      trial_ends_at: customer ? customer.trial_ends_at : null,
      // 60 for a referred landlord's first checkout, otherwise 30 -- the
      // plan-picker and billing pages show whichever this says.
      trial_days: getTrialDaysForCustomer(customer),
      // Came through an affiliate partner and hasn't subscribed yet: gets
      // the founding deal at checkout even when the public spots are gone.
      founding_partner: Boolean(customer && !customer.stripe_subscription_id && await partners.codeForUser(user_id))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// A landlord's own referral code, shareable link, and how many signups it
// has brought in -- referred_count is everyone who registered with this
// code, rewarded_count is the subset whose first paid invoice has actually
// triggered the reward (see invoice.payment_succeeded below).
app.get('/api/referral/me', requireAuth, async (req, res) => {
  try {
    const { data: customer, error } = await supabase
      .from('customers')
      .select('referral_code')
      .eq('user_id', req.user.id)
      .single();

    if (error || !customer?.referral_code) {
      return res.status(404).json({ error: 'No referral code on this account yet' });
    }

    const { count: referredCount } = await supabase
      .from('customers')
      .select('user_id', { count: 'exact', head: true })
      .eq('referred_by', customer.referral_code);

    const { count: rewardedCount } = await supabase
      .from('customers')
      .select('user_id', { count: 'exact', head: true })
      .eq('referred_by', customer.referral_code)
      .eq('referral_reward_given', true);

    const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');

    res.json({
      success: true,
      referral_code: customer.referral_code,
      referral_link: `${frontendUrl}/register?ref=${customer.referral_code}`,
      referred_count: referredCount || 0,
      rewarded_count: rewardedCount || 0
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/create-checkout-session', requireAuth, async (req, res) => {
  try {
    // Identity comes from the verified session, never the request body --
    // otherwise anyone could start a trial checkout tagged with someone
    // else's user id.
    const userId = req.user.id;
    const email = req.user.email;

    const tierKey = PLAN_TIERS[req.body.tier] ? req.body.tier : null;
    if (!tierKey) {
      return res.status(400).json({ error: `tier is required and must be one of: ${Object.keys(PLAN_TIERS).join(', ')}` });
    }
    const tier = PLAN_TIERS[tierKey];
    const priceId = process.env[tier.priceEnvVar];
    if (!priceId) {
      return res.status(500).json({ error: `${tier.priceEnvVar} is not configured on the server` });
    }

    const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');

    // A referred landlord's first checkout gets the longer trial. If this
    // lookup fails for any reason, fall back to the standard trial rather
    // than blocking checkout over it.
    let trialDays = STANDARD_TRIAL_DAYS;
    try {
      const { data: checkoutCustomer } = await supabase
        .from('customers')
        .select('referred_by, stripe_subscription_id')
        .eq('user_id', userId)
        .maybeSingle();
      trialDays = getTrialDaysForCustomer(checkoutCustomer);
    } catch (lookupErr) {
      console.error('Trial length lookup failed, using the standard trial:', lookupErr.message);
    }

    // Founding-landlord offer (lib/founding.js): null when it doesn't apply.
    // Landlords from an affiliate partner always get it and don't use up one
    // of the public spots; everyone else gets it while spots remain.
    let foundingDiscount = null;
    let foundingKind = null;
    if (await partners.codeForUser(userId)) {
      foundingDiscount = await founding.partnerDiscountFor(userId);
      if (foundingDiscount) foundingKind = 'partner';
    }
    if (!foundingDiscount) {
      foundingDiscount = await founding.checkoutDiscountFor(userId);
      if (foundingDiscount) foundingKind = 'true';
    }
    const checkoutMeta = { user_id: userId, plan_tier: tierKey, ...(foundingKind ? { founding: foundingKind } : {}) };

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      payment_method_types: ['card'],
      customer_email: email,
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      subscription_data: {
        trial_period_days: trialDays,
        metadata: checkoutMeta,
      },
      metadata: checkoutMeta,
      ...(foundingDiscount ? { discounts: foundingDiscount } : {}),
      // Stripe Tax calculates and collects Quebec GST/QST (and any other
      // jurisdiction's tax) automatically based on the customer's billing
      // address -- which is why the address has to actually be collected
      // here (automatic_tax can't calculate anything without one). Prices
      // in STRIPE_PRICE_* must be configured as tax-exclusive in Stripe for
      // this to add tax on top rather than carve it out of the sticker
      // price, and Stripe Tax has to be turned on and registered for
      // Quebec/Canada in the Stripe dashboard -- this only enables it at
      // the API call level.
      automatic_tax: { enabled: true },
      billing_address_collection: 'required',
      success_url: `${frontendUrl}/payment?checkout=success`,
      cancel_url: `${frontendUrl}/payment?checkout=cancelled`,
    });

    res.json({ success: true, url: session.url, sessionId: session.id });
  } catch (error) {
    console.error('Create checkout session error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Switch an existing subscriber to a different tier (upgrade or downgrade).
// Unlike create-checkout-session, this modifies the existing Stripe
// subscription in place rather than starting a second one.
app.post('/api/billing/change-plan', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const tierKey = req.body.tier;

    if (!isValidTierKey(tierKey)) {
      return res.status(400).json({ error: `tier is required and must be one of: ${Object.keys(PLAN_TIERS).join(', ')}` });
    }

    const { data: customer } = await supabase
      .from('customers')
      .select('stripe_subscription_id, plan_tier')
      .eq('user_id', userId)
      .single();

    if (!customer?.stripe_subscription_id) {
      return res.status(400).json({ error: 'No active subscription found. Start a trial first.' });
    }

    if (customer.plan_tier === tierKey) {
      return res.status(400).json({ error: 'You are already on this plan' });
    }

    const tier = PLAN_TIERS[tierKey];
    const newPriceId = process.env[tier.priceEnvVar];
    if (!newPriceId) {
      return res.status(500).json({ error: `${tier.priceEnvVar} is not configured on the server` });
    }

    const subscription = await stripe.subscriptions.retrieve(customer.stripe_subscription_id);
    const itemId = subscription.items.data[0]?.id;
    if (!itemId) {
      return res.status(500).json({ error: 'Could not find subscription item to update' });
    }

    const updated = await stripe.subscriptions.update(customer.stripe_subscription_id, {
      items: [{ id: itemId, price: newPriceId }],
      proration_behavior: 'create_prorations',
      cancel_at_period_end: false,
    });

    const changePlanPeriodEnd = getSubscriptionPeriodEnd(updated);

    await supabase
      .from('customers')
      .update({
        plan_tier: tierKey,
        cancel_at_period_end: false,
        current_period_end: changePlanPeriodEnd
          ? new Date(changePlanPeriodEnd * 1000).toISOString()
          : null,
      })
      .eq('user_id', userId);

    return res.json({ success: true, plan_tier: tierKey });
  } catch (error) {
    console.error('Change plan error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Cancel at period end -- the landlord keeps full access until the date
// they already paid through, then the subscription actually ends (handled
// by the customer.subscription.deleted webhook below).
app.post('/api/billing/cancel', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    // Both optional -- a cancellation is never blocked on giving feedback.
    const { reason, feedback } = req.body || {};

    const { data: customer } = await supabase
      .from('customers')
      .select('stripe_subscription_id, email, name')
      .eq('user_id', userId)
      .single();

    if (!customer?.stripe_subscription_id) {
      return res.status(400).json({ error: 'No active subscription found' });
    }

    const updated = await stripe.subscriptions.update(customer.stripe_subscription_id, {
      cancel_at_period_end: true,
    });

    const cancelPeriodEnd = getSubscriptionPeriodEnd(updated);
    const periodEnd = cancelPeriodEnd
      ? new Date(cancelPeriodEnd * 1000).toISOString()
      : null;

    const { error: cancelUpdateError } = await supabase
      .from('customers')
      .update({
        cancel_at_period_end: true,
        current_period_end: periodEnd,
        cancellation_reason: reason || null,
        cancellation_feedback: feedback || null,
      })
      .eq('user_id', userId);
    if (cancelUpdateError) {
      // The Stripe cancellation above already succeeded -- never fail the
      // cancellation itself over the reason/feedback not saving. Log it so
      // it's visible (e.g. the cancellation_reason/cancellation_feedback
      // columns not existing yet shows up here, not as a silent no-op).
      console.error('Failed to save cancellation reason/feedback', cancelUpdateError);
    }

    // Best-effort heads-up to the owner so a cancellation (and why) doesn't
    // just sit quietly in the database until someone happens to look.
    if (process.env.OWNER_PHONE_NUMBER) {
      try {
        const who = customer.email || customer.name || userId;
        const reasonPart = reason ? ` Reason: ${reason}.` : '';
        const feedbackPart = feedback ? ` Feedback: "${feedback}"` : '';
        await sendSMS(
          process.env.OWNER_PHONE_NUMBER,
          `Praedium: ${who} is canceling their subscription.${reasonPart}${feedbackPart}`,
          userId
        );
      } catch (smsErr) {
        console.error('Failed to send cancellation SMS alert', smsErr);
      }
    }

    return res.json({ success: true, current_period_end: periodEnd });
  } catch (error) {
    console.error('Cancel subscription error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Undo a pending cancellation -- lets someone change their mind before
// their period actually ends.
app.post('/api/billing/resume', requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;

    const { data: customer } = await supabase
      .from('customers')
      .select('stripe_subscription_id')
      .eq('user_id', userId)
      .single();

    if (!customer?.stripe_subscription_id) {
      return res.status(400).json({ error: 'No active subscription found' });
    }

    await stripe.subscriptions.update(customer.stripe_subscription_id, {
      cancel_at_period_end: false,
    });

    await supabase
      .from('customers')
      .update({ cancel_at_period_end: false })
      .eq('user_id', userId);

    return res.json({ success: true });
  } catch (error) {
    console.error('Resume subscription error:', error);
    return res.status(500).json({ error: error.message });
  }
});



// Get billing history
app.get('/api/billing/invoices/:customer_id', requireAuth, async (req, res) => {
  try {
    const { customer_id } = req.params;

    const { data: customer } = await supabase
      .from('customers')
      .select('stripe_customer_id, user_id')
      .eq('id', customer_id)
      .single();

    if (!customer?.stripe_customer_id) {
      return res.status(400).json({ error: 'No billing account found' });
    }

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (customer.user_id !== req.user.id && !isAdmin) {
      return res.status(403).json({ error: 'This billing account does not belong to you' });
    }

    const invoices = await stripe.invoices.list({
      customer: customer.stripe_customer_id
    });

    res.json({ success: true, invoices: invoices.data });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Webhook for Stripe events
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const sig = req.headers['stripe-signature'];
    const event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const userId = session.metadata && session.metadata.user_id;

      if (userId && session.mode === 'subscription') {
        const planTier = (session.metadata && session.metadata.plan_tier) || DEFAULT_PLAN_TIER;

        // The checkout session itself doesn't carry the trial end date or
        // the actual billed price -- fetch the subscription Stripe just
        // created to get both, so the trial-ending-reminder cron below
        // knows when to fire, and the confirmation email below can quote
        // the real price straight from Stripe instead of a hardcoded
        // number that could drift out of sync with PLAN_TIERS (no
        // separate webhook subscription needed either way:
        // checkout.session.completed, invoice.payment_succeeded/failed,
        // and customer.subscription.updated/deleted are the only events
        // this app asks Stripe for).
        let stripeTrialEnd = null;
        let monthlyPriceDisplay = null;
        try {
          const subscription = await stripe.subscriptions.retrieve(session.subscription);
          stripeTrialEnd = subscription.trial_end
            ? new Date(subscription.trial_end * 1000).toISOString()
            : null;
          const price = subscription.items?.data?.[0]?.price;
          if (price?.unit_amount != null) {
            monthlyPriceDisplay = (price.unit_amount / 100).toLocaleString('en-US', {
              style: 'currency',
              currency: (price.currency || 'usd').toUpperCase(),
            });
          }
        } catch (subErr) {
          console.error('checkout.session.completed: failed to fetch subscription for trial_end', subErr.message);
        }

        const { data: updatedCustomer } = await supabase
          .from('customers')
          .update({
            stripe_customer_id: session.customer,
            stripe_subscription_id: session.subscription,
            subscription_status: 'trialing',
            plan_tier: planTier,
            stripe_trial_end: stripeTrialEnd,
            trial_ending_reminder_sent: false,
          })
          .eq('user_id', userId)
          .select('email, name, preferred_language')
          .single();

        if (session.metadata && session.metadata.founding === 'true') {
          await founding.markMember(userId);
        }

        // Best-effort, same pattern as the trial-ending/deletion emails --
        // a failure here must never fail the webhook ack back to Stripe
        // (which would just cause Stripe to retry the whole event).
        if (updatedCustomer?.email) {
          try {
            const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');
            const firstName = (updatedCustomer.name || '').split(' ')[0] || '';
            const planLabel = PLAN_TIERS[planTier] ? PLAN_TIERS[planTier].label : planTier;
            const trialEndDate = stripeTrialEnd
              ? new Date(stripeTrialEnd).toLocaleDateString(updatedCustomer.preferred_language === 'fr' ? 'fr-CA' : 'en-US', { month: 'long', day: 'numeric', year: 'numeric' })
              : (updatedCustomer.preferred_language === 'fr' ? 'la fin de votre essai' : 'the end of your trial');
            const { subject, html } = buildSubscriptionConfirmedEmail(updatedCustomer.preferred_language, {
              firstName,
              planLabel,
              trialEndDate,
              monthlyPriceDisplay: monthlyPriceDisplay || '',
              dashboardUrl: frontendUrl,
            });
            await sendEmail(updatedCustomer.email, subject, html);
          } catch (emailErr) {
            console.error('Failed to send subscription-confirmed email', emailErr);
          }
        }
      } else {
        console.error('checkout.session.completed missing user_id metadata or not a subscription', session.id);
      }
    }

    if (event.type === 'invoice.payment_succeeded') {
      const invoice = event.data.object;
      // Founding offer: removes the 50% coupon after 3 paid months.
      await founding.afterInvoicePaid(invoice);
      // Supabase/PostgREST treats .eq(col, null) as "col IS NULL", not as
      // a literal (never-matching) comparison -- so if invoice.customer
      // were ever missing, this would silently flip EVERY customer row
      // that doesn't have a stripe_customer_id yet (i.e. every signup who
      // has never been through checkout) to subscription_status: 'active',
      // letting them straight past the /subscribe gate with no card on
      // file. Stripe always sets `customer` on a real invoice, but a
      // malformed/sample event must never be allowed to mass-update rows.
      if (invoice.customer) {
        const { data: paidCustomer } = await supabase
          .from('customers')
          .update({ subscription_status: 'active' })
          .eq('stripe_customer_id', invoice.customer)
          .select('user_id, referred_by, referral_reward_given, referral_reward_status')
          .single();

        // Referral reward: decided once, the first time a referred
        // customer actually pays money. amount_paid > 0 matters: Stripe can
        // report the $0 invoice created at the start of a trial as paid,
        // and that must never count as the friend's first paid month.
        // Gated on referral_reward_status so a Stripe retry of this webhook
        // can never pay out twice; the idempotency key below covers a retry
        // that lands between the credit and the database update.
        const alreadyDecided = paidCustomer?.referral_reward_given || paidCustomer?.referral_reward_status;
        if (paidCustomer?.referred_by && !alreadyDecided && invoice.amount_paid > 0) {
          try {
            const { data: referrer } = await supabase
              .from('customers')
              .select('user_id, stripe_customer_id, stripe_subscription_id, referral_code')
              .eq('referral_code', paidCustomer.referred_by)
              .single();

            let outcome = 'skipped_no_subscription';

            if (referrer?.stripe_customer_id && referrer?.stripe_subscription_id) {
              // Cap: at most REFERRAL_MAX_FREE_MONTHS free months per referrer.
              const { count: creditedSoFar } = await supabase
                .from('customers')
                .select('user_id', { count: 'exact', head: true })
                .eq('referred_by', referrer.referral_code)
                .eq('referral_reward_given', true);

              // Same card on both accounts = almost certainly one person
              // with two accounts. Compared by Stripe's card fingerprint,
              // which is identical for the same physical card.
              const cardFingerprints = async (customerId) => {
                const list = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 20 });
                return new Set(list.data.map(pm => pm.card && pm.card.fingerprint).filter(Boolean));
              };
              const [friendCards, referrerCards] = await Promise.all([
                cardFingerprints(invoice.customer),
                cardFingerprints(referrer.stripe_customer_id),
              ]);
              const sharesCard = [...friendCards].some(fp => referrerCards.has(fp));

              if ((creditedSoFar || 0) >= REFERRAL_MAX_FREE_MONTHS) {
                outcome = 'capped';
              } else if (sharesCard) {
                outcome = 'blocked_same_card';
              } else {
                const referrerSub = await stripe.subscriptions.retrieve(referrer.stripe_subscription_id);
                const referrerPrice = referrerSub.items?.data?.[0]?.price;
                if (referrerPrice?.unit_amount != null) {
                  // A negative balance transaction is a credit -- it comes
                  // off the referrer's next invoice automatically.
                  await stripe.customers.createBalanceTransaction(
                    referrer.stripe_customer_id,
                    {
                      amount: -referrerPrice.unit_amount,
                      currency: referrerPrice.currency,
                      description: 'Referral reward: one free month for referring a new Praedium customer',
                    },
                    { idempotencyKey: `referral-reward-${invoice.customer}` }
                  );
                  outcome = 'credited';
                }
              }
            }

            await supabase
              .from('customers')
              .update({
                referral_reward_given: outcome === 'credited',
                referral_reward_status: outcome
              })
              .eq('stripe_customer_id', invoice.customer);
          } catch (referralErr) {
            // Never let a referral-reward hiccup fail the webhook ack back
            // to Stripe -- that would just make Stripe retry the whole
            // event, including the subscription_status update above.
            console.error('Referral reward failed for invoice', invoice.id, referralErr);
          }
        }
      } else {
        console.error('invoice.payment_succeeded: missing invoice.customer, skipping update to avoid matching every NULL stripe_customer_id row', invoice.id);
      }
      // Affiliate partner: the first paid invoice earns the partner's bounty
      // (lib/partners.js). Runs last and never fails the webhook.
      await partners.afterInvoicePaid(invoice);
    }

    if (event.type === 'invoice.payment_failed') {
      const invoice = event.data.object;
      // Same guard as invoice.payment_succeeded above -- never let a
      // missing invoice.customer turn into an .eq(col, null) update, which
      // PostgREST/Supabase matches against every row where the column IS
      // NULL rather than matching nothing.
      let customerRow = null;
      if (invoice.customer) {
        const { data } = await supabase
          .from('customers')
          .update({ subscription_status: 'past_due' })
          .eq('stripe_customer_id', invoice.customer)
          .select('user_id, email, phone, name')
          .single();
        customerRow = data;
      } else {
        console.error('invoice.payment_failed: missing invoice.customer, skipping update', invoice.id);
      }

      const amount = ((invoice.amount_due || 0) / 100).toFixed(2);

      // Proactive alert so a failed payment doesn't just sit quietly on the
      // admin dashboard until someone happens to look. Wrapped in its own
      // try/catch -- an SMS failure here should never break the webhook ack
      // back to Stripe (which would otherwise just retry and re-fail).
      if (process.env.OWNER_PHONE_NUMBER) {
        try {
          const who = customerRow?.email || invoice.customer_email || invoice.customer;
          await sendSMS(
            process.env.OWNER_PHONE_NUMBER,
            `Praedium billing alert: payment failed for ${who} ($${amount}). Subscription is now past_due.`,
            customerRow?.user_id || null
          );
        } catch (smsErr) {
          console.error('Failed to send past_due SMS alert', smsErr);
        }
      }

      // Also let the customer themselves know -- otherwise the only way
      // they'd find out is by noticing a feature stopped working.
      if (customerRow?.phone) {
        try {
          const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');
          const firstName = (customerRow.name || '').split(' ')[0] || 'there';
          await sendSMS(
            customerRow.phone,
            withSmsFooter(`Hi ${firstName}, your Praedium payment of $${amount} didn't go through. Please update your payment method at ${frontendUrl}/payment to keep your account active.`),
            customerRow.user_id || null
          );
        } catch (smsErr) {
          console.error('Failed to send past_due SMS to customer', smsErr);
        }
      }
    }
    if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object;

      const updates = {
        subscription_status: event.type === 'customer.subscription.deleted' ? 'canceled' : subscription.status,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        current_period_end: getSubscriptionPeriodEnd(subscription)
          ? new Date(getSubscriptionPeriodEnd(subscription) * 1000).toISOString()
          : null,
        // Keep the trial-ending-reminder cron's view of the trial end date
        // current too -- Stripe can shift it (e.g. a manual trial
        // extension in the dashboard), and it's cleared once the
        // subscription leaves trialing so a stale date never lingers.
        stripe_trial_end: subscription.trial_end
          ? new Date(subscription.trial_end * 1000).toISOString()
          : null,
      };

      // Keep plan_tier in sync in case the plan was changed directly in the
      // Stripe dashboard rather than through /api/billing/change-plan.
      const priceId = subscription.items?.data?.[0]?.price?.id;
      if (priceId) {
        const matchedTierKey = Object.keys(PLAN_TIERS).find(
          (key) => process.env[PLAN_TIERS[key].priceEnvVar] === priceId
        );
        if (matchedTierKey) updates.plan_tier = matchedTierKey;
      }

      // Same guard again -- an .eq(col, null) would match every customer
      // row with no stripe_subscription_id yet (every never-subscribed
      // signup) instead of matching nothing.
      if (subscription.id) {
        await supabase
          .from('customers')
          .update(updates)
          .eq('stripe_subscription_id', subscription.id);
      } else {
        console.error('customer.subscription.updated/deleted: missing subscription.id, skipping update');
      }
    }
    res.json({ received: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// HELPER FUNCTIONS
// ============================================

// Claude's response "content" is an array of blocks, and not every block is
// guaranteed to be plain text (e.g. a leading block of a different type) --
// blindly reading content[0].text can silently come back undefined, which
// then gets sent to Twilio as an empty message body and rejected (error
// 21602 "Message body is required") with no useful trace back to the real
// cause. Pull out the first actual text block instead, and surface a clear
// error if the model didn't return one so it shows up plainly in the logs.
function extractClaudeText(response) {
  const textBlock = (response.content || []).find((block) => block.type === 'text' && block.text);
  if (!textBlock) {
    throw new Error(`Claude returned no usable text content (stop_reason: ${response.stop_reason})`);
  }
  return textBlock.text;
}

// CASL requires every commercial electronic message to identify the sender
// and offer a way to opt out. Twilio auto-blocks future delivery to anyone
// who replies STOP/CANCEL/UNSUBSCRIBE (Advanced Opt-Out), but that only
// protects people who were actually told it's available -- so every
// outbound, tenant/landlord-facing SMS gets this appended.
const SMS_FOOTER = ' - Praedium. Reply STOP to opt out.';
const SMS_FOOTER_FR = ' - Praedium. Répondez STOP pour vous désabonner.';
function withSmsFooter(message, lang) {
  if (!message) return message;
  return message.includes('STOP') ? message : `${message}${lang === 'fr' ? SMS_FOOTER_FR : SMS_FOOTER}`;
}

async function generateWelcomeMessage(tenantName, propertyAddress, unitLabel, lang) {
  const fr = lang === 'fr';
  const message = await anthropic.messages.create({
    model: 'claude-opus-5',
    // claude-opus-5 reasons adaptively by default, and that reasoning counts
    // against max_tokens -- for a short, simple task like a one-sentence SMS
    // it can burn the whole budget thinking and leave nothing for the actual
    // text (stop_reason: "max_tokens" with no usable content). "low" effort
    // keeps it from over-thinking a trivial prompt, and 1024 leaves headroom
    // even if it reasons a little anyway.
    max_tokens: 1024,
    output_config: { effort: 'low' },
    messages: [
      {
        role: 'user',
        content: `Write a brief, friendly SMS welcome message (under 160 characters) to a new tenant whose lease was just created. Tenant name: ${tenantName}. Property: ${propertyAddress || 'their new home'}${unitLabel ? `, unit ${unitLabel}` : ''}. Be warm and professional, and mention they can submit maintenance requests and will get rent reminders through the tenant portal.${fr ? ' Write it in Quebec French (use "logement", "locataire", "portail locataire").' : ''} Reply with the message text only.`
      }
    ]
  });

  return withSmsFooter(extractClaudeText(message).trim(), lang);
}

async function generateLandlordWelcomeMessage(landlordName) {
  const message = await anthropic.messages.create({
    model: 'claude-opus-5',
    max_tokens: 1024,
    output_config: { effort: 'low' },
    messages: [
      {
        role: 'user',
        content: `Write a brief, friendly SMS welcome message (under 160 characters) to a new landlord who just signed up for Praedium, a rental property management app. Landlord name: ${landlordName}. Be warm and professional, and mention they can start by adding their first property.`
      }
    ]
  });

  return withSmsFooter(extractClaudeText(message));
}

async function generatePaymentConfirmationMessage(tenantName, amountText, lang = 'en') {
  const message = await anthropic.messages.create({
    model: 'claude-opus-5',
    // claude-opus-5 reasons adaptively by default, and that reasoning counts
    // against max_tokens -- for a short, simple task like a one-sentence SMS
    // it can burn the whole budget thinking and leave nothing for the actual
    // text (stop_reason: "max_tokens" with no usable content). "low" effort
    // keeps it from over-thinking a trivial prompt, and 1024 leaves headroom
    // even if it reasons a little anyway.
    max_tokens: 1024,
    output_config: { effort: 'low' },
    messages: [
      {
        role: 'user',
        content: `Write a brief, friendly SMS confirmation message (under 160 characters) confirming a rent payment. Tenant name: ${tenantName}. Amount: ${amountText}. Write it in ${lang === 'fr' ? 'Canadian French' : 'English'}. Be warm and professional. Reply with the message only.`
      }
    ]
  });

  return withSmsFooter(extractClaudeText(message).trim(), lang);
}

// Twilio requires E.164 format (+1XXXXXXXXXX) for the "to" number. The
// tenant/property forms just take whatever digits someone types, so a plain
// 10-digit North American number (the common case for Canadian/US phones)
// needs "+1" added, or it's silently rejected by Twilio. If it's already
// E.164 (starts with "+") or doesn't match a recognizable NANP shape, it's
// passed through unchanged and Twilio will raise its own clear error.
function toE164(phone) {
  if (!phone) return phone;
  const trimmed = String(phone).trim();
  if (trimmed.startsWith('+')) return trimmed;
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return trimmed;
}

async function sendSMS(phone, message, user_id) {
  if (!message || !String(message).trim()) {
    throw new Error('sendSMS called with an empty message body -- refusing to call Twilio');
  }
  try {
    const toPhone = toE164(phone);
    const result = await twilioClient.messages.create({
      body: message,
      from: process.env.TWILIO_PHONE_NUMBER,
      to: toPhone
    });

    await supabase
      .from('sms_messages')
      .insert([
        {
          user_id,
          to_phone: toPhone,
          message,
          status: result.status,
          twilio_sid: result.sid,
          created_at: new Date()
        }
      ]);

    return result;
  } catch (error) {
    console.error('SMS error:', error);
    throw error;
  }
}

// Best-effort transactional email. Mirrors sendSMS's error handling: logs
// and re-throws so a caller can catch it without the whole request failing
// just because an email didn't go out.
async function sendEmail(to, subject, html, attachments, options = {}) {
  if (!resendClient) {
    console.error('sendEmail called but RESEND_API_KEY is not set -- email not sent:', subject);
    return null;
  }
  try {
    const result = await resendClient.emails.send({
      from: MAIL_FROM,
      to,
      subject,
      html: brandEmailHtml(html),
      ...(attachments && attachments.length ? { attachments } : {}),
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    });
    return result;
  } catch (error) {
    console.error('Email error:', error);
    throw error;
  }
}

// Account-deletion-request email: tells the account holder a deletion was
// requested and gives them a one-click link to cancel it within the grace
// period. Bilingual based on the customer's own preferred_language
// (defaults to English).
function buildDeletionRequestEmail(language, cancelUrl, graceDays) {
  if (language === 'fr') {
    return {
      subject: 'Suppression de compte demandee - Praedium',
      html: `
        <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
          <h2>Suppression de compte demandee</h2>
          <p>Une demande de suppression a ete faite pour votre compte Praedium.</p>
          <p>Si c'est vous qui avez fait cette demande et que vous voulez continuer, aucune action n'est requise -- votre compte sera traite apres la periode de grace de ${graceDays} jours.</p>
          <p><strong>Si vous n'avez pas fait cette demande, ou si vous avez change d'idee</strong>, vous pouvez l'annuler en cliquant ci-dessous dans les ${graceDays} prochains jours :</p>
          <p style="text-align: center; margin: 24px 0;">
            <a href="${cancelUrl}" style="background:#1f2937; color:white; padding:12px 24px; border-radius:8px; text-decoration:none; display:inline-block;">Annuler la suppression</a>
          </p>
          <p style="color:#666; font-size: 13px;">Ce lien expire dans ${graceDays} jours. Si vous avez des questions, repondez simplement a ce courriel.</p>
        </div>
      `
    };
  }
  return {
    subject: 'Account deletion requested - Praedium',
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
        <h2>Account deletion requested</h2>
        <p>A deletion request was made for your Praedium account.</p>
        <p>If this was you and you'd like to proceed, no action is needed -- your account will be processed after the ${graceDays}-day grace period.</p>
        <p><strong>If you didn't request this, or changed your mind</strong>, you can cancel it below within the next ${graceDays} days:</p>
        <p style="text-align: center; margin: 24px 0;">
          <a href="${cancelUrl}" style="background:#1f2937; color:white; padding:12px 24px; border-radius:8px; text-decoration:none; display:inline-block;">Cancel deletion</a>
        </p>
        <p style="color:#666; font-size: 13px;">This link expires in ${graceDays} days. If you have questions, just reply to this email.</p>
      </div>
    `
  };
}

function buildDeletionCancelledEmail(language) {
  if (language === 'fr') {
    return {
      subject: 'Suppression de compte annulee - Praedium',
      html: `<div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;"><h2>Suppression annulee</h2><p>Votre demande de suppression de compte a bien ete annulee. Votre compte et vos donnees restent actifs, sans aucun changement.</p></div>`
    };
  }
  return {
    subject: 'Account deletion cancelled - Praedium',
    html: `<div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;"><h2>Deletion cancelled</h2><p>Your account deletion request has been cancelled. Your account and data remain active, with no changes made.</p></div>`
  };
}

// Trial-ending-reminder email: tells the account holder their 30-day
// Stripe trial is about to end and their card will be charged
// automatically, with enough notice to cancel first if they don't want
// that. Bilingual based on the customer's own preferred_language, same
// pattern as the account-deletion emails above.
function buildTrialEndingEmail(language, daysLeft, planLabel, monthlyPrice) {
  const priceDisplay = monthlyPrice ? `$${monthlyPrice.toFixed(2)}` : null;
  if (language === 'fr') {
    const priceLine = priceDisplay ? ` de ${priceDisplay}` : '';
    return {
      subject: `Votre essai Praedium se termine dans ${daysLeft} jour${daysLeft > 1 ? 's' : ''}`,
      html: `
        <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
          <h2>Votre essai gratuit se termine bientot</h2>
          <p>Votre essai gratuit du forfait <strong>${planLabel}</strong> se termine dans ${daysLeft} jour${daysLeft > 1 ? 's' : ''}.</p>
          <p>Aucune action n'est requise pour continuer -- votre carte sera automatiquement facturee${priceLine}/mois a la fin de l'essai.</p>
          <p>Si vous souhaitez annuler avant la facturation, vous pouvez le faire a tout moment depuis la page Facturation de votre compte.</p>
          <p style="color:#666; font-size: 13px;">Si vous avez des questions, repondez simplement a ce courriel.</p>
        </div>
      `
    };
  }
  const priceLine = priceDisplay ? ` ${priceDisplay}/month` : '';
  return {
    subject: `Your Praedium trial ends in ${daysLeft} day${daysLeft > 1 ? 's' : ''}`,
    html: `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
        <h2>Your free trial is ending soon</h2>
        <p>Your free trial of the <strong>${planLabel}</strong> plan ends in ${daysLeft} day${daysLeft > 1 ? 's' : ''}.</p>
        <p>No action is needed to continue -- your card will be automatically charged${priceLine} once the trial ends.</p>
        <p>If you'd like to cancel before being charged, you can do that anytime from your account's Billing page.</p>
        <p style="color:#666; font-size: 13px;">If you have questions, just reply to this email.</p>
      </div>
    `
  };
}

// Subscription-confirmed email: fires once from the checkout.session.
// completed webhook, right after Stripe hands back a real subscription.
// Visually this matches the branded Supabase auth emails (confirm-signup,
// tenant invite, password reset) rather than the plainer sans-serif
// deletion/trial-ending emails above -- same dark header/footer bands,
// gold gradient CTA button and logo lockup, since this is the first thing
// a brand-new paying... well, not-yet-paying-for-30-days landlord sees
// after checkout, and it should look like the rest of the product.
// EMAIL_LOGO_URL comes from lib/emailBrand.js (shared with the branded header).
const EMAIL_FONT = "'Public Sans',Helvetica,Arial,sans-serif";

function buildSubscriptionConfirmedEmail(language, { firstName, planLabel, trialEndDate, monthlyPriceDisplay, dashboardUrl }) {
  const isFr = language === 'fr';
  const greetingName = firstName || (isFr ? 'bonjour' : 'there');

  const subject = isFr
    ? `Votre abonnement ${planLabel} est confirme - Praedium`
    : `Your ${planLabel} subscription is confirmed - Praedium`;

  const eyebrow = isFr ? 'Abonnement confirme' : 'Subscription confirmed';
  const heading = isFr ? `Bienvenue, ${greetingName}!` : `You're all set, ${greetingName}!`;
  const body = isFr
    ? `Votre forfait <strong>${planLabel}</strong> est maintenant actif. Votre premier mois est gratuit &mdash; aucuns frais avant le <strong>${trialEndDate}</strong>, puis ${monthlyPriceDisplay}/mois par la suite. Annulez a tout moment avant cette date depuis la page Facturation pour ne rien payer.`
    : `Your <strong>${planLabel}</strong> plan is now active. Your first month is free &mdash; nothing is charged until <strong>${trialEndDate}</strong>, then ${monthlyPriceDisplay}/month after that. Cancel anytime before then from the Billing page and you won't be charged.`;
  const ctaLabel = isFr ? 'Aller a mon tableau de bord' : 'Go to my dashboard';
  const footerNote = isFr
    ? 'Vous pouvez gerer ou annuler votre abonnement a tout moment depuis la page Facturation de votre compte.'
    : 'You can manage or cancel your subscription anytime from your account\'s Billing page.';

  const html = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f7f2e4;">
  <tr>
    <td align="center" style="background-color:#070707;padding:30px 16px;">
      <img src="${EMAIL_LOGO_URL}" width="128" height="128" alt="Praedium" style="display:block;">
    </td>
  </tr>
</table>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f7f2e4;">
  <tr>
    <td align="center" style="padding:0 16px 0 16px;">
      <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;">
        <tr>
          <td style="padding:40px 40px 0 40px;" align="center">
            <div style="display:inline-block;padding:5px 14px;border-radius:999px;background-color:#f6ead0;font-family:${EMAIL_FONT};font-size:11px;font-weight:700;letter-spacing:1.3px;color:#9c6b1d;text-transform:uppercase;">
              ${eyebrow}
            </div>
          </td>
        </tr>
        <tr>
          <td style="padding:16px 40px 0 40px;text-align:center;">
            <h1 style="margin:0;font-family:${EMAIL_FONT};font-size:25px;line-height:1.3;color:#231c12;font-weight:800;">
              ${heading}
            </h1>
          </td>
        </tr>
        <tr>
          <td style="padding:14px 40px 0 40px;text-align:center;">
            <p style="margin:0;font-family:${EMAIL_FONT};font-size:15px;line-height:1.6;color:#70644c;">
              ${body}
            </p>
          </td>
        </tr>
        <tr>
          <td style="padding:26px 40px 0 40px;" align="center">
            <table role="presentation" cellpadding="0" cellspacing="0">
              <tr>
                <td style="border-radius:11px;background-color:#ad7a2b;background-image:linear-gradient(135deg,#e8bb54 0%,#ad7a2b 100%);border-bottom:3px solid #7a5415;">
                  <a href="${dashboardUrl}" target="_blank" style="display:inline-block;padding:15px 38px;font-family:${EMAIL_FONT};font-size:15px;font-weight:700;color:#2b1c08;text-decoration:none;border-radius:11px;letter-spacing:0.2px;">
                    ${ctaLabel}
                  </a>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="padding:22px 40px 28px 40px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f6ead0;border-radius:10px;">
              <tr>
                <td style="padding:16px 20px;font-family:${EMAIL_FONT};font-size:13px;line-height:1.6;color:#6b4e13;">
                  ${footerNote}
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <tr><td style="padding-top:34px;line-height:1px;font-size:1px;">&nbsp;</td></tr>
      </table>
    </td>
  </tr>
</table>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
  <tr>
    <td align="center" style="background-color:#070707;padding:26px 40px 30px 40px;">
      <p style="margin:0;font-family:${EMAIL_FONT};font-size:12px;line-height:1.6;color:#8a795c;text-align:center;">
        ${isFr ? 'Des questions? Repondez simplement a ce courriel.' : 'Questions? Just reply to this email.'}
      </p>
      <p style="margin:10px 0 0 0;font-family:${EMAIL_FONT};font-size:11.5px;color:#5e5240;text-align:center;">
        Praedium &middot; Quebec &middot; praedium.pro
      </p>
    </td>
  </tr>
</table>
`;

  return { subject, html };
}

// Rent receipt helpers (number, money, email) live in lib/receipts.js.
async function getLandlordSignature(userId) {
  try {
    const { data } = await supabase.from('customers').select('signature_png').eq('user_id', userId).single();
    return (data && isPngDataUrl(data.signature_png)) ? data.signature_png : null;
  } catch (_) {
    return null;
  }
}

async function getLandlordDisplayName(userId) {
  try {
    const { data } = await supabase.from('customers').select('name, email').eq('user_id', userId).single();
    return (data && (data.name || data.email)) || null;
  } catch (_) {
    return null;
  }
}


// ============================================
// AUTOMATED RENT REMINDERS
// ============================================
// Runs once a day. A tenant's rent due day is their rent_due_day, or failing
// that the day-of-month of their lease_start_date (clamped to the current month's length -- a
// lease that started on the 31st falls back to the 28th/30th in short
// months). Sends a reminder 3 days before rent is due and a late notice 2
// days after, but only when no 'paid' payment has been recorded yet this
// calendar month, so a tenant who already paid is never texted twice.
// Set ENABLE_RENT_REMINDERS=false in the environment to turn this off
// without a code change.
const RENT_REMINDERS_ENABLED = process.env.ENABLE_RENT_REMINDERS !== 'false';

function clampDueDay(dueDay, year, month) {
  const lastDayOfMonth = new Date(year, month + 1, 0).getDate();
  return Math.min(dueDay, lastDayOfMonth);
}

async function sendDueRentReminders() {
  if (!RENT_REMINDERS_ENABLED) return;
  try {
    const { data: tenants, error } = await supabase
      .from('tenants')
      .select('id, name, phone, rent_amount, lease_start_date, rent_due_day, property_id, preferred_language')
      .or('rent_due_day.not.is.null,lease_start_date.not.is.null')
      .not('phone', 'is', null);
    if (error) {
      console.error('Rent reminder fetch failed:', error.message);
      return;
    }

    const today = new Date();
    const year = today.getFullYear();
    const month = today.getMonth();
    const todayDateOnly = new Date(year, month, today.getDate());

    // First pass is pure in-memory date math -- figure out which tenants are
    // actually due/late today before touching the database at all.
    const candidates = [];
    for (const tenant of tenants || []) {
      if (!tenant.rent_amount) continue;

      // The tenant's own rent due day; if it was never set, the day their
      // lease started (read from "YYYY-MM-DD" directly, since new Date(...)
      // is midnight UTC and can land on the previous day).
      const dueDay = toRentDueDay(tenant.rent_due_day) ?? dayFromDateString(tenant.lease_start_date);
      if (!dueDay) continue;
      const thisMonthDueDate = new Date(year, month, clampDueDay(dueDay, year, month));
      const diffDays = Math.round((todayDateOnly - thisMonthDueDate) / 86400000);

      const isUpcoming = diffDays === -3;
      const isLate = diffDays === 2;
      if (!isUpcoming && !isLate) continue;

      candidates.push({ tenant, isUpcoming });
    }
    if (!candidates.length) return;

    // Batch-fetch this month's paid payments for just the candidate tenants
    // in one query, instead of one query per tenant.
    const candidateTenantIds = candidates.map(c => c.tenant.id);
    const startOfMonth = new Date(year, month, 1).toISOString();
    const { data: paidData, error: paidError } = await supabase
      .from('payments')
      .select('tenant_id')
      .in('tenant_id', candidateTenantIds)
      .eq('status', 'paid')
      .gte('payment_date', startOfMonth);
    if (paidError) {
      // Fail open toward sending the reminder rather than silently skipping
      // it -- paidTenantIds just stays empty below.
      console.error('Rent reminder payment check failed:', paidError.message);
    }
    const paidTenantIds = new Set((paidData || []).map(p => p.tenant_id));

    // Batch-fetch the owning user_id for every referenced property in one
    // query, instead of one query per tenant.
    const propertyIds = [...new Set(candidates.map(c => c.tenant.property_id).filter(Boolean))];
    const ownerByPropertyId = {};
    if (propertyIds.length) {
      const { data: propsData, error: propsError } = await supabase
        .from('properties')
        .select('id, user_id')
        .in('id', propertyIds);
      if (propsError) {
        console.error('Rent reminder property lookup failed:', propsError.message);
      }
      (propsData || []).forEach(p => { ownerByPropertyId[p.id] = p.user_id; });
    }

    for (const { tenant, isUpcoming } of candidates) {
      if (paidTenantIds.has(tenant.id)) continue;

      const lang = tenant.preferred_language === 'fr' ? 'fr' : 'en';
      const rentText = formatCentsCAD(tenant.rent_amount || 0, lang);
      const message = withSmsFooter(lang === 'fr'
        ? (isUpcoming
          ? `Bonjour ${tenant.name}, petit rappel : votre loyer de ${rentText} est dû dans 3 jours.`
          : `Bonjour ${tenant.name}, votre loyer de ${rentText} était dû il y a quelques jours. Merci de faire le paiement dès que possible.`)
        : (isUpcoming
          ? `Hi ${tenant.name}, friendly reminder that your rent of ${rentText} is due in 3 days.`
          : `Hi ${tenant.name}, your rent of ${rentText} was due a couple days ago. Please arrange payment as soon as you can.`), lang);

      try {
        const ownerId = ownerByPropertyId[tenant.property_id] || null;
        await sendSMS(tenant.phone, message, ownerId);
      } catch (smsError) {
        console.error(`Rent reminder SMS to tenant ${tenant.id} failed:`, smsError.message);
      }
    }
  } catch (err) {
    console.error('sendDueRentReminders failed:', err.message);
  }
}

if (RENT_REMINDERS_ENABLED) {
  cron.schedule('0 9 * * *', sendDueRentReminders);
}

// ============================================
// DASHBOARD ROUTES
// ============================================

app.get('/api/dashboard/:user_id', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { user_id } = req.params;

    const isAdmin = ADMIN_EMAILS.includes((req.user.email || '').toLowerCase());
    if (req.user.id !== user_id && !isAdmin) {
      return res.status(403).json({ error: "Cannot view another user's dashboard" });
    }

    const { data: properties } = await supabase
      .from('properties')
      .select('*')
      .eq('user_id', user_id);

    const propertyIds = properties.map(p => p.id);

    const { data: tenants } = await supabase
      .from('tenants')
      .select('*')
      .in('property_id', propertyIds.length ? propertyIds : ['00000000-0000-0000-0000-000000000000']);

    const tenantIds = tenants.map(t => t.id);
    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

    // Only this landlord's own tenants' payments -- previously this summed every
    // landlord's payments for the month, inflating everyone's "collected" total.
    let payments = [];
    if (tenantIds.length) {
      const { data } = await supabase
        .from('payments')
        .select('*')
        .in('tenant_id', tenantIds)
        .gte('created_at', startOfMonth.toISOString());
      payments = data || [];
    }

    // Rent lives on the tenant/lease now, not the property -- a duplex or
    // triplex has one rent per unit, not one for the whole building.
    // rent_amount and payment amounts are both stored in cents.
    const totalExpected = tenants.reduce((sum, t) => sum + (t.rent_amount || 0), 0);
    const totalCollected = payments
      .filter(p => p.status === 'paid')
      .reduce((sum, p) => sum + (p.amount || 0), 0);

    // Per-tenant collected/pending, so each unit shows its own status.
    const collectedByTenant = {};
    payments
      .filter(p => p.status === 'paid')
      .forEach(p => {
        collectedByTenant[p.tenant_id] = (collectedByTenant[p.tenant_id] || 0) + (p.amount || 0);
      });

    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    const today = new Date();

    const tenantsWithStatus = tenants.map(t => {
      const collected = collectedByTenant[t.id] || 0;
      const expected = t.rent_amount || 0;
      const pending = Math.max(expected - collected, 0);
      const daysUntilLeaseEnd = t.lease_end_date
        ? Math.ceil((new Date(t.lease_end_date) - today) / MS_PER_DAY)
        : null;
      // Use the same TAL notice-window math as the Lease Renewals page
      // (3-6 months out for a standard-term lease, 1-2 months for a
      // shorter fixed term or a month-to-month tenant's planned change
      // date) instead of a flat "within 90 days" guess, which flags
      // shorter leases too early and misses month-to-month tenants
      // entirely.
      const renewalWindow = computeRenewalWindow(t);
      return {
        ...t,
        collected_this_month: collected,
        pending_amount: pending,
        status: pending > 0 ? 'pending' : 'paid',
        renewal_soon: !!renewalWindow && (renewalWindow.status === 'in_window' || renewalWindow.status === 'window_passed'),
        renewal_window_status: renewalWindow ? renewalWindow.status : null,
        days_until_lease_end: daysUntilLeaseEnd,
      };
    });

    const tenantsByProperty = {};
    tenantsWithStatus.forEach(t => {
      if (!tenantsByProperty[t.property_id]) tenantsByProperty[t.property_id] = [];
      tenantsByProperty[t.property_id].push(t);
    });

    const propertiesWithStatus = properties.map(p => {
      const propTenants = tenantsByProperty[p.id] || [];
      const collected = propTenants.reduce((sum, t) => sum + t.collected_this_month, 0);
      const expected = propTenants.reduce((sum, t) => sum + (t.rent_amount || 0), 0);
      const pending = Math.max(expected - collected, 0);
      return {
        ...p,
        tenants: propTenants,
        collected_this_month: collected,
        pending_amount: pending,
        status: pending > 0 ? 'pending' : 'paid',
      };
    });

    const renewalsSoon = tenantsWithStatus.filter(t => t.renewal_soon);

    res.json({
      success: true,
      summary: {
        total_properties: properties.length,
        total_tenants: tenants.length,
        total_expected_this_month: totalExpected,
        total_collected_this_month: totalCollected,
        pending_amount: Math.max(totalExpected - totalCollected, 0),
        late_payments: payments.filter(p => p.status === 'late').length,
        leases_renewing_soon: renewalsSoon.length
      },
      properties: propertiesWithStatus,
      tenants: tenantsWithStatus,
      renewals_soon: renewalsSoon,
      payments
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// ADMIN ROUTES
// ============================================

// Platform-wide stats + user list, for the Admin Dashboard only.
// Uses the service-role client server-side -- this can never be called safely from the browser.
app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const { data: usersPage, error: usersError } = await supabase.auth.admin.listUsers({ perPage: 200 });
    if (usersError) throw usersError;

    const { data: properties, error: propsError } = await supabase.from('properties').select('*');
    if (propsError) throw propsError;

    const { data: tenants, error: tenantsError } = await supabase.from('tenants').select('*');
    if (tenantsError) throw tenantsError;

    const { data: payments, error: paymentsError } = await supabase.from('payments').select('*');
    if (paymentsError) throw paymentsError;

    const { data: maintenanceRequests, error: maintenanceError } = await supabase
      .from('maintenance_requests')
      .select('status');
    if (maintenanceError) throw maintenanceError;

    const { data: customers, error: customersError } = await supabase
      .from('customers')
      .select('user_id, email, subscription_status, plan_tier, trial_ends_at, created_at');
    if (customersError) throw customersError;

    const tierPrices = await getTierMonthlyPrices();

    const users = usersPage.users.map(u => ({
      id: u.id,
      email: u.email,
      created_at: u.created_at,
      confirmed_at: u.email_confirmed_at,
    }));

    // ---- Signups, last 8 weeks (rolling 7-day buckets, oldest first) ----
    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    const now = new Date();
    const signupsByWeek = [];
    for (let i = 7; i >= 0; i--) {
      const bucketEnd = new Date(now.getTime() - i * 7 * MS_PER_DAY);
      const bucketStart = new Date(bucketEnd.getTime() - 7 * MS_PER_DAY);
      const count = users.filter(u => {
        const created = new Date(u.created_at);
        return created > bucketStart && created <= bucketEnd;
      }).length;
      signupsByWeek.push({ week_ending: bucketEnd.toISOString().slice(0, 10), count });
    }

    // ---- Needs attention: stalled onboarding + failed/past-due billing ----
    const propertyCountByUser = {};
    properties.forEach(p => {
      propertyCountByUser[p.user_id] = (propertyCountByUser[p.user_id] || 0) + 1;
    });

    const threeDaysAgo = new Date(now.getTime() - 3 * MS_PER_DAY);
    const stalledOnboarding = users
      .filter(u => !propertyCountByUser[u.id] && new Date(u.created_at) < threeDaysAgo)
      .map(u => ({
        email: u.email,
        reason: 'no_properties',
        since: u.created_at,
      }));

    // Only a genuinely past-due or canceled subscription belongs here --
    // a customer still in their trial isn't a billing issue.
    const billingIssues = (customers || [])
      .filter(c => c.subscription_status === 'past_due' || c.subscription_status === 'canceled')
      .map(c => ({
        email: c.email,
        reason: c.subscription_status === 'past_due' ? 'payment_failed' : 'canceled',
        since: c.created_at,
      }));

    const needsAttention = [...billingIssues, ...stalledOnboarding].slice(0, 8);

    // ---- Subscription revenue: MRR, at-risk revenue, tier breakdown ----
    // "active" is the only status counted toward real recurring revenue;
    // "past_due" is still nominally subscribed but not currently paying,
    // so it's broken out separately as revenue at risk rather than folded
    // into MRR.
    const subscriptionStatusCounts = { none: 0, trialing: 0, active: 0, past_due: 0, canceled: 0 };
    const tierBreakdown = {};
    Object.keys(PLAN_TIERS).forEach((key) => {
      tierBreakdown[key] = { label: PLAN_TIERS[key].label, trialing: 0, active: 0, past_due: 0 };
    });

    let mrr = 0;
    let atRiskRevenue = 0;
    (customers || []).forEach((c) => {
      const status = c.subscription_status || 'none';
      subscriptionStatusCounts[status] = (subscriptionStatusCounts[status] || 0) + 1;

      if (status === 'trialing' || status === 'active' || status === 'past_due') {
        const tierKey = resolveTierKey(c.plan_tier);
        if (tierBreakdown[tierKey]) tierBreakdown[tierKey][status] += 1;

        const price = tierPrices[tierKey] || 0;
        if (status === 'active') mrr += price;
        if (status === 'past_due') atRiskRevenue += price;
      }
    });

    // ---- Where signups come from ----
    // Read separately so the dashboard still loads before
    // sql/marketing_attribution.sql has been run.
    let acquisition = null;
    const sourceByUser = {};
    {
      const { data: sourceRows, error: sourceError } = await supabase
        .from('customers')
        .select('user_id, subscription_status, heard_about, heard_about_detail, attribution');
      if (sourceError) {
        console.warn('Admin stats: signup sources unavailable:', sourceError.message);
      } else {
        const bySource = {};
        const byCampaign = {};
        (sourceRows || []).forEach((r) => {
          const key = r.heard_about || 'unknown';
          const paying = r.subscription_status === 'active' || r.subscription_status === 'trialing';
          bySource[key] = bySource[key] || { source: key, signups: 0, paying: 0 };
          bySource[key].signups += 1;
          if (paying) bySource[key].paying += 1;
          const a = r.attribution || {};
          if (a.utm_source || a.utm_campaign) {
            const ck = [a.utm_source || '?', a.utm_campaign || '?'].join(' / ');
            byCampaign[ck] = byCampaign[ck] || { campaign: ck, signups: 0, paying: 0 };
            byCampaign[ck].signups += 1;
            if (paying) byCampaign[ck].paying += 1;
          }
          sourceByUser[r.user_id] = {
            heard_about: r.heard_about || null,
            heard_about_detail: r.heard_about_detail || null,
            campaign: a.utm_source ? [a.utm_source, a.utm_campaign].filter(Boolean).join(' / ') : null,
          };
        });
        acquisition = {
          bySource: Object.values(bySource).sort((x, y) => y.signups - x.signups),
          byCampaign: Object.values(byCampaign).sort((x, y) => y.signups - x.signups).slice(0, 10),
        };
      }
    }
    users.forEach((u) => { u.source = sourceByUser[u.id] || null; });

    const activeSubscriberCount = subscriptionStatusCounts.active;
    const arpu = activeSubscriberCount > 0 ? mrr / activeSubscriberCount : 0;

    // ---- Platform activity ----
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const sevenDaysAgo = new Date(now.getTime() - 7 * MS_PER_DAY);

    const paymentsThisMonth = payments.filter(
      p => p.status === 'paid' && new Date(p.created_at) >= startOfMonth
    ).length;
    const maintenanceOpen = maintenanceRequests.filter(
      m => m.status === 'open' || m.status === 'in_progress'
    ).length;
    const propertiesThisWeek = properties.filter(
      p => new Date(p.created_at) >= sevenDaysAgo
    ).length;

    res.json({
      success: true,
      stats: {
        totalUsers: users.length,
        totalProperties: properties.length,
        totalTenants: tenants.length,
        // Rent dollars processed through the platform on behalf of
        // landlords' tenants -- NOT Praedium's own revenue. See
        // `subscription` below for actual MRR.
        totalRevenue: payments.reduce((sum, p) => sum + (p.amount || 0), 0),
        paymentsThisMonth,
        maintenanceOpen,
        propertiesThisWeek,
      },
      subscription: {
        mrr,
        arr: mrr * 12,
        atRiskRevenue,
        arpu,
        activeSubscriberCount,
        statusCounts: subscriptionStatusCounts,
        tierBreakdown,
      },
      signupsByWeek,
      needsAttention,
      acquisition,
      users,
    });
  } catch (error) {
    console.error('Admin stats error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// HEALTH CHECK
// ============================================

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

// ============================================
// ERROR HANDLING
// ============================================



// ============================================
// START SERVER
// ============================================

// ============================================================
// ACCOUNT DATA EXPORT & DELETION (Law 25 / PIPEDA)
// ============================================================
// Self-service "right to access" and "right to erasure" for landlords.
// Export returns everything Praedium holds about the landlord's own
// account (not their properties/tenants/leases -- account-level only).
// Deletion is a request + grace period, not instant: we flag the
// account and notify the founder so it can be reviewed/actioned
// manually, rather than hard-deleting on the spot.

const DELETION_GRACE_PERIOD_DAYS = 7;

app.get('/api/account', requireAuth, async (req, res) => {
  try {
    const { data: account, error: accountError } = await supabase
      .from('customers')
      .select('name, email, phone, preferred_language, deletion_requested_at, signature_png, mailing_address, contact_phone')
      .eq('user_id', req.user.id)
      .single();

    if (accountError) {
      console.error('Account fetch: failed to load customer row', accountError);
      return res.status(500).json({ error: 'Failed to load account' });
    }

    return res.status(200).json(account);
  } catch (err) {
    console.error('Account fetch error', err);
    return res.status(500).json({ error: 'Failed to load account' });
  }
});

app.put('/api/account', requireAuth, async (req, res) => {
  try {
    const { phone, preferred_language, signature_png, mailing_address, contact_phone } = req.body;

    // Saved signature (a PNG drawn in Settings), placed on lease notices and
    // rent receipts. null removes it.
    if (signature_png !== undefined && signature_png !== null) {
      if (!isPngDataUrl(signature_png) || String(signature_png).length > 200000) {
        return res.status(400).json({ error: 'Draw your signature again; it could not be saved.' });
      }
    }

    if (phone) {
      const digitsOnly = String(phone).replace(/[^\d+]/g, '');
      if (digitsOnly.replace(/^\+/, '').length < 10) {
        return res.status(400).json({ error: 'Please enter a valid phone number' });
      }
    }

    if (preferred_language !== undefined && preferred_language !== null && !['en', 'fr'].includes(preferred_language)) {
      return res.status(400).json({ error: 'Unsupported language' });
    }

    const updates = {};
    if (phone !== undefined) updates.phone = phone || null;
    if (preferred_language !== undefined) updates.preferred_language = preferred_language;
    if (signature_png !== undefined) updates.signature_png = signature_png || null;
    if (mailing_address !== undefined) updates.mailing_address = String(mailing_address || '').trim().slice(0, 300) || null;
    if (contact_phone !== undefined) updates.contact_phone = String(contact_phone || '').trim().slice(0, 40) || null;

    const { data: account, error: updateError } = await supabase
      .from('customers')
      .update(updates)
      .eq('user_id', req.user.id)
      .select('name, email, phone, preferred_language, signature_png, mailing_address, contact_phone')
      .single();

    if (updateError) {
      console.error('Account update: failed to save changes', updateError);
      return res.status(500).json({ error: 'Failed to save changes' });
    }

    return res.status(200).json(account);
  } catch (err) {
    console.error('Account update error', err);
    return res.status(500).json({ error: 'Failed to save changes' });
  }
});
app.get('/api/account/export', requireAuth, async (req, res) => {
  try {
    const { data: account, error: accountError } = await supabase
      .from('customers')
      .select('*')
      .eq('user_id', req.user.id)
      .single();

    if (accountError) {
      console.error('Account export: failed to load customer row', accountError);
      return res.status(500).json({ error: 'Failed to generate export' });
    }

    // Full data export (Privacy Policy / ToS right to access and portability):
    // everything a landlord has put into Praedium, not just the billing row.
    // properties and most tables key off user_id directly; tenants key off
    // property_id, and payments/maintenance requests key off tenant_id, so
    // those two need the owned property/tenant ids resolved first.
    const { data: properties, error: propertiesError } = await supabase
      .from('properties')
      .select('*')
      .eq('user_id', req.user.id);
    if (propertiesError) {
      console.error('Account export: failed to load properties', propertiesError);
      return res.status(500).json({ error: 'Failed to generate export' });
    }
    const propertyIds = (properties || []).map((p) => p.id);

    const { data: tenants, error: tenantsError } = propertyIds.length
      ? await supabase.from('tenants').select('*').in('property_id', propertyIds)
      : { data: [], error: null };
    if (tenantsError) {
      console.error('Account export: failed to load tenants', tenantsError);
      return res.status(500).json({ error: 'Failed to generate export' });
    }
    const tenantIds = (tenants || []).map((t) => t.id);

    const [paymentsRes, documentsRes, expensesRes, maintenanceRes, vendorsRes, smsRes] = await Promise.all([
      tenantIds.length
        ? supabase.from('payments').select('*').in('tenant_id', tenantIds)
        : Promise.resolve({ data: [], error: null }),
      supabase.from('documents').select('*').eq('user_id', req.user.id),
      supabase.from('expenses').select('*').eq('user_id', req.user.id),
      tenantIds.length
        ? supabase.from('maintenance_requests').select('*').in('tenant_id', tenantIds)
        : Promise.resolve({ data: [], error: null }),
      supabase.from('vendors').select('*').eq('user_id', req.user.id),
      supabase.from('sms_messages').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false })
    ]);

    for (const [label, result] of [
      ['payments', paymentsRes], ['documents', documentsRes], ['expenses', expensesRes],
      ['maintenance_requests', maintenanceRes], ['vendors', vendorsRes], ['sms_messages', smsRes]
    ]) {
      if (result.error) {
        console.error(`Account export: failed to load ${label}`, result.error);
        return res.status(500).json({ error: 'Failed to generate export' });
      }
    }

    const payload = {
      export_generated_at: new Date().toISOString(),
      account,
      properties: properties || [],
      tenants: tenants || [],
      payments: paymentsRes.data || [],
      documents: documentsRes.data || [],
      expenses: expensesRes.data || [],
      maintenance_requests: maintenanceRes.data || [],
      vendors: vendorsRes.data || [],
      sms_history: smsRes.data || []
    };

    // Newer features. A table that doesn't exist yet just comes back empty.
    const extra = async (table, select = '*', col = 'user_id') => {
      try {
        const { data } = await supabase.from(table).select(select).eq(col, req.user.id);
        return data || [];
      } catch (_) {
        return [];
      }
    };
    Object.assign(payload, {
      listings: await extra('listings'),
      rental_applications: await extra('applications'),
      inspections: await extra('inspections'),
      mileage_trips: await extra('mileage_trips'),
      owners: await extra('owners', 'id, name, company, email, phone, management_fee_pct, notes, created_at'),
      owner_payouts: await extra('owner_payouts'),
      team_members: await extra('team_members', 'email, name, role, status, invited_at, accepted_at', 'owner_user_id'),
    });

    const filename = `praedium-account-export-${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(JSON.stringify(payload, null, 2));
  } catch (err) {
    console.error('Account export error', err);
    return res.status(500).json({ error: 'Failed to generate export' });
  }
});

app.post('/api/account/delete-request', requireAuth, async (req, res) => {
  try {
    const { data: existing, error: fetchError } = await supabase
      .from('customers')
      .select('user_id, email, name, preferred_language, deletion_requested_at')
      .eq('user_id', req.user.id)
      .single();

    if (fetchError || !existing) {
      console.error('Delete request: failed to load customer row', fetchError);
      return res.status(500).json({ error: 'Failed to submit deletion request' });
    }

    if (existing.deletion_requested_at) {
      return res.status(200).json({
        success: true,
        already_requested: true,
        deletion_requested_at: existing.deletion_requested_at
      });
    }

    const requestedAt = new Date().toISOString();
    const cancelToken = crypto.randomBytes(32).toString('hex');
    const { error: updateError } = await supabase
      .from('customers')
      .update({
        deletion_requested_at: requestedAt,
        deletion_cancel_token: cancelToken,
        deletion_grace_alert_sent: false
      })
      .eq('user_id', req.user.id);

    if (updateError) {
      console.error('Delete request: failed to update customer row', updateError);
      return res.status(500).json({ error: 'Failed to submit deletion request' });
    }

    if (process.env.OWNER_PHONE_NUMBER) {
      try {
        const who = existing.email || existing.name || req.user.id;
        await sendSMS(
          process.env.OWNER_PHONE_NUMBER,
          `Praedium: account deletion requested by ${who}. Review within the grace period.`,
          req.user.id
        );
      } catch (smsErr) {
        console.error('Failed to send deletion-request SMS alert', smsErr);
      }
    }

    if (existing.email) {
      try {
        const frontendUrl = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');
        const cancelUrl = `${frontendUrl}/cancel-deletion?token=${cancelToken}`;
        const { subject, html } = buildDeletionRequestEmail(existing.preferred_language, cancelUrl, DELETION_GRACE_PERIOD_DAYS);
        await sendEmail(existing.email, subject, html);
      } catch (emailErr) {
        console.error('Failed to send deletion-request email', emailErr);
      }
    }

    return res.status(200).json({
      success: true,
      already_requested: false,
      deletion_requested_at: requestedAt
    });
  } catch (err) {
    console.error('Delete request error', err);
    return res.status(500).json({ error: 'Failed to submit deletion request' });
  }
});

// Public (token-based, no session needed) -- this is hit from the link in
// the deletion-request email, which the account holder may click from a
// device they aren't logged in on. The random 32-byte token in
// deletion_cancel_token is the only thing authorizing this, so it's
// cleared (and the column no longer matches anything) as soon as it's
// used once, or once the grace period has passed.
app.post('/api/account/cancel-deletion', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'invalid_token' });
    }

    const { data: existing, error: fetchError } = await supabase
      .from('customers')
      .select('user_id, email, name, preferred_language, deletion_requested_at, deletion_cancel_token')
      .eq('deletion_cancel_token', token)
      .single();

    if (fetchError || !existing || !existing.deletion_requested_at) {
      return res.status(404).json({ error: 'not_found' });
    }

    const requestedAtMs = new Date(existing.deletion_requested_at).getTime();
    const expiresAtMs = requestedAtMs + DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;
    if (Date.now() > expiresAtMs) {
      return res.status(410).json({ error: 'expired' });
    }

    const { error: updateError } = await supabase
      .from('customers')
      .update({
        deletion_requested_at: null,
        deletion_cancel_token: null,
        deletion_grace_alert_sent: false
      })
      .eq('user_id', existing.user_id);

    if (updateError) {
      console.error('Cancel deletion: failed to update customer row', updateError);
      return res.status(500).json({ error: 'Failed to cancel deletion request' });
    }

    if (process.env.OWNER_PHONE_NUMBER) {
      try {
        const who = existing.email || existing.name || existing.user_id;
        await sendSMS(
          process.env.OWNER_PHONE_NUMBER,
          `Praedium: deletion request by ${who} was cancelled by the account holder.`,
          existing.user_id
        );
      } catch (smsErr) {
        console.error('Failed to send deletion-cancelled SMS alert', smsErr);
      }
    }

    if (existing.email) {
      try {
        const { subject, html } = buildDeletionCancelledEmail(existing.preferred_language);
        await sendEmail(existing.email, subject, html);
      } catch (emailErr) {
        console.error('Failed to send deletion-cancelled email', emailErr);
      }
    }

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('Cancel deletion error', err);
    return res.status(500).json({ error: 'Failed to cancel deletion request' });
  }
});

// Runs once a day. Deletion requests are never auto-processed -- the
// actual delete step stays a manual, deliberate action -- but once the
// grace period has passed with no cancellation, re-alert the owner so a
// stale request doesn't just sit there unnoticed.
// deletion_grace_alert_sent keeps this from re-alerting every day for the
// same request.
async function checkStaleDeletionRequests() {
  try {
    const cutoff = new Date(Date.now() - DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const { data: staleRequests, error } = await supabase
      .from('customers')
      .select('user_id, email, name, deletion_requested_at')
      .not('deletion_requested_at', 'is', null)
      .lte('deletion_requested_at', cutoff)
      .eq('deletion_grace_alert_sent', false);

    if (error) {
      console.error('checkStaleDeletionRequests: failed to query customers', error.message);
      return;
    }

    for (const customer of staleRequests || []) {
      const who = customer.email || customer.name || customer.user_id;
      if (process.env.OWNER_PHONE_NUMBER) {
        try {
          await sendSMS(
            process.env.OWNER_PHONE_NUMBER,
            `Praedium: grace period passed, uncancelled, for ${who}'s deletion request. Ready to process manually.`,
            customer.user_id
          );
        } catch (smsErr) {
          console.error(`Stale deletion alert SMS failed for ${customer.user_id}:`, smsErr.message);
        }
      }
      await supabase
        .from('customers')
        .update({ deletion_grace_alert_sent: true })
        .eq('user_id', customer.user_id);
    }
  } catch (err) {
    console.error('checkStaleDeletionRequests failed:', err.message);
  }
}

cron.schedule('0 10 * * *', checkStaleDeletionRequests);

// How many days before a Stripe trial ends to send the one-time reminder
// below. Picked to give someone enough notice to decide/cancel without it
// arriving so early it's forgotten by the time they're actually charged.
const TRIAL_ENDING_REMINDER_DAYS_BEFORE = 3;

// Daily sweep: find every landlord whose Stripe trial ends within the next
// TRIAL_ENDING_REMINDER_DAYS_BEFORE days and hasn't been told yet, and send
// a one-time SMS + email reminder that their card is about to be charged
// automatically. stripe_trial_end is populated by the checkout.session.
// completed and customer.subscription.updated webhook handlers above.
async function sendTrialEndingReminders() {
  try {
    const now = new Date();
    const cutoff = new Date(now.getTime() + TRIAL_ENDING_REMINDER_DAYS_BEFORE * 24 * 60 * 60 * 1000);

    const { data: endingSoon, error } = await supabase
      .from('customers')
      .select('user_id, email, name, phone, plan_tier, preferred_language, stripe_trial_end')
      .eq('subscription_status', 'trialing')
      .eq('trial_ending_reminder_sent', false)
      .not('stripe_trial_end', 'is', null)
      .lte('stripe_trial_end', cutoff.toISOString())
      .gte('stripe_trial_end', now.toISOString());

    if (error) {
      console.error('sendTrialEndingReminders: failed to query customers', error.message);
      return;
    }

    if (!endingSoon || endingSoon.length === 0) return;

    const prices = await getTierMonthlyPrices();

    for (const customer of endingSoon) {
      const daysLeft = Math.max(
        1,
        Math.ceil((new Date(customer.stripe_trial_end) - now) / (24 * 60 * 60 * 1000))
      );
      const tierKey = resolveTierKey(customer.plan_tier);
      const planLabel = PLAN_TIERS[tierKey].label;
      const monthlyPrice = prices[tierKey];
      const language = customer.preferred_language === 'fr' ? 'fr' : 'en';

      if (customer.phone) {
        try {
          const firstName = (customer.name || '').split(' ')[0] || 'there';
          const priceText = monthlyPrice ? ` ($${monthlyPrice.toFixed(2)}/mo)` : '';
          await sendSMS(
            customer.phone,
            withSmsFooter(`Hi ${firstName}, your Praedium ${planLabel} trial ends in ${daysLeft} day${daysLeft > 1 ? 's' : ''}${priceText}. Your card will be charged automatically unless you cancel first.`),
            customer.user_id
          );
        } catch (smsErr) {
          console.error(`Trial-ending SMS failed for ${customer.user_id}:`, smsErr.message);
        }
      }

      if (customer.email) {
        try {
          const { subject, html } = buildTrialEndingEmail(language, daysLeft, planLabel, monthlyPrice);
          await sendEmail(customer.email, subject, html);
        } catch (emailErr) {
          console.error(`Trial-ending email failed for ${customer.user_id}:`, emailErr.message);
        }
      }

      await supabase
        .from('customers')
        .update({ trial_ending_reminder_sent: true })
        .eq('user_id', customer.user_id);
    }
  } catch (err) {
    console.error('sendTrialEndingReminders failed:', err.message);
  }
}

cron.schedule('0 11 * * *', sendTrialEndingReminders);

// ============================================
// LEASE RENEWAL REMINDERS AND ROLLOVER
// ============================================
// Once a day:
//  - an accepted change takes effect on its date (new rent, new lease end);
//  - landlords get one email listing what needs doing: a notice window that
//    opens today, a window that closes in 14 days with no notice sent, and a
//    refused change whose TAL filing deadline is 7 days away.
function buildRenewalReminderEmail(lang, landlordFirstName, items) {
  const fr = lang === 'fr';
  const url = 'https://app.praedium.pro/renewals';
  const line = (it) => {
    const who = `<strong>${escapeHtml(it.tenant)}</strong>${it.place ? ` (${escapeHtml(it.place)})` : ''}`;
    if (it.kind === 'opens') {
      return fr
        ? `${who} : la période pour envoyer l’avis de renouvellement commence aujourd’hui et se termine le ${formatLongDate(it.date, 'fr')}.`
        : `${who}: the window to send the renewal notice opens today and closes on ${formatLongDate(it.date, 'en')}.`;
    }
    if (it.kind === 'closing') {
      return fr
        ? `${who} : il reste 14 jours pour envoyer l’avis (jusqu’au ${formatLongDate(it.date, 'fr')}). Après, le bail se renouvelle aux mêmes conditions.`
        : `${who}: 14 days left to send the notice (until ${formatLongDate(it.date, 'en')}). After that, the lease renews on the same terms.`;
    }
    return fr
      ? `${who} a refusé la modification. Pour demander au TAL de fixer le loyer, faites la demande d’ici le ${formatLongDate(it.date, 'fr')}.`
      : `${who} refused the change. To ask the TAL to set the rent, apply by ${formatLongDate(it.date, 'en')}.`;
  };
  const subject = fr ? 'Renouvellements de bail : à faire' : 'Lease renewals: action needed';
  const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e1912;font-size:15px;line-height:1.55">
<p>${fr ? 'Bonjour' : 'Hi'} ${escapeHtml(landlordFirstName || '')},</p>
<ul style="padding-left:20px">${items.map((it) => `<li style="margin:0 0 10px">${line(it)}</li>`).join('')}</ul>
<p><a href="${url}" style="display:inline-block;background:#9c6b1d;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${fr ? 'Préparer les avis' : 'Prepare the notices'}</a></p>
<p style="font-size:12.5px;color:#6b6257">${fr ? 'Rappel général, pas un avis juridique.' : 'General reminder, not legal advice.'}</p>
</div>`;
  return { subject, html };
}

async function runRenewalJobs() {
  try {
    const today = quebecToday();
    const { data: tenants, error } = await supabase
      .from('tenants')
      .select('*')
      .or('lease_end_date.not.is.null,is_month_to_month.eq.true');
    if (error) {
      console.error('runRenewalJobs: tenant query failed', error.message);
      return;
    }
    if (!tenants || tenants.length === 0) return;

    const propertyIds = [...new Set(tenants.map((t) => t.property_id))];
    const { data: properties } = await supabase.from('properties').select('id, user_id, address').in('id', propertyIds);
    const propertyById = {};
    (properties || []).forEach((p) => { propertyById[p.id] = p; });

    const byLandlord = {};
    for (const t of tenants) {
      const property = propertyById[t.property_id];
      if (!property) continue;

      const rollover = planRenewalRollover(t, today);
      if (rollover) {
        const { error: rollError } = await supabase.from('tenants').update(rollover).eq('id', t.id);
        if (rollError) console.error(`Renewal rollover failed for tenant ${t.id}:`, rollError.message);
        continue;
      }

      const items = [];
      const place = [property.address, t.unit_label].filter(Boolean).join(', ');
      if (!t.renewal_notice_sent_at) {
        const w = computeRenewalWindow(t);
        if (w && w.window_end) {
          if (w.days_until_window_opens === 0) items.push({ kind: 'opens', tenant: t.name, place, date: w.window_end });
          else if (w.status === 'in_window' && w.days_until_window_closes === 14) items.push({ kind: 'closing', tenant: t.name, place, date: w.window_end });
        }
      } else {
        const f = renewalFollowUp(t, today);
        if (f && f.stage === 'refused' && f.days_left === 7) items.push({ kind: 'tal', tenant: t.name, place, date: f.tal_deadline });
      }
      if (items.length) (byLandlord[property.user_id] = byLandlord[property.user_id] || []).push(...items);
    }

    const landlordIds = Object.keys(byLandlord);
    if (landlordIds.length === 0) return;
    const { data: customers } = await supabase
      .from('customers')
      .select('user_id, email, name, preferred_language, subscription_status')
      .in('user_id', landlordIds);
    for (const c of customers || []) {
      if (!c.email || c.subscription_status === 'canceled') continue;
      try {
        const lang = c.preferred_language === 'fr' ? 'fr' : 'en';
        const { subject, html } = buildRenewalReminderEmail(lang, (c.name || '').split(' ')[0], byLandlord[c.user_id]);
        await sendEmail(c.email, subject, html);
      } catch (emailErr) {
        console.error(`Renewal reminder email failed for ${c.user_id}:`, emailErr.message);
      }
    }
  } catch (err) {
    console.error('runRenewalJobs failed:', err.message);
  }
}

if (process.env.NODE_ENV !== 'test') {
  cron.schedule('20 9 * * *', runRenewalJobs);
}

// ============================================
// INTERAC E-TRANSFER TRACKING
// ============================================
// Each landlord gets a private address (<token>@in.praedium.pro). They
// forward their Interac deposit notification emails to it; Resend receives
// them and calls the webhook below. Praedium reads the sender and amount,
// matches the tenant and records the rent (with the usual text and
// receipt). Anything uncertain waits in a "To review" list instead.
const INBOUND_DOMAIN = (process.env.INBOUND_EMAIL_DOMAIN || 'in.praedium.pro').toLowerCase();

// Resend signs webhooks the Svix way: HMAC-SHA256 of "id.timestamp.body"
// with the base64 secret after "whsec_".
function verifyResendWebhook(rawBody, headers) {
  const secret = process.env.RESEND_INBOUND_WEBHOOK_SECRET || '';
  const id = headers['svix-id'];
  const timestamp = headers['svix-timestamp'];
  const signatures = headers['svix-signature'];
  if (!secret || !id || !timestamp || !signatures) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 5 * 60) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return String(signatures).split(' ').some((part) => {
    const sig = part.split(',')[1];
    if (!sig) return false;
    const given = Buffer.from(sig, 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
}

async function fetchReceivedEmail(emailId) {
  const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`, {
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
  });
  if (!res.ok) throw new Error(`Resend receiving API ${res.status}`);
  return res.json();
}

function inboundTokenFrom(addresses) {
  for (const raw of addresses) {
    const m = String(raw || '').toLowerCase().match(/([a-z0-9._+-]+)@([a-z0-9.-]+)/);
    if (m && m[2] === INBOUND_DOMAIN) return m[1].split('+')[0];
  }
  return null;
}

function newInboundToken() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  return `pd${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('')}`;
}

async function getOrCreateInboundToken(userId) {
  const { data } = await supabase.from('customers').select('inbound_token').eq('user_id', userId).single();
  if (data && data.inbound_token) return data.inbound_token;
  const token = newInboundToken();
  await supabase.from('customers').update({ inbound_token: token }).eq('user_id', userId);
  return token;
}

// Tenants of a landlord with this month's amount still owed.
async function landlordTenantsForMatching(userId) {
  const { data: properties } = await supabase.from('properties').select('id, address').eq('user_id', userId);
  const propertyIds = (properties || []).map((p) => p.id);
  if (!propertyIds.length) return { tenants: [], propertyById: {} };
  const propertyById = {};
  properties.forEach((p) => { propertyById[p.id] = p; });
  const { data: tenants } = await supabase
    .from('tenants')
    .select('id, name, phone, email, unit_label, preferred_language, property_id, rent_amount, etransfer_senders, payment_method_pref')
    .in('property_id', propertyIds);
  const today = quebecToday();
  const monthStart = `${today.slice(0, 7)}-01`;
  const ids = (tenants || []).map((t) => t.id);
  const paidBy = {};
  if (ids.length) {
    const { data: pays } = await supabase
      .from('payments').select('tenant_id, amount, status, payment_date').in('tenant_id', ids).gte('payment_date', monthStart);
    (pays || []).filter((p) => p.status === 'paid').forEach((p) => { paidBy[p.tenant_id] = (paidBy[p.tenant_id] || 0) + (p.amount || 0); });
  }
  return {
    propertyById,
    tenants: (tenants || []).map((t) => ({ ...t, pending_amount: Math.max((t.rent_amount || 0) - (paidBy[t.id] || 0), 0) })),
  };
}

// The landlord already recorded this by hand (same tenant and amount within
// 4 days)? Then link to it instead of recording rent twice.
async function findSimilarPayment(tenantId, amount, dateStr) {
  const from = addDaysStr(dateStr, -4);
  const to = addDaysStr(dateStr, 4);
  const { data } = await supabase
    .from('payments').select('id, payment_date').eq('tenant_id', tenantId).eq('amount', amount)
    .gte('payment_date', from).lte('payment_date', `${to}T23:59:59`).limit(1);
  return data && data[0] ? data[0] : null;
}

app.post('/api/webhooks/resend-inbound', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
  if (!verifyResendWebhook(rawBody, req.headers)) return res.status(400).json({ error: 'Invalid signature' });
  let event;
  try { event = JSON.parse(rawBody); } catch (_) { return res.status(400).json({ error: 'Bad payload' }); }
  // Answer Resend right away; the work below doesn't need to hold it.
  res.json({ received: true });
  if (!event || event.type !== 'email.received' || !event.data) return;

  try {
    const d = event.data;
    const token = inboundTokenFrom([...(d.received_for || []), ...(d.to || []), ...(d.cc || []), ...(d.bcc || [])]);
    if (!token) return;
    const { data: landlord } = await supabase
      .from('customers').select('user_id, email, name, preferred_language').eq('inbound_token', token).single();
    if (!landlord) return;

    const email = await fetchReceivedEmail(d.email_id);
    const headerFrom = (email.headers && email.headers.from) || email.from || d.from || '';
    const content = { subject: email.subject || d.subject || '', text: email.text || '', html: email.html || '', from: headerFrom };

    // Gmail's "confirm forwarding" email: keep the code to show in Settings.
    const gmail = parseGmailForwardingConfirmation(content);
    if (gmail) {
      await supabase.from('customers').update({
        gmail_forward_code: gmail.code, gmail_forward_link: gmail.link, gmail_forward_at: new Date(),
      }).eq('user_id', landlord.user_id);
      return;
    }

    const parsed = parseInteracEmail(content);
    if (!parsed) return;
    await supabase.from('customers').update({ last_interac_email_at: new Date(), etransfer_health_warned_at: null }).eq('user_id', landlord.user_id);

    const { data: seen } = await supabase.from('etransfer_inbox').select('id').eq('email_id', d.email_id).limit(1);
    if (seen && seen.length) return;
    if (parsed.reference) {
      const { data: dup } = await supabase.from('etransfer_inbox').select('id')
        .eq('user_id', landlord.user_id).eq('reference', parsed.reference).limit(1);
      if (dup && dup.length) return;
    }

    const auth = email.authentication || {};
    // DMARC pass = the email really comes from Interac's domain (its DKIM
    // signature survives Gmail/Outlook auto-forwarding). Anything else is
    // never recorded automatically; it waits in "To review".
    const authentic = parsed.fromInterac && auth.dmarc === 'pass';
    const { tenants, propertyById } = await landlordTenantsForMatching(landlord.user_id);
    const match = matchTenant(parsed, tenants);
    const tenant = match.tenantId ? tenants.find((t) => t.id === match.tenantId) : null;
    const unusual = tenant && tenant.rent_amount && parsed.amount > tenant.rent_amount * 1.5;

    let reason = null;
    if (!authentic) reason = 'not_verified';
    else if (!parsed.deposited) reason = 'not_deposited';
    else if (match.confidence !== 'high') reason = match.reason;
    else if (unusual) reason = 'unusual_amount';

    const row = {
      user_id: landlord.user_id,
      email_id: d.email_id,
      received_at: new Date(),
      sender_name: parsed.sender,
      amount: parsed.amount,
      message: parsed.message,
      reference: parsed.reference,
      subject: content.subject.slice(0, 300),
      tenant_id: tenant ? tenant.id : null,
      status: 'review',
      reason,
    };

    if (!reason && tenant) {
      const today = quebecToday();
      const existing = await findSimilarPayment(tenant.id, parsed.amount, today);
      if (existing) {
        Object.assign(row, { status: 'matched', reason: 'already_recorded', payment_id: String(existing.id) });
      } else {
        const result = await recordRentPayment({
          tenantId: tenant.id,
          tenantData: tenant,
          property: { user_id: landlord.user_id, address: (propertyById[tenant.property_id] || {}).address },
          amount: parsed.amount,
          paymentDate: today,
          paymentMethod: 'e-transfer',
          source: 'etransfer_auto',
          interacReference: parsed.reference,
        });
        if (result.error) {
          row.reason = 'record_failed';
        } else {
          Object.assign(row, { status: 'matched', payment_id: String(result.payment.id) });
          await resolveDeclarationsFor(tenant.id, parsed.amount, result.payment.id);
        }
      }
    }

    await supabase.from('etransfer_inbox').insert([row]);

    if (row.status === 'review' && landlord.email) {
      const lang = landlord.preferred_language === 'fr' ? 'fr' : 'en';
      const amountText = formatCentsCAD(parsed.amount, lang);
      const subject = lang === 'fr' ? `Virement Interac à vérifier : ${amountText} de ${parsed.sender}` : `e-Transfer to review: ${amountText} from ${parsed.sender}`;
      const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e1912;font-size:15px;line-height:1.55">
<p>${lang === 'fr' ? `Nous avons reçu un virement Interac de <strong>${escapeHtml(parsed.sender)}</strong> (${amountText}), mais nous ne sommes pas certains à quel locataire il correspond.` : `We received an Interac e-Transfer from <strong>${escapeHtml(parsed.sender)}</strong> (${amountText}), but we're not sure which tenant it's from.`}</p>
<p><a href="https://app.praedium.pro/properties?review=etransfers" style="display:inline-block;background:#9c6b1d;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${lang === 'fr' ? 'Associer le paiement' : 'Match the payment'}</a></p>
</div>`;
      sendEmail(landlord.email, subject, html).catch((e) => console.error('Review email failed:', e.message));
    }
  } catch (error) {
    console.error('Inbound e-Transfer processing failed:', error);
  }
});

// Landlord: tracking setup and payment instructions shown to tenants.
app.get('/api/etransfer/settings', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const token = await getOrCreateInboundToken(req.user.id);
    const { data: c } = await supabase
      .from('customers')
      .select('email, etransfer_email, cheque_payable_to, last_interac_email_at, gmail_forward_code, gmail_forward_link, gmail_forward_at')
      .eq('user_id', req.user.id).single();
    const { count } = await supabase
      .from('etransfer_inbox').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id).eq('status', 'review');
    res.json({
      success: true,
      inbound_address: `${token}@${INBOUND_DOMAIN}`,
      etransfer_email: (c && c.etransfer_email) || '',
      account_email: (c && c.email) || req.user.email,
      cheque_payable_to: (c && c.cheque_payable_to) || '',
      last_interac_email_at: c ? c.last_interac_email_at : null,
      gmail_forward: c && (c.gmail_forward_code || c.gmail_forward_link) ? { code: c.gmail_forward_code, link: c.gmail_forward_link, at: c.gmail_forward_at } : null,
      review_count: count || 0,
    });
  } catch (error) {
    console.error('e-Transfer settings failed:', error);
    res.status(500).json({ error: 'Could not load e-Transfer settings. The database update for e-Transfer tracking may not be applied yet.' });
  }
});

app.put('/api/etransfer/settings', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { etransfer_email, cheque_payable_to } = req.body || {};
    const updates = {};
    if (etransfer_email !== undefined) {
      const e = String(etransfer_email || '').trim().slice(0, 200);
      if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return res.status(400).json({ error: 'Enter a valid email address.' });
      updates.etransfer_email = e || null;
    }
    if (cheque_payable_to !== undefined) updates.cheque_payable_to = String(cheque_payable_to || '').trim().slice(0, 120) || null;
    const { error } = await supabase.from('customers').update(updates).eq('user_id', req.user.id);
    if (error) return res.status(500).json({ error: 'Could not save.' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Could not save.' });
  }
});

app.get('/api/etransfer/inbox', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const status = req.query.status === 'all' ? null : 'review';
    let q = supabase.from('etransfer_inbox').select('*').eq('user_id', req.user.id).order('received_at', { ascending: false }).limit(50);
    if (status) q = q.eq('status', status);
    const { data: items, error } = await q;
    if (error) return res.status(500).json({ error: 'Could not load e-Transfers.' });
    const { tenants, propertyById } = await landlordTenantsForMatching(req.user.id);
    res.json({
      success: true,
      items: items || [],
      tenants: tenants.map((t) => ({
        id: t.id, name: t.name, unit_label: t.unit_label, rent_amount: t.rent_amount, pending_amount: t.pending_amount,
        address: (propertyById[t.property_id] || {}).address || null,
      })),
    });
  } catch (error) {
    res.status(500).json({ error: 'Could not load e-Transfers.' });
  }
});

async function inboxItemFor(req) {
  const { data } = await supabase.from('etransfer_inbox').select('*').eq('id', req.params.id).eq('user_id', req.user.id).single();
  return data;
}

// Match an e-Transfer to a tenant: records the payment (text + receipt) and,
// if asked, remembers the sender name for next time.
app.post('/api/etransfer/inbox/:id/match', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const item = await inboxItemFor(req);
    if (!item) return res.status(404).json({ error: 'e-Transfer not found.' });
    if (item.status !== 'review') return res.status(409).json({ error: 'This e-Transfer was already handled.' });
    const { tenant_id, remember_sender, send_receipt } = req.body || {};
    const check = await assertManagesTenant(req, tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    const tenant = check.tenant;

    const receivedDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(item.received_at));
    const result = await recordRentPayment({
      tenantId: tenant.id,
      tenantData: tenant,
      property: { user_id: check.property.user_id, address: check.property.address },
      amount: item.amount,
      paymentDate: receivedDay,
      paymentMethod: 'e-transfer',
      sendReceipt: send_receipt !== false,
      source: 'etransfer_review',
      interacReference: item.reference,
    });
    if (result.error) return res.status(400).json({ error: result.error });

    await supabase.from('etransfer_inbox').update({ status: 'matched', tenant_id: tenant.id, payment_id: String(result.payment.id) }).eq('id', item.id);
    if (remember_sender && item.sender_name) {
      const senders = Array.from(new Set([...(tenant.etransfer_senders || []), item.sender_name]));
      if (normalizeName(item.sender_name) !== normalizeName(tenant.name)) {
        await supabase.from('tenants').update({ etransfer_senders: senders }).eq('id', tenant.id);
      }
    }
    res.json({ success: true, receipt: result.receipt });
  } catch (error) {
    console.error('e-Transfer match failed:', error);
    res.status(500).json({ error: 'Could not record this payment.' });
  }
});

app.post('/api/etransfer/inbox/:id/ignore', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const item = await inboxItemFor(req);
    if (!item) return res.status(404).json({ error: 'e-Transfer not found.' });
    await supabase.from('etransfer_inbox').update({ status: 'ignored' }).eq('id', item.id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Could not update.' });
  }
});

// Daily: warn a landlord once when tracking that used to work has gone
// quiet for 35 days (forwarding rule deleted, email changed...).
async function checkEtransferForwarding() {
  try {
    const cutoff = new Date(Date.now() - 35 * 86400000).toISOString();
    const { data: quiet } = await supabase
      .from('customers')
      .select('user_id, email, name, preferred_language, last_interac_email_at')
      .not('last_interac_email_at', 'is', null)
      .lt('last_interac_email_at', cutoff)
      .is('etransfer_health_warned_at', null);
    for (const c of quiet || []) {
      if (!c.email) continue;
      const { tenants } = await landlordTenantsForMatching(c.user_id);
      if (!tenants.some((t) => t.payment_method_pref === 'etransfer')) continue;
      const fr = c.preferred_language === 'fr';
      const subject = fr ? 'Suivi des virements Interac : aucun courriel reçu depuis 35 jours' : 'e-Transfer tracking: no email received in 35 days';
      const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e1912;font-size:15px;line-height:1.55">
<p>${fr ? 'Bonjour' : 'Hi'} ${escapeHtml((c.name || '').split(' ')[0])},</p>
<p>${fr ? 'Praedium n’a reçu aucun avis de virement Interac depuis 35 jours. Si vos locataires paient toujours par virement, votre règle de transfert de courriels a peut-être été désactivée.' : 'Praedium hasn’t received an Interac deposit email in 35 days. If your tenants still pay by e-Transfer, your email forwarding rule may have stopped.'}</p>
<p><a href="https://app.praedium.pro/settings" style="display:inline-block;background:#9c6b1d;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${fr ? 'Vérifier le transfert' : 'Check forwarding'}</a></p>
</div>`;
      try {
        await sendEmail(c.email, subject, html);
        await supabase.from('customers').update({ etransfer_health_warned_at: new Date() }).eq('user_id', c.user_id);
      } catch (e) {
        console.error('Forwarding check email failed:', e.message);
      }
    }
  } catch (err) {
    console.error('checkEtransferForwarding failed:', err.message);
  }
}

if (process.env.NODE_ENV !== 'test') {
  cron.schedule('40 10 * * *', checkEtransferForwarding);
}

// ============================================
// PAYMENTS DECLARED BY TENANTS ("I sent my e-Transfer")
// ============================================
// Works with no setup at all: the tenant says they paid, the landlord
// confirms in one tap (or a trusted tenant's declarations are confirmed
// automatically). Confirming records the payment with the usual text and
// receipt. Each lease also gets a payment code for the e-Transfer message.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

async function getOrCreatePaymentCode(tenant) {
  if (tenant.payment_code) return tenant.payment_code;
  for (let i = 0; i < 5; i += 1) {
    const code = `PD-${Array.from(crypto.randomBytes(5), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')}`;
    const { error } = await supabase.from('tenants').update({ payment_code: code }).eq('id', tenant.id).is('payment_code', null);
    if (!error) {
      const { data } = await supabase.from('tenants').select('payment_code').eq('id', tenant.id).single();
      return (data && data.payment_code) || code;
    }
  }
  return null;
}

async function recentDeclarations(tenantId) {
  const { data } = await supabase
    .from('payment_declarations')
    .select('id, amount, sent_date, method, note, status, created_at, resolved_at')
    .eq('tenant_id', String(tenantId))
    .order('created_at', { ascending: false })
    .limit(5);
  return data || [];
}

// A payment was recorded another way (landlord, e-Transfer email): close the
// matching pending declaration so nothing is recorded twice.
async function resolveDeclarationsFor(tenantId, amount, paymentId) {
  try {
    const { data } = await supabase
      .from('payment_declarations').select('id').eq('tenant_id', String(tenantId)).eq('status', 'pending').eq('amount', amount)
      .order('created_at', { ascending: true }).limit(1);
    if (data && data[0]) {
      await supabase.from('payment_declarations')
        .update({ status: 'confirmed', payment_id: String(paymentId), resolved_at: new Date() }).eq('id', data[0].id);
    }
  } catch (_) { /* best effort */ }
}

const DECLARE_METHODS = ['e-transfer', 'cheque', 'cash', 'other'];

app.post('/api/tenant-portal/declare-payment', requireTenantAuth, async (req, res) => {
  try {
    const t = req.tenant;
    const amount = Math.round(Number(req.body && req.body.amount));
    const sentDate = isDateStr(req.body && req.body.sent_date) ? req.body.sent_date : quebecToday();
    const method = DECLARE_METHODS.includes(req.body && req.body.method) ? req.body.method : 'e-transfer';
    const note = String((req.body && req.body.note) || '').trim().slice(0, 300) || null;
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Enter the amount you sent.' });
    if (t.rent_amount && amount > t.rent_amount * 3) return res.status(400).json({ error: 'That amount is much higher than your rent. Check it and try again.' });
    const today = quebecToday();
    if (sentDate > today) return res.status(400).json({ error: 'The date can’t be in the future.' });
    if (sentDate < addDaysStr(today, -45)) return res.status(400).json({ error: 'For a payment older than 45 days, contact your landlord.' });

    const { data: dup } = await supabase
      .from('payment_declarations').select('id').eq('tenant_id', String(t.id)).eq('status', 'pending').eq('amount', amount).limit(1);
    if (dup && dup.length) return res.status(409).json({ error: 'You already told your landlord about this payment. It’s waiting for confirmation.' });

    const { data: property } = await supabase.from('properties').select('user_id, address').eq('id', t.property_id).single();
    if (!property) return res.status(404).json({ error: 'Property not found' });

    const { data: decl, error } = await supabase
      .from('payment_declarations')
      .insert([{ tenant_id: String(t.id), user_id: property.user_id, amount, sent_date: sentDate, method, note, status: 'pending' }])
      .select('*').single();
    if (error) {
      console.error('Declare payment failed:', error.message);
      return res.status(500).json({ error: 'Could not send this to your landlord. Try again in a moment.' });
    }

    // Trusted tenant: record it right away (text + receipt as usual).
    if (t.auto_confirm_declarations) {
      const existing = await findSimilarPayment(t.id, amount, sentDate);
      let paymentId = existing ? existing.id : null;
      if (!existing) {
        const result = await recordRentPayment({
          tenantId: t.id, tenantData: t, property, amount, paymentDate: sentDate,
          paymentMethod: method, source: 'tenant_declared',
        });
        if (!result.error) paymentId = result.payment.id;
      }
      if (paymentId) {
        await supabase.from('payment_declarations').update({ status: 'confirmed', payment_id: String(paymentId), resolved_at: new Date() }).eq('id', decl.id);
        return res.json({ success: true, status: 'confirmed', declarations: await recentDeclarations(t.id) });
      }
    }

    // Otherwise tell the landlord.
    try {
      const { data: landlord } = await supabase.from('customers').select('email, name, preferred_language').eq('user_id', property.user_id).single();
      if (landlord && landlord.email) {
        const lang = landlord.preferred_language === 'fr' ? 'fr' : 'en';
        const amountText = formatCentsCAD(amount, lang);
        const methodText = { en: { 'e-transfer': 'an Interac e-Transfer', cheque: 'a cheque', cash: 'cash', other: 'a payment' }, fr: { 'e-transfer': 'un virement Interac', cheque: 'un chèque', cash: 'un paiement comptant', other: 'un paiement' } }[lang][method];
        const subject = lang === 'fr' ? `${t.name} dit avoir payé ${amountText}` : `${t.name} says they paid ${amountText}`;
        const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e1912;font-size:15px;line-height:1.55">
<p>${lang === 'fr' ? 'Bonjour' : 'Hi'} ${escapeHtml((landlord.name || '').split(' ')[0])},</p>
<p>${lang === 'fr'
    ? `<strong>${escapeHtml(t.name)}</strong> indique vous avoir envoyé ${methodText} de <strong>${amountText}</strong> le ${formatLongDate(sentDate, 'fr')}.`
    : `<strong>${escapeHtml(t.name)}</strong> says they sent you ${methodText} of <strong>${amountText}</strong> on ${formatLongDate(sentDate, 'en')}.`}</p>
${note ? `<p style="color:#6b6257">“${escapeHtml(note)}”</p>` : ''}
<p>${lang === 'fr' ? 'Vérifiez votre compte, puis confirmez en un clic : le paiement est inscrit et le reçu envoyé.' : 'Check your account, then confirm in one click: the payment is recorded and the receipt sent.'}</p>
<p><a href="https://app.praedium.pro/properties?review=payments" style="display:inline-block;background:#9c6b1d;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${lang === 'fr' ? 'Confirmer le paiement' : 'Confirm the payment'}</a></p>
</div>`;
        await sendEmail(landlord.email, subject, html);
      }
    } catch (e) {
      console.error('Declaration email failed:', e.message);
    }
    res.json({ success: true, status: 'pending', declarations: await recentDeclarations(t.id) });
  } catch (error) {
    console.error('Declare payment failed:', error);
    res.status(500).json({ error: 'Could not send this to your landlord.' });
  }
});

// Landlord: payments tenants say they made, waiting for confirmation.
app.get('/api/declarations', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const { data: items, error } = await supabase
      .from('payment_declarations').select('*').eq('user_id', req.user.id).eq('status', 'pending')
      .order('created_at', { ascending: true }).limit(50);
    if (error) return res.status(500).json({ error: 'Could not load declared payments.' });
    const ids = [...new Set((items || []).map((d) => d.tenant_id))];
    const byId = {};
    if (ids.length) {
      const { data: tenants } = await supabase.from('tenants').select('id, name, unit_label, property_id, rent_amount').in('id', ids);
      const propIds = [...new Set((tenants || []).map((t) => t.property_id))];
      const { data: props } = propIds.length ? await supabase.from('properties').select('id, address').in('id', propIds) : { data: [] };
      const addr = {};
      (props || []).forEach((p) => { addr[p.id] = p.address; });
      (tenants || []).forEach((t) => { byId[String(t.id)] = { ...t, address: addr[t.property_id] || null }; });
    }
    res.json({ success: true, items: (items || []).map((d) => ({ ...d, tenant: byId[d.tenant_id] || null })) });
  } catch (error) {
    res.status(500).json({ error: 'Could not load declared payments.' });
  }
});

async function declarationFor(req) {
  const { data } = await supabase.from('payment_declarations').select('*').eq('id', req.params.id).eq('user_id', req.user.id).single();
  return data;
}

app.post('/api/declarations/:id/confirm', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const d = await declarationFor(req);
    if (!d) return res.status(404).json({ error: 'Not found.' });
    if (d.status !== 'pending') return res.status(409).json({ error: 'This payment was already handled.' });
    const check = await assertManagesTenant(req, d.tenant_id);
    if (check.error) return res.status(check.error[0]).json({ error: check.error[1] });
    const amount = Number.isFinite(Number(req.body && req.body.amount)) && Number(req.body.amount) > 0 ? Math.round(Number(req.body.amount)) : d.amount;

    const existing = await findSimilarPayment(d.tenant_id, amount, String(d.sent_date).slice(0, 10));
    let paymentId = existing ? existing.id : null;
    let receipt = null;
    if (!existing) {
      const result = await recordRentPayment({
        tenantId: check.tenant.id,
        tenantData: check.tenant,
        property: { user_id: check.property.user_id, address: check.property.address },
        amount,
        paymentDate: String(d.sent_date).slice(0, 10),
        paymentMethod: d.method || 'e-transfer',
        sendReceipt: !(req.body && req.body.send_receipt === false),
        source: 'tenant_declared',
      });
      if (result.error) return res.status(400).json({ error: result.error });
      paymentId = result.payment.id;
      receipt = result.receipt;
    }
    await supabase.from('payment_declarations').update({ status: 'confirmed', payment_id: String(paymentId), resolved_at: new Date() }).eq('id', d.id);
    res.json({ success: true, already_recorded: !!existing, receipt });
  } catch (error) {
    console.error('Confirm declaration failed:', error);
    res.status(500).json({ error: 'Could not record this payment.' });
  }
});

app.post('/api/declarations/:id/reject', requireAuth, requireActiveBilling, async (req, res) => {
  try {
    const d = await declarationFor(req);
    if (!d) return res.status(404).json({ error: 'Not found.' });
    if (d.status !== 'pending') return res.status(409).json({ error: 'This payment was already handled.' });
    await supabase.from('payment_declarations').update({ status: 'rejected', resolved_at: new Date() }).eq('id', d.id);
    // Let the tenant know, kindly, so they can check with their bank.
    try {
      const { data: t } = await supabase.from('tenants').select('name, email, preferred_language').eq('id', d.tenant_id).single();
      if (t && t.email) {
        const lang = t.preferred_language === 'fr' ? 'fr' : 'en';
        const amountText = formatCentsCAD(d.amount, lang);
        const subject = lang === 'fr' ? 'Votre paiement n’a pas encore été reçu' : 'Your payment hasn’t been received yet';
        const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1e1912;font-size:15px;line-height:1.55">
<p>${lang === 'fr' ? 'Bonjour' : 'Hi'} ${escapeHtml((t.name || '').split(' ')[0])},</p>
<p>${lang === 'fr'
    ? `Votre locateur n’a pas encore reçu le paiement de ${amountText} que vous avez indiqué avoir envoyé le ${formatLongDate(String(d.sent_date).slice(0, 10), 'fr')}. Vérifiez auprès de votre banque que le virement a bien été envoyé à la bonne adresse, ou contactez votre locateur.`
    : `Your landlord hasn’t received the ${amountText} payment you said you sent on ${formatLongDate(String(d.sent_date).slice(0, 10), 'en')} yet. Check with your bank that it went to the right address, or contact your landlord.`}</p>
</div>`;
        await sendEmail(t.email, subject, html);
      }
    } catch (e) {
      console.error('Rejection email failed:', e.message);
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Could not update.' });
  }
});



// ============================================
// FEATURE MODULES (features/*.js)
// ============================================
// Newer features live in their own files. They get the shared helpers they
// need through this context object, and register their routes here so they
// stay ahead of the error handler below.
require('./features')(app, {
  supabase, anthropic, cron, rateLimit, aiLimiter,
  requireAuth, requireActiveBilling, requireTenantAuth, assertManagesTenant, getAuthenticatedUser,
  upload, uploadImage, DOCUMENTS_BUCKET,
  sendEmail, sendSMS, escapeHtml, formatCentsCAD, formatLongDate, addDaysStr, addMonthsStr, quebecToday,
  extractClaudeText, extractJson, getLandlordDisplayName, getLandlordSignature, isPngDataUrl,
  ADMIN_EMAILS, AI_MODEL, recordRentPayment, teamAccess,
  partners, requireAdmin,
});

// Upload errors (e.g. a file over the multer size limit) are thrown by
// the upload.single(...) middleware before a route's own try/catch runs,
// so without this they fall through as a bare 500. Catch them here with
// a clear, user-facing message instead.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File is too large. Maximum size is 15MB.' });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err && err.isFileFilterError) {
    return res.status(400).json({ error: err.message });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Praedium backend running on port ${PORT}`);
  });
}

module.exports = app;
module.exports.__test = { verifyResendWebhook, inboundTokenFrom };
