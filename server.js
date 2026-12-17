import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import session from "express-session";
import * as oidc from "openid-client";
import { createDatabase } from "./db.js";

const ROOT = dirname(fileURLToPath(import.meta.url));

class SQLiteSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.getStatement = db.prepare("SELECT sess, expires_at FROM web_sessions WHERE sid = ?");
    this.setStatement = db.prepare(`
      INSERT INTO web_sessions (sid, sess, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires_at = excluded.expires_at
    `);
    this.destroyStatement = db.prepare("DELETE FROM web_sessions WHERE sid = ?");
    this.deleteExpiredStatement = db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?");
  }

  get(sid, callback) {
    try {
      const row = this.getStatement.get(sid);
      if (!row) return callback(null, null);
      if (row.expires_at <= Date.now()) {
        this.destroyStatement.run(sid);
        return callback(null, null);
      }
      callback(null, JSON.parse(row.sess));
    } catch (error) {
      callback(error);
    }
  }

  set(sid, value, callback = () => {}) {
    try {
      const expiresAt = value.cookie?.expires
        ? new Date(value.cookie.expires).getTime()
        : Date.now() + 24 * 60 * 60 * 1000;
      this.deleteExpiredStatement.run(Date.now());
      this.setStatement.run(sid, JSON.stringify(value), expiresAt);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  destroy(sid, callback = () => {}) {
    try {
      this.destroyStatement.run(sid);
      callback(null);
    } catch (error) {
      callback(error);
    }
  }

  touch(sid, value, callback = () => {}) {
    this.set(sid, value, callback);
  }
}

function getClaim(claims, claimPath) {
  return claimPath.split(".").reduce((value, part) => value?.[part], claims);
}

function claimMatches(value, expected) {
  return Array.isArray(value) ? value.includes(expected) : value === expected;
}

function createSessionMiddleware(db, sessionSecret, appBaseUrl) {
  return session({
    name: "kindred.sid",
    secret: sessionSecret,
    store: new SQLiteSessionStore(db),
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: new URL(appBaseUrl).protocol === "https:",
      maxAge: 8 * 60 * 60 * 1000
    }
  });
}

function requireAuthentication(req, res, next) {
  if (!req.session?.user) {
    return res.status(401).json({ error: "Authentication required." });
  }
  req.user = req.session.user;
  next();
}

function requireAdministrator(req, res, next) {
  if (!req.user?.isAdmin) {
    return res.status(403).json({ error: "Administrator access required." });
  }
  next();
}

function requireSameOrigin(appBaseUrl) {
  const expectedOrigin = new URL(appBaseUrl).origin;
  return (req, res, next) => {
    if (req.get("origin") !== expectedOrigin) {
      return res.status(403).json({ error: "Request origin is not allowed." });
    }
    next();
  };
}

function readPublicKudos(db, since) {
  const weekStart = since === "week"
    ? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    : null;
  const rows = weekStart
    ? db.prepare(`
        SELECT k.id, k.message, k.created_at AS createdAt,
               g.display_name AS "from", r.display_name AS "to"
        FROM kudos k
        JOIN users g ON g.id = k.giver_user_id
        JOIN users r ON r.id = k.recipient_user_id
        WHERE k.is_visible = TRUE AND k.created_at >= ?
        ORDER BY k.created_at DESC
      `).all(weekStart)
    : db.prepare(`
        SELECT k.id, k.message, k.created_at AS createdAt,
               g.display_name AS "from", r.display_name AS "to"
        FROM kudos k
        JOIN users g ON g.id = k.giver_user_id
        JOIN users r ON r.id = k.recipient_user_id
        WHERE k.is_visible = TRUE
        ORDER BY k.created_at DESC
      `).all();
  const stats = db.prepare(`
    SELECT COUNT(*) AS kudosCount, COUNT(DISTINCT recipient_user_id) AS peopleCount
    FROM kudos
    WHERE is_visible = TRUE
  `).get();
  return { entries: rows, stats };
}

function readModerationKudos(db) {
  return db.prepare(`
    SELECT k.id, k.message, k.created_at AS createdAt, k.is_visible AS isVisible,
           g.display_name AS "from", r.display_name AS "to"
    FROM kudos k
    JOIN users g ON g.id = k.giver_user_id
    JOIN users r ON r.id = k.recipient_user_id
    ORDER BY k.created_at DESC
  `).all().map((entry) => ({ ...entry, isVisible: Boolean(entry.isVisible) }));
}

export function createApp({
  db,
  oidcConfig = null,
  appBaseUrl = process.env.APP_BASE_URL || "http://localhost:3000",
  adminClaim = process.env.OIDC_ADMIN_CLAIM || "",
  adminValue = process.env.OIDC_ADMIN_VALUE || "",
  sessionSecret = process.env.SESSION_SECRET,
  sessionMiddleware = null
}) {
  const app = express();
  app.disable("x-powered-by");
  if (process.env.TRUST_PROXY_HOPS) {
    const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS);
    if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1) {
      throw new Error("TRUST_PROXY_HOPS must be a positive integer.");
    }
    app.set("trust proxy", trustProxyHops);
  }
  app.use(express.json({ limit: "8kb" }));
  if (!sessionMiddleware && (!sessionSecret || sessionSecret.length < 32)) {
    throw new Error("A SESSION_SECRET of at least 32 characters is required.");
  }
  app.use(sessionMiddleware || createSessionMiddleware(db, sessionSecret, appBaseUrl));
  app.use((req, _res, next) => {
    req.user = req.session?.user || null;
    next();
  });

  const sameOrigin = requireSameOrigin(appBaseUrl);

  app.get("/auth/login", async (req, res, next) => {
    if (!oidcConfig) return res.status(503).send("OIDC is not configured.");
    try {
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      req.session.oidc = { codeVerifier, state, nonce };
      await new Promise((resolve, reject) => {
        req.session.save((error) => error ? reject(error) : resolve());
      });

      const authorizationUrl = oidc.buildAuthorizationUrl(oidcConfig, {
        redirect_uri: new URL("/auth/callback", appBaseUrl).href,
        scope: "openid profile email",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        nonce
      });
      res.redirect(authorizationUrl.href);
    } catch (error) {
      next(error);
    }
  });

  app.get("/auth/callback", async (req, res, next) => {
    if (!oidcConfig) return res.status(503).send("OIDC is not configured.");
    try {
      const transaction = req.session?.oidc;
      if (!transaction) return res.status(400).send("Sign-in session is missing or expired.");
      const callbackUrl = new URL(req.originalUrl, appBaseUrl);
      const tokenSet = await oidc.authorizationCodeGrant(oidcConfig, callbackUrl, {
        pkceCodeVerifier: transaction.codeVerifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce
      });
      const claims = tokenSet.claims();
      if (!claims?.sub) return res.status(401).send("The identity provider did not return a user subject.");

      const displayName = claims.name || claims.preferred_username || claims.email || claims.sub;
      const email = typeof claims.email === "string" ? claims.email : null;
      const existing = db.prepare("SELECT id FROM users WHERE oidc_sub = ?").get(claims.sub);
      const userId = existing?.id || randomUUID();
      db.prepare(`
        INSERT INTO users (id, oidc_sub, display_name, email) VALUES (?, ?, ?, ?)
        ON CONFLICT(oidc_sub) DO UPDATE SET
          display_name = excluded.display_name,
          email = excluded.email
      `).run(userId, claims.sub, displayName, email);

      const isAdmin = claimMatches(getClaim(claims, adminClaim), adminValue);
      await new Promise((resolve, reject) => {
        req.session.regenerate((error) => error ? reject(error) : resolve());
      });
      req.session.user = { id: userId, name: displayName, email, isAdmin };
      await new Promise((resolve, reject) => {
        req.session.save((error) => error ? reject(error) : resolve());
      });
      res.redirect("/");
    } catch (error) {
      next(error);
    }
  });

  app.post("/auth/logout", sameOrigin, (req, res, next) => {
    req.session.destroy((error) => {
      if (error) return next(error);
      res.clearCookie("kindred.sid", {
        httpOnly: true,
        sameSite: "lax",
        secure: new URL(appBaseUrl).protocol === "https:"
      });
      res.status(204).end();
    });
  });

  app.get("/api/me", requireAuthentication, (req, res) => {
    res.json({
      id: req.user.id,
      name: req.user.name,
      email: req.user.email,
      isAdmin: Boolean(req.user.isAdmin)
    });
  });

  app.get("/api/users", requireAuthentication, (req, res) => {
    const users = db.prepare(`
      SELECT id, display_name AS name
      FROM users
      WHERE id != ?
      ORDER BY display_name COLLATE NOCASE
    `).all(req.user.id);
    res.json(users);
  });

  app.get("/api/kudos", requireAuthentication, (req, res) => {
    if (req.query.since && req.query.since !== "week") {
      return res.status(400).json({ error: "Unsupported feed time filter." });
    }
    res.json(readPublicKudos(db, req.query.since));
  });

  app.post("/api/kudos", requireAuthentication, sameOrigin, (req, res) => {
    const recipientId = typeof req.body?.recipientId === "string" ? req.body.recipientId : "";
    const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
    if (!recipientId) return res.status(400).json({ error: "Choose a registered colleague." });
    if (recipientId === req.user.id) {
      return res.status(400).json({ error: "You cannot send kudos to yourself." });
    }
    if (!message || message.length > 240) {
      return res.status(400).json({ error: "Message must contain 1 to 240 non-blank characters." });
    }
    if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(recipientId)) {
      return res.status(400).json({ error: "Recipient is not a registered colleague." });
    }

    const id = randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO kudos (id, giver_user_id, recipient_user_id, message, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, req.user.id, recipientId, message, createdAt);
    res.status(201).json({
      id,
      from: req.user.name,
      to: db.prepare("SELECT display_name FROM users WHERE id = ?").get(recipientId).display_name,
      message,
      createdAt,
      isVisible: true
    });
  });

  app.get("/api/admin/kudos", requireAuthentication, requireAdministrator, (_req, res) => {
    res.json(readModerationKudos(db));
  });

  app.post("/api/admin/kudos/:id/hide", requireAuthentication, requireAdministrator, sameOrigin, (req, res) => {
    const result = db.prepare("UPDATE kudos SET is_visible = FALSE WHERE id = ?").run(req.params.id);
    if (result.changes === 0) return res.status(404).json({ error: "Kudos not found." });
    res.json({ id: req.params.id, isVisible: false });
  });

  app.delete("/api/admin/kudos/:id", requireAuthentication, requireAdministrator, sameOrigin, (req, res) => {
    const result = db.prepare("DELETE FROM kudos WHERE id = ?").run(req.params.id);
    if (result.changes === 0) return res.status(404).json({ error: "Kudos not found." });
    res.status(204).end();
  });

  app.get("/", async (_req, res, next) => {
    try {
      res.type("html").send(await readFile(join(ROOT, "index.html")));
    } catch (error) {
      next(error);
    }
  });

  app.get("/styles.css", async (_req, res, next) => {
    try {
      res.type("css").send(await readFile(join(ROOT, "styles.css")));
    } catch (error) {
      next(error);
    }
  });

  app.get("/app.js", async (_req, res, next) => {
    try {
      res.type("javascript").send(await readFile(join(ROOT, "app.js")));
    } catch (error) {
      next(error);
    }
  });

  app.use((error, _req, res, _next) => {
    console.error("Request failed.", error);
    if (res.headersSent) return;
    if (error.status === 400 || error.status === 413) {
      return res.status(error.status).json({ error: "Invalid request body." });
    }
    res.status(500).json({ error: "An unexpected server error occurred." });
  });

  return app;
}

function loadConfiguration() {
  const required = [
    "APP_BASE_URL",
    "OIDC_ISSUER",
    "OIDC_CLIENT_ID",
    "OIDC_ADMIN_CLAIM",
    "OIDC_ADMIN_VALUE",
    "SESSION_SECRET"
  ];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) {
    throw new Error(`Missing required environment settings: ${missing.join(", ")}. Copy .env.example to .env and configure it.`);
  }
  if (process.env.SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET must contain at least 32 characters.");
  }
  const baseUrl = new URL(process.env.APP_BASE_URL);
  const issuerUrl = new URL(process.env.OIDC_ISSUER);
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.pathname !== "/" || baseUrl.search || baseUrl.hash) {
    throw new Error("APP_BASE_URL must be an origin URL without a path, query, or fragment.");
  }
  if (process.env.NODE_ENV === "production" && baseUrl.protocol !== "https:") {
    throw new Error("APP_BASE_URL must use HTTPS in production.");
  }
  if (process.env.NODE_ENV === "production" && issuerUrl.protocol !== "https:") {
    throw new Error("OIDC_ISSUER must use HTTPS in production.");
  }
  if (process.env.TRUST_PROXY_HOPS) {
    const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS);
    if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1) {
      throw new Error("TRUST_PROXY_HOPS must be a positive integer.");
    }
  }
  return { baseUrl, issuerUrl };
}

async function start() {
  const { baseUrl, issuerUrl } = loadConfiguration();
  const db = createDatabase();
  const oidcConfig = await oidc.discovery(
    issuerUrl,
    process.env.OIDC_CLIENT_ID,
    process.env.OIDC_CLIENT_SECRET
      ? { client_secret: process.env.OIDC_CLIENT_SECRET }
      : undefined
  );
  const app = createApp({ db, oidcConfig, appBaseUrl: baseUrl.href });
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    console.log(`Kudos listening at ${baseUrl.origin}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  start().catch((error) => {
    console.error("Could not start Kudos.", error);
    process.exitCode = 1;
  });
}
