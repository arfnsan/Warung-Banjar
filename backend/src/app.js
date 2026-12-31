const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const compression = require("compression");
const path = require("path");
const fs = require("fs");

const {
  apiLimiter,
  notFound,
  errorHandler,
} = require("./middleware");
const publicRoutes = require("./routes/public");
const ordersRoutes = require("./routes/orders");
const reservationRoutes = require("./routes/reservations");
const engagementRoutes = require("./routes/engagement");
const adminRoutes = require("./routes/admin");
const { auth } = require("./auth");
const { productCache } = require("./product-cache");
const { createModels } = require("./models");

/**
 * Bangun aplikasi Express. Dipisah dari server.js supaya mudah dites.
 * @param {import('better-sqlite3').Database} db
 * @param {object} config
 */
function createApp(db, config) {
  const app = express();
  app.locals.models =
    !db.isPg && db.name && db.name !== ":memory:" ? createModels(db.name) : null;
  app.locals.productCache = !db.isPg ? productCache(db, config.redisUrl) : null;
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // di belakang Nginx/Cloudflare/Railway dsb, agar rate-limit membaca IP asli

  // CSP dimatikan karena frontend memakai inline script/style + CDN (Google Fonts, YouTube).
  // Kencangkan nanti kalau semua aset sudah lokal.
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  app.use(compression());

  if (config.corsOrigins.length) {
    app.use(
      "/api",
      cors({
        origin: config.corsOrigins,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        allowedHeaders: ["Content-Type", "Authorization"],
        maxAge: 600,
      }),
    );
  }
  app.use("/api", express.json({ limit: "50kb" }));
  app.use("/api", apiLimiter);
  const login = auth(db, config);
  app.use("/api/auth", login.router);
  if (config.staticDir) app.use("/api", login.requireLogin);

  // Endpoint Event Tracking (GA4-style Funnel)
  app.post('/api/track', async (req, res, next) => {
    try {
      const { session_id, event_name, item_slug, value } = req.body || {};
      const allowed = ['page_view', 'view_item', 'add_to_cart', 'begin_checkout', 'purchase'];
      if (!session_id || !allowed.includes(event_name)) {
        return res.status(400).json({ ok: false });
      }
      await db.run(
        'INSERT INTO analytics_events (session_id, event_name, item_slug, value) VALUES (?, ?, ?, ?)',
        String(session_id).slice(0, 64), event_name, item_slug ? String(item_slug).slice(0, 80) : null, Number(value) || 0,
      );
      res.status(201).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.use("/api", publicRoutes(db, config));
  app.use("/api/orders", ordersRoutes(db, config));
  app.use("/api/reservations", reservationRoutes(db));
  app.use("/api", engagementRoutes(db));
  app.use("/api/admin", login.requireAdminRole, adminRoutes(db));
  app.use("/api", notFound);

  // Sajikan frontend statis. Hanya folder/file frontend yang di-whitelist, supaya
  // backend/ (.env, database) TIDAK pernah ikut terekspos.
  const root = config.staticDir;
  if (root && fs.existsSync(path.join(root, "index.html"))) {
    for (const dir of ["css", "js", "img", "webfonts"]) {
      app.use(
        `/${dir}`,
        express.static(path.join(root, dir), {
          maxAge: config.env === "production" ? "7d" : 0,
          dotfiles: "deny",
        }),
      );
    }
    app.get("/login.html", (_req, res) =>
      res.sendFile(path.join(root, "login.html")),
    );
    app.get("/admin.html", login.requireAdminRole, (_req, res) =>
      res.sendFile(path.join(root, "admin.html")),
    );
    app.get(["/", "/index.html"], login.requireLogin, (_req, res) =>
      res.sendFile(path.join(root, "index.html")),
    );
  }

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
