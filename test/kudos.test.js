import assert from "node:assert/strict";
import test from "node:test";
import request from "supertest";
import { createDatabase } from "../db.js";
import { createApp } from "../server.js";

const users = {
  employee: { id: "employee-1", name: "Alex Morgan", email: "alex@example.test", isAdmin: false },
  colleague: { id: "employee-2", name: "Maya Chen", email: "maya@example.test", isAdmin: false },
  admin: { id: "admin-1", name: "Admin User", email: "admin@example.test", isAdmin: true }
};

function createTestApp(user) {
  const db = createDatabase(":memory:");
  const insertUser = db.prepare("INSERT INTO users (id, oidc_sub, display_name, email) VALUES (?, ?, ?, ?)");
  Object.values(users).forEach((entry) => insertUser.run(entry.id, entry.id, entry.name, entry.email));
  const sessionMiddleware = (req, _res, next) => {
    if (user) req.session = { user };
    next();
  };
  const app = createApp({ db, appBaseUrl: "http://localhost", sessionMiddleware });
  return { app, db };
}

test("registered colleague list excludes the signed-in user and submissions reject self-recognition", async () => {
  const { app, db } = createTestApp(users.employee);
  try {
    const colleagues = await request(app).get("/api/users").expect(200);
    assert.deepEqual(colleagues.body.map((user) => user.id), ["admin-1", "employee-2"]);

    await request(app)
      .post("/api/kudos")
      .set("Origin", "http://localhost")
      .send({ recipientId: users.employee.id, message: "Self kudos" })
      .expect(400, { error: "You cannot send kudos to yourself." });

    await request(app)
      .post("/api/kudos")
      .set("Origin", "http://localhost")
      .send({ recipientId: "unknown", message: "Thanks!" })
      .expect(400, { error: "Recipient is not a registered colleague." });

    await request(app)
      .post("/api/kudos")
      .set("Origin", "http://localhost")
      .send({ recipientId: users.colleague.id, message: "   " })
      .expect(400, { error: "Message must contain 1 to 240 non-blank characters." });
    await request(app)
      .post("/api/kudos")
      .set("Origin", "http://localhost")
      .send({ recipientId: users.colleague.id, message: "x".repeat(241) })
      .expect(400, { error: "Message must contain 1 to 240 non-blank characters." });

    const created = await request(app)
      .post("/api/kudos")
      .set("Origin", "http://localhost")
      .send({ recipientId: users.colleague.id, message: "  Thanks for your help!  ", giverUserId: users.admin.id })
      .expect(201);
    assert.equal(created.body.message, "Thanks for your help!");
    assert.equal(created.body.from, users.employee.name);
    assert.equal(created.body.to, users.colleague.name);
    assert.equal(created.body.isVisible, true);

    const row = db.prepare("SELECT giver_user_id, is_visible FROM kudos WHERE id = ?").get(created.body.id);
    assert.equal(row.giver_user_id, users.employee.id);
    assert.equal(row.is_visible, 1);

    db.prepare(`
      INSERT INTO kudos (id, giver_user_id, recipient_user_id, message, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run("older-kudos", users.employee.id, users.admin.id, "Older recognition", new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString());
    const recent = await request(app).get("/api/kudos?since=week").expect(200);
    assert.deepEqual(recent.body.entries.map((entry) => entry.id), [created.body.id]);
    assert.equal(recent.body.stats.kudosCount, 2);
  } finally {
    db.close();
  }
});

test("only administrators can hide or permanently delete kudos", async () => {
  const normal = createTestApp(users.employee);
  const admin = createApp({
    db: normal.db,
    appBaseUrl: "http://localhost",
    sessionMiddleware: (req, _res, next) => {
      req.session = { user: users.admin };
      next();
    }
  });

  try {
    const created = await request(normal.app)
      .post("/api/kudos")
      .set("Origin", "http://localhost")
      .send({ recipientId: users.colleague.id, message: "Great work!" })
      .expect(201);
    const hidePath = `/api/admin/kudos/${created.body.id}/hide`;
    const deletePath = `/api/admin/kudos/${created.body.id}`;

    await request(normal.app)
      .get("/api/admin/kudos")
      .expect(403);
    await request(normal.app)
      .post(hidePath)
      .set("Origin", "http://localhost")
      .expect(403);

    await request(admin).get("/api/admin/kudos").expect(200);
    await request(admin)
      .post(hidePath)
      .set("Origin", "http://localhost")
      .expect(200, { id: created.body.id, isVisible: false });

    const publicFeed = await request(normal.app).get("/api/kudos").expect(200);
    assert.deepEqual(publicFeed.body.entries, []);
    assert.equal(publicFeed.body.stats.kudosCount, 0);

    const moderationFeed = await request(admin).get("/api/admin/kudos").expect(200);
    assert.equal(moderationFeed.body[0].isVisible, false);

    await request(normal.app)
      .delete(deletePath)
      .set("Origin", "http://localhost")
      .expect(403);
    await request(admin)
      .delete(deletePath)
      .set("Origin", "http://localhost")
      .expect(204);
    await request(admin).get("/api/admin/kudos").expect(200, []);
  } finally {
    normal.db.close();
  }
});

test("API routes reject unauthenticated requests", async () => {
  const { app, db } = createTestApp(null);
  try {
    await request(app).get("/api/me").expect(401);
    await request(app).get("/api/kudos").expect(401);
  } finally {
    db.close();
  }
});
