const config = require("./config");
const { initDb } = require("./db");
const { seed } = require("./seed");
const { createApp } = require("./app");
const { hashPassword } = require("./auth");

(async () => {
  const db = await initDb(config);
  await seed(db);

  // Buat akun admin default jika belum ada
  const existingAdmin = await db.get(
    "SELECT id FROM users WHERE username = 'ADMIN'",
  );
  if (!existingAdmin) {
    const hash = await hashPassword("admin12345");
    await db.run(
      "INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')",
      "ADMIN",
      hash,
    );
    console.log("  Admin default dibuat -> username: ADMIN | pass: admin12345");
  } else {
    await db.run(
      "UPDATE users SET role = 'admin' WHERE username = 'ADMIN'",
    );
  }

  const app = createApp(db, config);
  const server = app.listen(config.port, () => {
    console.log(`Warban API jalan di http://localhost:${config.port}`);
    console.log(`  DB      : ${config.databaseUrl ? 'PostgreSQL (Supabase)' : config.dbPath}`);
    console.log(`  Frontend: ${config.staticDir}`);
  });

  function shutdown(sig) {
    console.log(`\n${sig} diterima, menutup server...`);
    server.close(async () => {
      if (app.locals.productCache?.client.isOpen)
        app.locals.productCache.client.destroy();
      if (app.locals.models) await app.locals.models.sequelize.close();
      if (db.close) await db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
})();
