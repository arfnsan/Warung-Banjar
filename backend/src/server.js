const config = require("./config");
const { openDb } = require("./db");
const { seed } = require("./seed");
const { createApp } = require("./app");
const { hashPassword } = require("./auth");

(async () => {
  const db = openDb(config.dbPath);
  seed(db);

  // Buat akun admin default jika belum ada
  const existingAdmin = db
    .prepare("SELECT id FROM users WHERE username = 'admin'")
    .get();
  if (!existingAdmin) {
    const hash = await hashPassword("admin12345");
    db.prepare(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')",
    ).run("admin", hash);
    console.log("  Admin default dibuat -> username: admin | pass: admin12345");
  } else {
    db.prepare(
      "UPDATE users SET role = 'admin' WHERE username = 'admin'",
    ).run();
  }

  const app = createApp(db, config);
  const server = app.listen(config.port, () => {
    console.log(`Warban API jalan di http://localhost:${config.port}`);
    console.log(`  DB      : ${config.dbPath}`);
    console.log(`  Frontend: ${config.staticDir}`);
  });

  function shutdown(sig) {
    console.log(`\n${sig} diterima, menutup server...`);
    server.close(async () => {
      if (app.locals.productCache?.client.isOpen)
        app.locals.productCache.client.destroy();
      if (app.locals.models) await app.locals.models.sequelize.close();
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
})();
