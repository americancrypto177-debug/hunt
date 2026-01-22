
const express = require("express");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { Pool } = require("pg");
const Stripe = require("stripe");
const { v4: uuidv4 } = require("uuid");

require("dotenv").config();

const PORT = process.env.PORT || 3000;

const REQUIRED_ENVS = ["DATABASE_URL", "JWT_SECRET"];
for (const k of REQUIRED_ENVS) {
  if (!process.env[k]) {
    console.error(`Missing required env: ${k}`);
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes("sslmode=require") ? undefined : (process.env.PGSSLMODE === "require" ? { rejectUnauthorized: false } : undefined),
});

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2024-06-20" }) : null;

const app = express();

// Stripe webhook must use raw body
app.post("/v1/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    if (!stripe) return res.status(500).send("Stripe not configured");
    const sig = req.headers["stripe-signature"];
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return res.status(500).send("Missing STRIPE_WEBHOOK_SECRET");

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, secret);
    } catch (err) {
      console.error("Webhook signature verification failed:", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      // session.metadata: userId, siteKey, credits
      const userId = session?.metadata?.userId;
      const credits = parseInt(session?.metadata?.credits || "0", 10);
      if (userId && credits > 0) {
        await withClient(async (client) => {
          await client.query("BEGIN");
          await client.query("UPDATE users SET credits = COALESCE(credits,0) + $1 WHERE id = $2", [credits, userId]);
          await client.query("COMMIT");
        });
      }
    }

    res.json({ received: true });
  } catch (e) {
    console.error(e);
    res.status(500).send("Webhook handler failed");
  }
});

app.use(express.json({ limit: "2mb" }));

// CORS
const corsOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);

app.use(cors({
  origin: function (origin, cb) {
    if (!origin) return cb(null, true);
    if (corsOrigins.length === 0) return cb(null, true);
    if (corsOrigins.includes(origin)) return cb(null, true);
    return cb(new Error("CORS blocked: " + origin));
  },
  credentials: true,
}));

function nowIso() { return new Date().toISOString(); }

async function withClient(fn) {
  const client = await pool.connect();
  try { return await fn(client); }
  finally { client.release(); }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  site_key TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  nick TEXT NOT NULL,
  avatar TEXT,
  county TEXT,
  about TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  credits INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS users_site_email_uq ON users(site_key, email);

CREATE TABLE IF NOT EXISTS staff (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','supervisor','operator')),
  display_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS staff_online (
  staff_id TEXT PRIMARY KEY REFERENCES staff(id) ON DELETE CASCADE,
  last_seen TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS site_profiles (
  site_key TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  nick TEXT NOT NULL,
  avatar TEXT,
  county TEXT,
  meta JSONB,
  PRIMARY KEY(site_key, profile_id)
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  site_key TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  assigned_staff_id TEXT REFERENCES staff(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS conv_site_user_idx ON conversations(site_key, user_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  site_key TEXT NOT NULL,
  from_kind TEXT NOT NULL CHECK (from_kind IN ('user','profile','operator','system','staff')),
  from_id TEXT,
  to_kind TEXT NOT NULL CHECK (to_kind IN ('user','profile','operator','system','staff')),
  to_id TEXT,
  text TEXT NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  msg_type TEXT NOT NULL DEFAULT 'text', -- text | poke | favorite | note
  poke_replied BOOLEAN NOT NULL DEFAULT FALSE,
  visible_to_user BOOLEAN NOT NULL DEFAULT TRUE,
  meta JSONB
);
CREATE INDEX IF NOT EXISTS msg_conv_ts_idx ON messages(conversation_id, ts);

CREATE TABLE IF NOT EXISTS banned_words (
  id SERIAL PRIMARY KEY,
  word TEXT UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS staff_chat (
  id TEXT PRIMARY KEY,
  from_staff_id TEXT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stripe_prices (
  id SERIAL PRIMARY KEY,
  credits INTEGER NOT NULL,
  amount_huf INTEGER NOT NULL,
  price_id TEXT NOT NULL UNIQUE,
  active BOOLEAN NOT NULL DEFAULT TRUE
);
`;

async function initDbAndSeed() {
  if (!process.env.DATABASE_URL) {
    console.error("Database not configured (missing DATABASE_URL)");
    return;
  }
  await withClient(async (client) => {
    await client.query(SCHEMA_SQL);

    // Seed staff accounts if not exist
    const ensureStaff = async (username, password, role, displayName) => {
      const res = await client.query("SELECT id FROM staff WHERE username=$1", [username]);
      if (res.rowCount > 0) return;
      const id = uuidv4();
      const hash = bcrypt.hashSync(password, 10);
      await client.query(
        "INSERT INTO staff(id, username, password_hash, role, display_name) VALUES($1,$2,$3,$4,$5)",
        [id, username, hash, role, displayName || username]
      );
    };

    // Default accounts (user may change later)
    await ensureStaff("AdminZola1998", "Sasfioka98", "admin", "Admin");
    // supervisors
    // passwords can be changed later in DB
    await ensureStaff("SUP_1", "JP*o$QDmIlU%MK7A", "supervisor", "Supervisor 1");
    await ensureStaff("SUP_2", "PNwpx%=2wv-98zvR", "supervisor", "Supervisor 2");
    await ensureStaff("SUP_3", "MS&i+W8=yt*av+-V", "supervisor", "Supervisor 3");

    // Operators OP_001..OP_010 (can add more)
    for (let i = 1; i <= 10; i++) {
      const u = `OP_${String(i).padStart(3, "0")}`;
      const pw = `Op!${String(i).padStart(3,"0")}_` + "K" + "9xR" + "pV"; // deterministic strong-ish
      await ensureStaff(u, pw, "operator", u);
    }

    // Ensure some default banned words list empty (no seed)
  });

  if (stripe) {
    try {
      await ensureStripePrices();
    } catch (e) {
      console.error("Stripe auto-setup failed:", e.message);
    }
  }
}

function signToken(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "7d" });
}

function authUser(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    const p = jwt.verify(token, process.env.JWT_SECRET);
    req.user = p;
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid token" });
  }
}

function authStaff(req, res, next) {
  const h = req.headers.authorization || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    const p = jwt.verify(token, process.env.JWT_SECRET);
    if (p.kind !== "staff") throw new Error("not staff");
    req.staff = p;
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid token" });
  }
}

async function isBanned(text) {
  if (!text) return null;
  const t = text.toLowerCase();
  const res = await pool.query("SELECT word FROM banned_words");
  for (const r of res.rows) {
    if (t.includes(String(r.word).toLowerCase())) return r.word;
  }
  return null;
}

// --- Stripe auto-price: create products/prices if missing, store price_id in DB.
const DEFAULT_PACKS = [
  { credits: 100, amountHuf: 3000 },
  { credits: 200, amountHuf: 6000 },
  { credits: 400, amountHuf: 10000 },
  { credits: 600, amountHuf: 12000 },
  { credits: 1000, amountHuf: 16000 },
  { credits: 1500, amountHuf: 20000 },
];

async function ensureStripePrices() {
  // Check DB first
  const existing = await pool.query("SELECT credits, amount_huf, price_id, active FROM stripe_prices WHERE active=true");
  const have = new Map(existing.rows.map(r => [String(r.credits), r.price_id]));
  for (const pack of DEFAULT_PACKS) {
    if (have.has(String(pack.credits))) continue;

    // Create Product + Price
    const product = await stripe.products.create({
      name: `${pack.credits} kredit`,
      metadata: { credits: String(pack.credits) }
    });
    const price = await stripe.prices.create({
      product: product.id,
      unit_amount: pack.amountHuf,
      currency: "huf",
    });

    await pool.query("INSERT INTO stripe_prices(credits, amount_huf, price_id, active) VALUES($1,$2,$3,true)", [pack.credits, pack.amountHuf, price.id]);
  }
}

async function getPriceIdByCredits(credits) {
  const res = await pool.query("SELECT price_id FROM stripe_prices WHERE credits=$1 AND active=true ORDER BY id DESC LIMIT 1", [credits]);
  if (res.rowCount === 0) return null;
  return res.rows[0].price_id;
}

// --- Public
app.get("/health", (req, res) => res.json({ ok: true, ts: nowIso() }));

// --- Auth (user)
app.post("/v1/auth/register", async (req, res) => {
  try {
    const { siteKey, email, password, nick, avatar, county, about } = req.body || {};
    if (!siteKey || !email || !password || !nick) return res.status(400).json({ error: "Missing fields" });

    const id = uuidv4();
    const hash = bcrypt.hashSync(String(password), 10);

    await withClient(async (client) => {
      await client.query(
        "INSERT INTO users(id, site_key, email, password_hash, nick, avatar, county, about, credits) VALUES($1,$2,$3,$4,$5,$6,$7,$8,0)",
        [id, siteKey, String(email).toLowerCase(), hash, nick, avatar || null, county || null, about || null]
      );
    });

    const token = signToken({ kind: "user", userId: id, siteKey });
    res.json({ token, user: { id, siteKey, email, nick, avatar, county, about, credits: 0 } });
  } catch (e) {
    if (String(e.message).includes("users_site_email_uq")) return res.status(409).json({ error: "Email already used" });
    console.error(e);
    res.status(500).json({ error: "Register failed" });
  }
});

app.post("/v1/auth/login", async (req, res) => {
  try {
    const { siteKey, email, password } = req.body || {};
    if (!siteKey || !email || !password) return res.status(400).json({ error: "Missing fields" });
    const q = await pool.query("SELECT * FROM users WHERE site_key=$1 AND email=$2", [siteKey, String(email).toLowerCase()]);
    if (q.rowCount === 0) return res.status(401).json({ error: "Invalid credentials" });
    const u = q.rows[0];
    if (!bcrypt.compareSync(String(password), u.password_hash)) return res.status(401).json({ error: "Invalid credentials" });
    const token = signToken({ kind: "user", userId: u.id, siteKey });
    res.json({ token, user: { id: u.id, siteKey, email: u.email, nick: u.nick, avatar: u.avatar, county: u.county, about: u.about, credits: u.credits } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Login failed" });
  }
});

app.get("/v1/auth/me", authUser, async (req, res) => {
  const { userId, siteKey } = req.user;
  const q = await pool.query("SELECT id,email,nick,avatar,county,about,credits FROM users WHERE id=$1 AND site_key=$2", [userId, siteKey]);
  if (q.rowCount === 0) return res.status(404).json({ error: "Not found" });
  res.json({ user: q.rows[0] });
});

// --- Profiles sync
app.post("/v1/site/sync-profiles", async (req, res) => {
  try {
    const { siteKey, profiles } = req.body || {};
    if (!siteKey || !Array.isArray(profiles)) return res.status(400).json({ error: "Missing siteKey/profiles" });
    // upsert in batches
    const batch = profiles.slice(0, 5000); // protect
    await withClient(async (client) => {
      await client.query("BEGIN");
      for (const p of batch) {
        if (!p) continue;
        const profileId = String(p.id || p.profileId || p.nick || uuidv4());
        const nick = String(p.nick || p.name || profileId).slice(0, 80);
        const avatar = p.avatar || p.photo || p.profilePhoto || null;
        const county = p.county || p.megye || null;
        const meta = p;
        await client.query(
          `INSERT INTO site_profiles(site_key, profile_id, nick, avatar, county, meta)
           VALUES($1,$2,$3,$4,$5,$6)
           ON CONFLICT(site_key, profile_id) DO UPDATE SET nick=EXCLUDED.nick, avatar=EXCLUDED.avatar, county=EXCLUDED.county, meta=EXCLUDED.meta`,
          [siteKey, profileId, nick, avatar, county, meta]
        );
      }
      await client.query("COMMIT");
    });
    res.json({ ok: true, count: batch.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Sync failed" });
  }
});

// --- Credits
app.get("/v1/credits/packages", async (req, res) => {
  try {
    // Return default packs (no priceId to frontend)
    res.json({ packs: DEFAULT_PACKS.map(p => ({ credits: p.credits, amountHuf: p.amountHuf })) });
  } catch (e) {
    res.status(500).json({ error: "Failed" });
  }
});

app.post("/v1/credits/checkout", authUser, async (req, res) => {
  try {
    if (!stripe) return res.status(500).json({ error: "Stripe not configured" });
    const { credits } = req.body || {};
    const c = parseInt(credits, 10);
    if (!DEFAULT_PACKS.find(p => p.credits === c)) return res.status(400).json({ error: "Invalid pack" });

    const { userId, siteKey } = req.user;
    const priceId = await getPriceIdByCredits(c);
    if (!priceId) {
      await ensureStripePrices();
    }
    const priceId2 = await getPriceIdByCredits(c);
    if (!priceId2) return res.status(500).json({ error: "Stripe price not ready" });

    const successBase = process.env.STRIPE_SUCCESS_URL;
    const cancelBase = process.env.STRIPE_CANCEL_URL;
    if (!successBase || !cancelBase) return res.status(500).json({ error: "Missing STRIPE_SUCCESS_URL/STRIPE_CANCEL_URL" });

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{ price: priceId2, quantity: 1 }],
      success_url: `${successBase}?site=${encodeURIComponent(siteKey)}`,
      cancel_url: `${cancelBase}?site=${encodeURIComponent(siteKey)}`,
      metadata: { userId, siteKey, credits: String(c) }
    });

    res.json({ url: session.url });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Checkout failed" });
  }
});

// --- Stripe redirects back to correct site
app.get("/stripe/success", async (req, res) => {
  const site = String(req.query.site || "");
  const target = site === "szerelmesszivek" ? process.env.SITE_SZERELMESSZIVEK_URL : process.env.SITE_FORRORANDI_URL;
  if (!target) return res.status(200).send("OK");
  res.redirect(target);
});
app.get("/stripe/cancel", async (req, res) => {
  const site = String(req.query.site || "");
  const target = site === "szerelmesszivek" ? process.env.SITE_SZERELMESSZIVEK_URL : process.env.SITE_FORRORANDI_URL;
  if (!target) return res.status(200).send("OK");
  res.redirect(target);
});

// --- Chat user send / fetch
async function getOrCreateConversation(client, siteKey, userId, profileId) {
  const q = await client.query("SELECT id, assigned_staff_id, status FROM conversations WHERE site_key=$1 AND user_id=$2 AND profile_id=$3 AND status='open' LIMIT 1", [siteKey, userId, profileId]);
  if (q.rowCount > 0) return q.rows[0];
  const id = uuidv4();
  await client.query("INSERT INTO conversations(id, site_key, user_id, profile_id, status) VALUES($1,$2,$3,$4,'open')", [id, siteKey, userId, profileId]);
  return { id, assigned_staff_id: null, status: "open" };
}

async function pickOnlineOperator(client) {
  // online within last 45 seconds
  const q = await client.query(`
    SELECT s.id
    FROM staff s
    JOIN staff_online o ON o.staff_id=s.id
    WHERE s.role='operator' AND o.last_seen > NOW() - INTERVAL '45 seconds'
    ORDER BY o.last_seen DESC
    LIMIT 1
  `);
  if (q.rowCount === 0) return null;
  return q.rows[0].id;
}

app.post("/v1/chat/send", authUser, async (req, res) => {
  try {
    const { userId, siteKey } = req.user;
    const { toProfileId, text, userSnapshot, profileSnapshot, msgType } = req.body || {};
    if (!toProfileId || !text) return res.status(400).json({ error: "Missing toProfileId/text" });

    // banned words on user side? optional
    const banned = await isBanned(text);
    if (banned) return res.status(400).json({ error: "Banned word", word: banned });

    const out = await withClient(async (client) => {
      await client.query("BEGIN");

      // update user snapshot fields
      if (userSnapshot) {
        const { avatar, county, nick, about } = userSnapshot;
        await client.query("UPDATE users SET avatar=COALESCE($1,avatar), county=COALESCE($2,county), nick=COALESCE($3,nick), about=COALESCE($4,about) WHERE id=$5", [avatar||null, county||null, nick||null, about||null, userId]);
      }
      // upsert profile snapshot
      if (profileSnapshot) {
        const profileId = String(toProfileId);
        const nick = String(profileSnapshot.nick || profileSnapshot.name || profileId).slice(0,80);
        const avatar = profileSnapshot.avatar || profileSnapshot.photo || null;
        const county = profileSnapshot.county || profileSnapshot.megye || null;
        await client.query(
          `INSERT INTO site_profiles(site_key, profile_id, nick, avatar, county, meta)
           VALUES($1,$2,$3,$4,$5,$6)
           ON CONFLICT(site_key, profile_id) DO UPDATE SET nick=EXCLUDED.nick, avatar=EXCLUDED.avatar, county=EXCLUDED.county, meta=EXCLUDED.meta`,
          [siteKey, profileId, nick, avatar, county, profileSnapshot]
        );
      }

      const conv = await getOrCreateConversation(client, siteKey, userId, String(toProfileId));

      // ensure assigned operator
      if (!conv.assigned_staff_id) {
        const opId = await pickOnlineOperator(client);
        if (opId) {
          await client.query("UPDATE conversations SET assigned_staff_id=$1, updated_at=NOW() WHERE id=$2", [opId, conv.id]);
          conv.assigned_staff_id = opId;
        }
      }

      // insert message
      const msgId = uuidv4();
      await client.query(
        `INSERT INTO messages(id, conversation_id, site_key, from_kind, from_id, to_kind, to_id, text, msg_type, visible_to_user, meta)
         VALUES($1,$2,$3,'user',$4,'profile',$5,$6,$7,true,$8)`,
        [msgId, conv.id, siteKey, userId, String(toProfileId), text, msgType || "text", { userSnapshot, profileSnapshot }]
      );

      await client.query("UPDATE conversations SET updated_at=NOW() WHERE id=$1", [conv.id]);

      await client.query("COMMIT");
      return { conversationId: conv.id, messageId: msgId, assignedStaffId: conv.assigned_staff_id };
    });

    res.json({ ok: true, ...out });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Send failed" });
  }
});

app.get("/v1/chat/thread", authUser, async (req, res) => {
  try {
    const { userId, siteKey } = req.user;
    const { profileId } = req.query;
    if (!profileId) return res.status(400).json({ error: "Missing profileId" });
    const q = await pool.query("SELECT id FROM conversations WHERE site_key=$1 AND user_id=$2 AND profile_id=$3 AND status='open' ORDER BY updated_at DESC LIMIT 1", [siteKey, userId, String(profileId)]);
    if (q.rowCount === 0) return res.json({ messages: [] });
    const convId = q.rows[0].id;
    const m = await pool.query("SELECT id, from_kind, from_id, to_kind, to_id, text, ts, msg_type FROM messages WHERE conversation_id=$1 AND visible_to_user=true ORDER BY ts ASC LIMIT 500", [convId]);
    res.json({ conversationId: convId, messages: m.rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed" });
  }
});

// Poke trigger
function pseudoPokeText(siteKey, idx) {
  const a = ["Szia", "Helló", "Psszt", "Na", "Hé", "Puszi", "Csá", "Sziaaa"];
  const b = ["csak benéztem", "megakadt rajtad a szemem", "iszonyú csinos vagy", "kíváncsi lettem rád", "van kedved dumálni?", "mire vágysz ma?", "dobnál egy mosolyt?"];
  const c = ["😉", "🔥", "❤️", "😏", "✨", "💋", "🥳", "😇"];
  const t = `${a[idx%a.length]}! ${b[(idx*7)%b.length]} ${c[(idx*13)%c.length]} #${(idx+1)}`;
  return `${siteKey.toUpperCase()} ${t}`;
}

app.post("/v1/poke/trigger", authUser, async (req, res) => {
  try {
    const { userId, siteKey } = req.user;
    const { county } = req.body || {};
    const user = await pool.query("SELECT county FROM users WHERE id=$1", [userId]);
    const cty = county || (user.rowCount ? user.rows[0].county : null);

    const profs = await pool.query(
      "SELECT profile_id, nick, avatar, meta FROM site_profiles WHERE site_key=$1 AND ($2::text IS NULL OR county=$2) ORDER BY profile_id ASC LIMIT 50",
      [siteKey, cty]
    );
    const pick = profs.rows.slice(0, 4);
    if (pick.length === 0) return res.json({ ok: true, sent: 0 });

    await withClient(async (client) => {
      await client.query("BEGIN");
      let idx = Math.floor(Math.random()*40000);
      for (const pr of pick) {
        const conv = await getOrCreateConversation(client, siteKey, userId, pr.profile_id);
        const msgId = uuidv4();
        await client.query(
          `INSERT INTO messages(id, conversation_id, site_key, from_kind, from_id, to_kind, to_id, text, msg_type, visible_to_user, meta)
           VALUES($1,$2,$3,'profile',$4,'user',$5,$6,'poke',true,$7)`,
          [msgId, conv.id, siteKey, pr.profile_id, userId, pseudoPokeText(siteKey, idx++), { poke: true, profile: pr.meta }]
        );
        await client.query("UPDATE conversations SET updated_at=NOW() WHERE id=$1", [conv.id]);
      }
      await client.query("COMMIT");
    });

    res.json({ ok: true, sent: pick.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Poke failed" });
  }
});

// Favorite event
app.post("/v1/events/favorite", authUser, async (req, res) => {
  try {
    const { userId, siteKey } = req.user;
    const { profileId, profileSnapshot } = req.body || {};
    if (!profileId) return res.status(400).json({ error: "Missing profileId" });

    await withClient(async (client) => {
      await client.query("BEGIN");
      const conv = await getOrCreateConversation(client, siteKey, userId, String(profileId));
      const msgId = uuidv4();
      await client.query(
        `INSERT INTO messages(id, conversation_id, site_key, from_kind, from_id, to_kind, to_id, text, msg_type, visible_to_user, meta)
         VALUES($1,$2,$3,'system',NULL,'operator',NULL,$4,'favorite',false,$5)`,
        [msgId, conv.id, siteKey, `Kedvenc jelölés: a felhasználó kedvencnek jelölt egy profilt. Reagálj rá / köszönd meg!`, { favorite: true, profileId, profileSnapshot }]
      );
      await client.query("UPDATE conversations SET updated_at=NOW() WHERE id=$1", [conv.id]);
      await client.query("COMMIT");
    });

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Favorite failed" });
  }
});

// --- Staff auth + operator workflow
app.post("/v1/staff/login", async (req, res) => {
  try {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: "Missing fields" });
    const q = await pool.query("SELECT * FROM staff WHERE username=$1", [String(username)]);
    if (q.rowCount === 0) return res.status(401).json({ error: "Invalid credentials" });
    const s = q.rows[0];
    if (!bcrypt.compareSync(String(password), s.password_hash)) return res.status(401).json({ error: "Invalid credentials" });
    const token = signToken({ kind: "staff", staffId: s.id, role: s.role, username: s.username });
    res.json({ token, staff: { id: s.id, username: s.username, role: s.role, displayName: s.display_name } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Login failed" });
  }
});

app.post("/v1/staff/heartbeat", authStaff, async (req, res) => {
  try {
    const { staffId } = req.staff;
    await pool.query(
      `INSERT INTO staff_online(staff_id, last_seen) VALUES($1, NOW())
       ON CONFLICT(staff_id) DO UPDATE SET last_seen=NOW()`,
      [staffId]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed" });
  }
});

app.get("/v1/operator/next", authStaff, async (req, res) => {
  try {
    if (req.staff.role !== "operator") return res.status(403).json({ error: "Not operator" });
    const staffId = req.staff.staffId;

    // Claim next conversation: either already assigned to this operator and has unread, or pending/unassigned
    const out = await withClient(async (client) => {
      await client.query("BEGIN");

      // find assigned open conversation with latest update
      let q = await client.query(
        `SELECT id, site_key, user_id, profile_id, assigned_staff_id
         FROM conversations
         WHERE status='open' AND assigned_staff_id=$1
         ORDER BY updated_at ASC
         LIMIT 1
         FOR UPDATE`,
        [staffId]
      );

      if (q.rowCount === 0) {
        // claim an unassigned conversation
        q = await client.query(
          `SELECT id, site_key, user_id, profile_id
           FROM conversations
           WHERE status='open' AND assigned_staff_id IS NULL
           ORDER BY updated_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`
        );
        if (q.rowCount === 0) {
          await client.query("COMMIT");
          return null;
        }
        const convId = q.rows[0].id;
        await client.query("UPDATE conversations SET assigned_staff_id=$1, updated_at=NOW() WHERE id=$2", [staffId, convId]);
      }

      const conv = q.rows[0];
      const user = await client.query("SELECT id, email, nick, avatar, county, about, credits FROM users WHERE id=$1", [conv.user_id]);
      const prof = await client.query("SELECT profile_id, nick, avatar, county, meta FROM site_profiles WHERE site_key=$1 AND profile_id=$2", [conv.site_key, conv.profile_id]);

      // fetch last 200 messages (operator sees also system/favorite, and poke label if replied)
      const msgs = await client.query(
        "SELECT id, from_kind, from_id, text, ts, msg_type, poke_replied, visible_to_user, meta FROM messages WHERE conversation_id=$1 ORDER BY ts ASC LIMIT 200",
        [conv.id]
      );

      await client.query("COMMIT");
      return {
        conversation: { id: conv.id, siteKey: conv.site_key, userId: conv.user_id, profileId: conv.profile_id },
        user: user.rowCount ? user.rows[0] : null,
        profile: prof.rowCount ? { id: prof.rows[0].profile_id, nick: prof.rows[0].nick, avatar: prof.rows[0].avatar, county: prof.rows[0].county, meta: prof.rows[0].meta } : null,
        messages: msgs.rows
      };
    });

    if (!out) return res.json({ waiting: true });

    res.json(out);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed" });
  }
});

app.post("/v1/operator/reply", authStaff, async (req, res) => {
  try {
    if (req.staff.role !== "operator" && req.staff.role !== "admin" && req.staff.role !== "supervisor") {
      return res.status(403).json({ error: "Not allowed" });
    }
    const { staffId, role } = req.staff;
    const { conversationId, text, asProfileId } = req.body || {};
    if (!conversationId || !text) return res.status(400).json({ error: "Missing fields" });

    const trimmed = String(text).trim();
    if (trimmed.length < 60 && role === "operator") return res.status(400).json({ error: "Min 60 characters" });

    const banned = await isBanned(trimmed);
    if (banned) return res.status(400).json({ error: "Banned word", word: banned });

    await withClient(async (client) => {
      await client.query("BEGIN");
      const c = await client.query("SELECT * FROM conversations WHERE id=$1 FOR UPDATE", [conversationId]);
      if (c.rowCount === 0) throw new Error("Conversation not found");
      const conv = c.rows[0];

      // Ensure assignment if operator
      if (role === "operator" && conv.assigned_staff_id && conv.assigned_staff_id !== staffId) {
        // don't allow other operator to reply
        throw new Error("Not assigned");
      }

      const msgId = uuidv4();
      const fromKind = asProfileId ? "profile" : "operator";
      const fromId = asProfileId ? String(asProfileId) : staffId;
      await client.query(
        `INSERT INTO messages(id, conversation_id, site_key, from_kind, from_id, to_kind, to_id, text, msg_type, visible_to_user, meta)
         VALUES($1,$2,$3,$4,$5,'user',$6,$7,'text',true,$8)`,
        [msgId, conversationId, conv.site_key, fromKind, fromId, conv.user_id, trimmed, { staffId, role, asProfileId: asProfileId || null }]
      );

      // after reply: release conversation (back to queue) to avoid stuck buffer
      await client.query("UPDATE conversations SET assigned_staff_id=NULL, updated_at=NOW() WHERE id=$1", [conversationId]);
      await client.query("COMMIT");
    });

    res.json({ ok: true });
  } catch (e) {
    const msg = String(e.message || "Reply failed");
    if (msg === "Not assigned") return res.status(409).json({ error: "Not assigned" });
    console.error(e);
    res.status(500).json({ error: "Reply failed" });
  }
});

// Internal staff chat
app.get("/v1/staff/chat", authStaff, async (req, res) => {
  const q = await pool.query(
    `SELECT c.id, c.text, c.ts, s.username, s.role
     FROM staff_chat c JOIN staff s ON s.id=c.from_staff_id
     ORDER BY c.ts DESC LIMIT 200`
  );
  res.json({ messages: q.rows.reverse() });
});

app.post("/v1/staff/chat", authStaff, async (req, res) => {
  const { text } = req.body || {};
  if (!text) return res.status(400).json({ error: "Missing text" });
  const banned = await isBanned(String(text));
  if (banned) return res.status(400).json({ error: "Banned word", word: banned });
  const id = uuidv4();
  await pool.query("INSERT INTO staff_chat(id, from_staff_id, text) VALUES($1,$2,$3)", [id, req.staff.staffId, String(text)]);
  res.json({ ok: true });
});

// Banned words admin endpoints
app.get("/v1/banned-words", authStaff, async (req, res) => {
  const q = await pool.query("SELECT word FROM banned_words ORDER BY word ASC");
  res.json({ words: q.rows.map(r => r.word) });
});
app.post("/v1/banned-words", authStaff, async (req, res) => {
  if (req.staff.role === "operator") return res.status(403).json({ error: "Not allowed" });
  const { word } = req.body || {};
  if (!word) return res.status(400).json({ error: "Missing word" });
  await pool.query("INSERT INTO banned_words(word) VALUES($1) ON CONFLICT(word) DO NOTHING", [String(word).trim()]);
  res.json({ ok: true });
});
app.delete("/v1/banned-words", authStaff, async (req, res) => {
  if (req.staff.role === "operator") return res.status(403).json({ error: "Not allowed" });
  const { word } = req.body || {};
  if (!word) return res.status(400).json({ error: "Missing word" });
  await pool.query("DELETE FROM banned_words WHERE word=$1", [String(word).trim()]);
  res.json({ ok: true });
});

initDbAndSeed().then(() => {
  app.listen(PORT, () => console.log(`API listening on ${PORT}`));
}).catch((e) => {
  console.error("Fatal init error:", e);
  app.listen(PORT, () => console.log(`API listening on ${PORT} (without DB init)`));
});
