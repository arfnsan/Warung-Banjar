const path = require("path");
const config = require("../backend/src/config");
const { initDb } = require("../backend/src/db");
const { seed } = require("../backend/src/seed");
const { createApp } = require("../backend/src/app");
const { hashPassword } = require("../backend/src/auth");

let appPromise = null;

async function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const runtimeConfig = {
        ...config,
        env: process.env.NODE_ENV || "production",
        staticDir: path.resolve(__dirname, ".."),
      };
      if (process.env.VERCEL && !runtimeConfig.databaseUrl) {
        throw new Error(
          "DATABASE_URL belum disetel di Environment Variables Vercel. Tambahkan link PostgreSQL Supabase (port 6543).",
        );
      }
      const db = await initDb(runtimeConfig);
      await seed(db);

      const existingAdmin = await db.get(
        "SELECT id FROM users WHERE username = 'ADMIN'",
      );
      if (!existingAdmin) {
        const hash = await hashPassword(
          process.env.ADMIN_DEFAULT_PASSWORD || "admin12345",
        );
        await db.run(
          "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')",
          "ADMIN",
          hash,
        );
      } else {
        await db.run("UPDATE users SET role = 'admin' WHERE username = 'ADMIN'");
      }

      return createApp(db, runtimeConfig);
    })().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

module.exports = async (req, res) => {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (err) {
    console.error("[Warban Vercel Error]", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          error: "startup_error",
          message: err && err.message ? err.message : String(err),
        }),
      );
    }
  }
};
