const express = require("express");
const ExcelJS = require("exceljs");
const { z } = require("zod");
const { getSettings, DEFAULT_SETTINGS } = require("../db");
const { HttpError, nowWita, paginate, isValidDate, rupiah } = require("../utils");
const { validate } = require("../middleware");
const { loadOrder, publicOrder, expireOverdueOrders, customerReadyWhatsappUrl } = require("./orders");

const ORDER_FLOW = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["preparing", "cancelled"],
  preparing: ["ready", "cancelled"],
  ready: ["delivering", "completed"],
  delivering: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};
const RESV_STATUS = [
  "pending",
  "confirmed",
  "cancelled",
  "completed",
  "no_show",
];

const menuBody = z.object({
  name: z.string().trim().min(2).max(100),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]+$/, "Slug hanya huruf kecil, angka, dan strip.")
    .min(2)
    .max(80),
  category: z.string().trim().min(1), // slug kategori
  short_desc: z.string().trim().max(200).default(""),
  description: z.string().trim().max(1000).default(""),
  price: z.number().int().min(0).max(10_000_000),
  old_price: z.number().int().min(0).max(10_000_000).nullable().optional(),
  image: z.string().trim().max(200).nullable().optional(),
  calories: z.number().int().min(0).max(5000).nullable().optional(),
  prep_minutes: z.number().int().min(0).max(240).nullable().optional(),
  tags: z.array(z.string().trim().max(30)).max(10).default([]),
  badge: z.string().trim().max(20).nullable().optional(),
  badge_style: z.enum(["", "hot", "new"]).nullable().optional(),
  is_available: z.boolean().default(true),
});

const promoBody = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{3,30}$/, "Kode 3–30 karakter huruf/angka."),
  title: z.string().trim().min(2).max(100),
  description: z.string().trim().max(300).default(""),
  percent: z.number().int().min(1).max(100),
  max_discount: z.number().int().min(0).nullable().optional(),
  min_order: z.number().int().min(0).default(0),
  is_daily: z.boolean().default(false),
  starts_at: z.iso.datetime().nullable().optional(),
  ends_at: z.iso.datetime().nullable().optional(),
  usage_limit: z.number().int().min(1).nullable().optional(),
  is_active: z.boolean().default(true),
  is_featured: z.boolean().default(false),
});

const idParam = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1)
    throw new HttpError(400, "ID tidak valid.", "bad_id");
  return id;
};

module.exports = (db) => {
  const r = express.Router();
  const nowIso = () => new Date().toISOString();

  /* ---------- Dashboard ---------- */
  r.get("/stats", (_req, res) => {
    expireOverdueOrders(db);
    const today = nowWita().date;
    // created_at tersimpan UTC; WITA = UTC+8 -> pakai modifier '+8 hours'
    const q = (sql, ...p) => db.prepare(sql).get(...p);
    const todayOrders = q(
      `SELECT COUNT(*) n, COALESCE(SUM(total),0) revenue FROM orders
      WHERE status != 'cancelled' AND date(created_at,'+8 hours') = ?`,
      today,
    );
    res.json({
      today,
      orders_today: todayOrders.n,
      revenue_today: todayOrders.revenue,
      pending_orders: q(
        "SELECT COUNT(*) n FROM orders WHERE status = 'pending'",
      ).n,
      reservations_today: q(
        "SELECT COUNT(*) n FROM reservations WHERE date = ? AND status IN ('pending','confirmed')",
        today,
      ).n,
      pending_reservations: q(
        "SELECT COUNT(*) n FROM reservations WHERE status = 'pending'",
      ).n,
      pending_reviews: q("SELECT COUNT(*) n FROM reviews WHERE is_approved = 0")
        .n,
      subscribers: q("SELECT COUNT(*) n FROM newsletter_subscribers").n,
      top_items: db
        .prepare(
          `SELECT name, SUM(qty) sold FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.status != 'cancelled' GROUP BY name ORDER BY sold DESC LIMIT 5`,
        )
        .all(),
    });
  });

  /* ---------- Pesanan ---------- */
  r.get("/orders", (req, res) => {
    expireOverdueOrders(db);
    const { page, limit, offset } = paginate(req.query);
    const where = [];
    const p = [];
    if (req.query.status) {
      where.push("status = ?");
      p.push(String(req.query.status));
    }
    if (req.query.date && isValidDate(String(req.query.date))) {
      where.push("date(created_at,'+8 hours') = ?");
      p.push(String(req.query.date));
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = db.prepare(`SELECT COUNT(*) n FROM orders ${w}`).get(...p).n;
    const rows = db
      .prepare(
        `SELECT * FROM orders ${w} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...p, limit, offset);
    const itemsStmt = db.prepare(
      "SELECT name, price, qty FROM order_items WHERE order_id = ?",
    );
    res.json({
      page,
      limit,
      total,
      items: rows.map((o) => {
        const items = itemsStmt.all(o.id);
        return {
          ...o,
          items,
          customer_whatsapp_url: o.status === "ready" ? customerReadyWhatsappUrl({ ...o, items }) : null,
        };
      }),
    });
  });

  r.get("/orders/:code", (req, res) => {
    expireOverdueOrders(db);
    const o = loadOrder(db, req.params.code.toUpperCase());
    if (!o) throw new HttpError(404, "Pesanan tidak ditemukan.", "not_found");
    res.json({ order: { ...publicOrder(o), phone: o.phone } });
  });

  r.patch(
    "/orders/:code",
    validate(z.object({ status: z.enum(Object.keys(ORDER_FLOW)) })),
    (req, res) => {
      const o = db
        .prepare("SELECT * FROM orders WHERE code = ?")
        .get(req.params.code.toUpperCase());
      if (!o) throw new HttpError(404, "Pesanan tidak ditemukan.", "not_found");
      const next = req.valid.status;
      if (!ORDER_FLOW[o.status].includes(next)) {
        throw new HttpError(
          409,
          `Status tidak bisa diubah dari "${o.status}" ke "${next}". Boleh: ${ORDER_FLOW[o.status].join(", ") || "(final)"}.`,
          "bad_transition",
        );
      }
      if (next === "delivering" && o.order_type !== "delivery") {
        throw new HttpError(
          409,
          'Pesanan ambil-sendiri tidak punya status "delivering".',
          "bad_transition",
        );
      }
      db.transaction(() => {
        db.prepare(
          "UPDATE orders SET status = ?, updated_at = ? WHERE id = ?",
        ).run(next, nowIso(), o.id);
        // batal -> kembalikan kuota promo
        if (next === "cancelled" && o.promo_code)
          db.prepare(
            "UPDATE promos SET used_count = MAX(0, used_count - 1) WHERE code = ?",
          ).run(o.promo_code);
      })();
      const updated = loadOrder(db, o.code);
      res.json({
        order: publicOrder(updated),
        customer_whatsapp_url: next === "ready" ? customerReadyWhatsappUrl(updated) : null,
      });
    },
  );

  r.patch(
    "/orders/:code/payment",
    validate(z.object({ payment_status: z.enum(["unpaid", "awaiting_verification", "paid", "expired"]) })),
    (req, res) => {
      expireOverdueOrders(db);
      const code = req.params.code.toUpperCase();
      const o = db.prepare("SELECT * FROM orders WHERE code = ?").get(code);
      if (!o) throw new HttpError(404, "Pesanan tidak ditemukan.", "not_found");
      db.prepare("UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?")
        .run(req.valid.payment_status, nowIso(), o.id);
      res.json({ order: publicOrder(loadOrder(db, code)) });
    },
  );

  r.delete("/orders/:code", (req, res) => {
    const code = req.params.code.toUpperCase();
    const o = db.prepare("SELECT id, status, promo_code FROM orders WHERE code = ?").get(code);
    if (!o) throw new HttpError(404, "Pesanan tidak ditemukan.", "not_found");
    db.transaction(() => {
      if (o.status !== "cancelled" && o.promo_code) {
        db.prepare("UPDATE promos SET used_count = MAX(0, used_count - 1) WHERE code = ?").run(o.promo_code);
      }
      db.prepare("DELETE FROM orders WHERE id = ?").run(o.id);
    })();
    res.status(204).end();
  });

  /* ---------- Reservasi ---------- */
  r.get("/reservations", (req, res) => {
    const { page, limit, offset } = paginate(req.query);
    const where = [];
    const p = [];
    if (req.query.date && isValidDate(String(req.query.date))) {
      where.push("date = ?");
      p.push(String(req.query.date));
    }
    if (req.query.status) {
      where.push("status = ?");
      p.push(String(req.query.status));
    }
    const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = db
      .prepare(`SELECT COUNT(*) n FROM reservations ${w}`)
      .get(...p).n;
    const items = db
      .prepare(
        `SELECT * FROM reservations ${w} ORDER BY date DESC, time DESC LIMIT ? OFFSET ?`,
      )
      .all(...p, limit, offset);
    res.json({ page, limit, total, items });
  });

  r.patch(
    "/reservations/:code",
    validate(z.object({ status: z.enum(RESV_STATUS) })),
    (req, res) => {
      const info = db
        .prepare("UPDATE reservations SET status = ? WHERE code = ?")
        .run(req.valid.status, req.params.code.toUpperCase());
      if (!info.changes)
        throw new HttpError(404, "Reservasi tidak ditemukan.", "not_found");
      res.json({
        reservation: db
          .prepare("SELECT * FROM reservations WHERE code = ?")
          .get(req.params.code.toUpperCase()),
      });
    },
  );

  r.delete("/reservations/:code", (req, res) => {
    const info = db
      .prepare("DELETE FROM reservations WHERE code = ?")
      .run(req.params.code.toUpperCase());
    if (!info.changes)
      throw new HttpError(404, "Reservasi tidak ditemukan.", "not_found");
    res.status(204).end();
  });

  /* ---------- Ulasan (moderasi) ---------- */
  r.get("/reviews", (req, res) => {
    const { page, limit, offset } = paginate(req.query);
    const w =
      req.query.approved === "0"
        ? "WHERE is_approved = 0"
        : req.query.approved === "1"
          ? "WHERE is_approved = 1"
          : "";
    const total = db.prepare(`SELECT COUNT(*) n FROM reviews ${w}`).get().n;
    const items = db
      .prepare(
        `SELECT * FROM reviews ${w} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(limit, offset);
    res.json({ page, limit, total, items });
  });
  r.patch(
    "/reviews/:id",
    validate(z.object({ is_approved: z.boolean() })),
    (req, res) => {
      const info = db
        .prepare("UPDATE reviews SET is_approved = ? WHERE id = ?")
        .run(req.valid.is_approved ? 1 : 0, idParam(req));
      if (!info.changes)
        throw new HttpError(404, "Ulasan tidak ditemukan.", "not_found");
      res.json({ ok: true });
    },
  );
  r.delete("/reviews/:id", (req, res) => {
    const info = db
      .prepare("DELETE FROM reviews WHERE id = ?")
      .run(idParam(req));
    if (!info.changes)
      throw new HttpError(404, "Ulasan tidak ditemukan.", "not_found");
    res.status(204).end();
  });

  /* ---------- Menu (CRUD) ---------- */
  const catId = (slug) => {
    const c = db.prepare("SELECT id FROM categories WHERE slug = ?").get(slug);
    if (!c)
      throw new HttpError(400, `Kategori "${slug}" tidak ada.`, "bad_category");
    return c.id;
  };
  const menuParams = (b) => ({
    slug: b.slug,
    category_id: catId(b.category),
    name: b.name,
    short: b.short_desc,
    desc: b.description,
    price: b.price,
    old: b.old_price ?? null,
    img: b.image ?? null,
    cal: b.calories ?? null,
    time: b.prep_minutes ?? null,
    tags: JSON.stringify(b.tags),
    badge: b.badge || null,
    style: b.badge_style || null,
    avail: b.is_available ? 1 : 0,
  });
  const dupGuard = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (/UNIQUE/i.test(e.message))
        throw new HttpError(409, "Slug sudah dipakai menu lain.", "duplicate");
      throw e;
    }
  };

  r.get("/menu", (_req, res) => {
    const rows = db
      .prepare(
        `SELECT m.*, c.slug category FROM menu_items m JOIN categories c ON c.id = m.category_id ORDER BY m.sort, m.id`,
      )
      .all();
    res.json({
      items: rows.map((m) => ({
        ...m,
        tags: JSON.parse(m.tags),
        is_available: !!m.is_available,
      })),
    });
  });

  r.post("/menu", validate(menuBody), (req, res) => {
    const p = menuParams(req.valid);
    const id = dupGuard(
      () =>
        db
          .prepare(
            `INSERT INTO menu_items
      (slug,category_id,name,short_desc,description,price,old_price,image,calories,prep_minutes,tags,badge,badge_style,is_available,sort)
      VALUES (@slug,@category_id,@name,@short,@desc,@price,@old,@img,@cal,@time,@tags,@badge,@style,@avail,
        (SELECT COALESCE(MAX(sort),0)+1 FROM menu_items))`,
          )
          .run(p).lastInsertRowid,
    );
    res.status(201).json({ id: Number(id) });
  });

  r.put("/menu/:id", validate(menuBody), (req, res) => {
    const p = { ...menuParams(req.valid), id: idParam(req) };
    const info = dupGuard(() =>
      db
        .prepare(
          `UPDATE menu_items SET slug=@slug, category_id=@category_id, name=@name, short_desc=@short,
      description=@desc, price=@price, old_price=@old, image=@img, calories=@cal, prep_minutes=@time, tags=@tags,
      badge=@badge, badge_style=@style, is_available=@avail WHERE id=@id`,
        )
        .run(p),
    );
    if (!info.changes)
      throw new HttpError(404, "Menu tidak ditemukan.", "not_found");
    res.json({ ok: true });
  });

  r.patch(
    "/menu/:id/availability",
    validate(z.object({ is_available: z.boolean() })),
    (req, res) => {
      const info = db
        .prepare("UPDATE menu_items SET is_available = ? WHERE id = ?")
        .run(req.valid.is_available ? 1 : 0, idParam(req));
      if (!info.changes)
        throw new HttpError(404, "Menu tidak ditemukan.", "not_found");
      res.json({ ok: true });
    },
  );

  r.delete("/menu/:id", (req, res) => {
    const info = db
      .prepare("DELETE FROM menu_items WHERE id = ?")
      .run(idParam(req)); // riwayat pesanan tetap aman (snapshot nama & harga)
    if (!info.changes)
      throw new HttpError(404, "Menu tidak ditemukan.", "not_found");
    res.status(204).end();
  });

  /* ---------- Promo ---------- */
  r.get("/promos", (_req, res) =>
    res.json({
      items: db.prepare("SELECT * FROM promos ORDER BY id DESC").all(),
    }),
  );

  const promoParams = (b) => ({
    code: b.code,
    title: b.title,
    description: b.description,
    percent: b.percent,
    max_discount: b.max_discount ?? null,
    min_order: b.min_order,
    is_daily: b.is_daily ? 1 : 0,
    starts_at: b.starts_at ?? null,
    ends_at: b.ends_at ?? null,
    usage_limit: b.usage_limit ?? null,
    is_active: b.is_active ? 1 : 0,
    is_featured: b.is_featured ? 1 : 0,
  });
  r.post("/promos", validate(promoBody), (req, res) => {
    const id = dupGuard(
      () =>
        db
          .prepare(
            `INSERT INTO promos
      (code,title,description,percent,max_discount,min_order,is_daily,starts_at,ends_at,usage_limit,is_active,is_featured)
      VALUES (@code,@title,@description,@percent,@max_discount,@min_order,@is_daily,@starts_at,@ends_at,@usage_limit,@is_active,@is_featured)`,
          )
          .run(promoParams(req.valid)).lastInsertRowid,
    );
    res.status(201).json({ id: Number(id) });
  });
  r.put("/promos/:id", validate(promoBody), (req, res) => {
    const info = dupGuard(() =>
      db
        .prepare(
          `UPDATE promos SET code=@code,title=@title,description=@description,percent=@percent,
      max_discount=@max_discount,min_order=@min_order,is_daily=@is_daily,starts_at=@starts_at,ends_at=@ends_at,
      usage_limit=@usage_limit,is_active=@is_active,is_featured=@is_featured WHERE id=@id`,
        )
        .run({ ...promoParams(req.valid), id: idParam(req) }),
    );
    if (!info.changes)
      throw new HttpError(404, "Promo tidak ditemukan.", "not_found");
    res.json({ ok: true });
  });
  r.delete("/promos/:id", (req, res) => {
    const info = db
      .prepare("DELETE FROM promos WHERE id = ?")
      .run(idParam(req));
    if (!info.changes)
      throw new HttpError(404, "Promo tidak ditemukan.", "not_found");
    res.status(204).end();
  });

  /* ---------- Newsletter & Pengaturan ---------- */
  r.get("/subscribers", (_req, res) => {
    res.json({
      items: db
        .prepare(
          "SELECT email, created_at FROM newsletter_subscribers ORDER BY id DESC",
        )
        .all(),
    });
  });

  r.get("/settings", (_req, res) => res.json(getSettings(db)));
  r.put(
    "/settings",
    validate(
      z
        .object({
          open_time: z
            .string()
            .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
            .optional(),
          close_time: z
            .string()
            .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
            .optional(),
          reservation_last_seating_before_close: z
            .number()
            .int()
            .min(0)
            .max(240)
            .optional(),
          reservation_capacity: z.number().int().min(1).max(1000).optional(),
          reservation_stay_minutes: z
            .number()
            .int()
            .min(30)
            .max(360)
            .optional(),
          reservation_max_days_ahead: z
            .number()
            .int()
            .min(1)
            .max(365)
            .optional(),
          reservation_max_guests: z.number().int().min(1).max(200).optional(),
          delivery_fee: z.number().int().min(0).max(1_000_000).optional(),
          free_delivery_min: z
            .number()
            .int()
            .min(0)
            .max(100_000_000)
            .optional(),
          min_order: z.number().int().min(0).max(100_000_000).optional(),
        })
        .strict(),
    ),
    (req, res) => {
      const up = db.prepare(
        "INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      );
      db.transaction(() => {
        for (const [k, v] of Object.entries(req.valid))
          if (k in DEFAULT_SETTINGS) up.run(k, String(v));
      })();
      res.json(getSettings(db));
    },
  );

  /* ---------- Users ---------- */
  r.get("/users", (_req, res) => {
    const items = db
      .prepare("SELECT id, username, role FROM users ORDER BY id ASC")
      .all();
    res.json({ items });
  });

  r.patch(
    "/users/:id/role",
    validate(z.object({ role: z.enum(["user", "admin"]) })),
    (req, res) => {
      const targetId = idParam(req);
      if (req.user && req.user.id === targetId && req.valid.role !== "admin") {
        throw new HttpError(
          400,
          "Tidak bisa menurunkan role akun sendiri yang sedang aktif.",
          "self_demote",
        );
      }
      const info = db
        .prepare("UPDATE users SET role = ? WHERE id = ?")
        .run(req.valid.role, targetId);
      if (!info.changes)
        throw new HttpError(404, "User tidak ditemukan.", "not_found");
      res.json({ ok: true });
    },
  );

  r.delete("/users/:id", (req, res) => {
    const targetId = idParam(req);
    if (req.user && req.user.id === targetId) {
      throw new HttpError(
        400,
        "Tidak bisa menghapus akun sendiri yang sedang aktif.",
        "self_delete",
      );
    }
    const info = db.prepare("DELETE FROM users WHERE id = ?").run(targetId);
    if (!info.changes)
      throw new HttpError(404, "User tidak ditemukan.", "not_found");
    const rem = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
    if (rem === 0) {
      try {
        db.exec("DELETE FROM sqlite_sequence WHERE name = 'users'");
      } catch (_) {}
    }
    res.status(204).end();
  });

  /* ---------- Analitik & KPI E-Commerce ---------- */
  r.get('/analytics', (req, res) => {
    const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 14));

    // 1. Data Transaksi (Extract & Transform: hanya pesanan valid / tidak cancelled)
    const orderAgg = db.prepare(`
      SELECT
        COUNT(*) AS total_orders,
        COALESCE(SUM(total), 0) AS total_revenue,
        COUNT(DISTINCT phone) AS unique_customers
      FROM orders
      WHERE status != 'cancelled'
    `).get();

    // 2. Data Pengunjung & Funnel dari Event Tracking
    const visitors = db.prepare(`
      SELECT COUNT(DISTINCT session_id) AS n
      FROM analytics_events
      WHERE event_name = 'page_view'
    `).get().n;

    const funnelRows = db.prepare(`
      SELECT event_name, COUNT(DISTINCT session_id) AS sessions
      FROM analytics_events
      GROUP BY event_name
    `).all();
    const funnelMap = {
      page_view: 0,
      view_item: 0,
      add_to_cart: 0,
      begin_checkout: 0,
      purchase: orderAgg.total_orders,
    };
    for (const row of funnelRows) {
      if (row.event_name !== 'purchase') funnelMap[row.event_name] = row.sessions;
    }

    const bouncedSessions = db.prepare(`
      SELECT COUNT(*) AS n FROM (
        SELECT session_id
        FROM analytics_events
        GROUP BY session_id
        HAVING SUM(CASE WHEN event_name = 'page_view' THEN 1 ELSE 0 END) > 0
           AND COUNT(DISTINCT event_name) = 1
      )
    `).get().n;
    const bounceRate = visitors > 0 ? Number(((bouncedSessions / visitors) * 100).toFixed(2)) : 0;

    // 3. Perhitungan KPI (CVR, AOV, CLV) sesuai rumus
    const totalVisitors = Math.max(visitors, orderAgg.total_orders);
    const cvr = totalVisitors > 0 ? Number(((orderAgg.total_orders / totalVisitors) * 100).toFixed(2)) : 0;
    const aov = orderAgg.total_orders > 0 ? Math.round(orderAgg.total_revenue / orderAgg.total_orders) : 0;
    const avgFreq = orderAgg.unique_customers > 0 ? Number((orderAgg.total_orders / orderAgg.unique_customers).toFixed(2)) : 0;
    const clv = Math.round(aov * avgFreq);

    // 4. Tren Penjualan Harian (untuk Visualisasi Grafik)
    const dailySales = db.prepare(`
      SELECT
        date(created_at, '+8 hours') AS tanggal,
        COUNT(*) AS transaksi,
        COALESCE(SUM(total), 0) AS omzet
      FROM orders
      WHERE status != 'cancelled'
        AND date(created_at, '+8 hours') >= date('now', '+8 hours', '-' || ? || ' days')
      GROUP BY tanggal
      ORDER BY tanggal ASC
    `).all(days);

    // 5. Produk Terlaris & Pelanggan Paling Sering Belanja (Analisis Transaksi)
    const topProducts = db.prepare(`
      SELECT oi.name, SUM(oi.qty) AS terjual, SUM(oi.price * oi.qty) AS pendapatan
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.status != 'cancelled'
      GROUP BY oi.name
      ORDER BY terjual DESC
      LIMIT 5
    `).all();

    const topCustomers = db.prepare(`
      SELECT customer_name, phone, COUNT(*) AS frekuensi, SUM(total) AS total_belanja
      FROM orders
      WHERE status != 'cancelled'
      GROUP BY phone
      ORDER BY frekuensi DESC, total_belanja DESC
      LIMIT 5
    `).all();

    res.json({
      kpi: {
        visitors: totalVisitors,
        total_orders: orderAgg.total_orders,
        total_revenue: orderAgg.total_revenue,
        unique_customers: orderAgg.unique_customers,
        cvr,
        aov,
        avg_frequency: avgFreq,
        clv,
        bounce_rate: bounceRate,
      },
      funnel: funnelMap,
      daily_sales: dailySales,
      top_products: topProducts,
      top_customers: topCustomers,
    });
  });

  // Helper ETL bersama untuk export CSV & XLSX
  const loadExportRows = () => {
    expireOverdueOrders(db);
    const rows = db.prepare(`
      SELECT id, code, customer_name, phone, order_type, payment_method, payment_status,
        subtotal, discount, delivery_fee, total, status,
        datetime(created_at, '+8 hours') AS waktu_wita
      FROM orders
      ORDER BY id DESC
    `).all();
    const itemsStmt = db.prepare('SELECT name, qty FROM order_items WHERE order_id = ?');
    const typeMap = { delivery: 'Diantar', pickup: 'Ambil Sendiri' };
    const payMethodMap = { cod: 'COD', transfer: 'Transfer Bank', qris: 'QRIS' };
    const payStatusMap = {
      paid: 'Lunas',
      awaiting_verification: 'Menunggu Verifikasi',
      unpaid: 'Belum Lunas',
      expired: 'Kedaluwarsa',
    };
    const statusMap = {
      pending: 'Pending',
      confirmed: 'Dikonfirmasi',
      preparing: 'Diproses',
      ready: 'Siap',
      delivering: 'Dikirim',
      completed: 'Selesai',
      cancelled: 'Dibatalkan',
    };
    return rows.map((r, idx) => ({
      no: idx + 1,
      code: r.code,
      waktu_wita: r.waktu_wita,
      customer_name: r.customer_name,
      phone: r.phone && !String(r.phone).startsWith('+') ? `+${r.phone}` : (r.phone || ''),
      order_type: typeMap[r.order_type] || r.order_type,
      menu: itemsStmt.all(r.id).map((i) => `${i.name} (x${i.qty})`).join(', '),
      payment_method: payMethodMap[r.payment_method] || r.payment_method,
      payment_status: payStatusMap[r.payment_status] || r.payment_status,
      status: statusMap[r.status] || r.status,
      raw_status: r.status,
      raw_pay_status: r.payment_status,
      subtotal: Number(r.subtotal) || 0,
      discount: Number(r.discount) || 0,
      delivery_fee: Number(r.delivery_fee) || 0,
      total: Number(r.total) || 0,
    }));
  };

  // Export CSV hasil ETL dengan format Rupiah & pemisah rapi untuk Excel / Python
  r.get('/analytics/export.csv', (_req, res) => {
    const rows = loadExportRows();
    const headers = [
      'No',
      'Kode Pesanan',
      'Tanggal & Waktu (WITA)',
      'Nama Pelanggan',
      'No. WhatsApp',
      'Tipe Pesanan',
      'Daftar Menu',
      'Metode Pembayaran',
      'Status Pembayaran',
      'Status Pesanan',
      'Subtotal (Rp)',
      'Diskon (Rp)',
      'Ongkos Kirim (Rp)',
      'Total Bayar (Rp)',
    ];

    const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [
      'sep=;',
      headers.map(escCsv).join(';'),
      ...rows.map((r) => [
        r.no,
        r.code,
        r.waktu_wita,
        r.customer_name,
        r.phone,
        r.order_type,
        r.menu,
        r.payment_method,
        r.payment_status,
        r.status,
        rupiah(r.subtotal),
        rupiah(r.discount),
        rupiah(r.delivery_fee),
        rupiah(r.total),
      ].map(escCsv).join(';')),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="warban_etl_transaksi.csv"');
    res.send('\uFEFF' + lines.join('\r\n'));
  });

  // Export Excel (.xlsx) profesional lengkap dengan format Rupiah, warna, border, padding, & sheet KPI
  r.get('/analytics/export.xlsx', async (_req, res, next) => {
    try {
      const rows = loadExportRows();
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Warban Admin Panel';
      wb.created = new Date();

      const ws = wb.addWorksheet('Laporan Transaksi', {
        views: [{ state: 'frozen', ySplit: 4 }],
        pageSetup: {
          paperSize: 9,
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
        },
      });

      const validRows = rows.filter((r) => r.raw_status !== 'cancelled');
      const totalOmzet = validRows.reduce((s, r) => s + r.total, 0);
      const witaNow = nowWita();

      ws.mergeCells('A1:N1');
      const titleCell = ws.getCell('A1');
      titleCell.value = 'WARBAN — WARUNG MASAKAN BANJAR  |  LAPORAN TRANSAKSI & ETL E-COMMERCE';
      titleCell.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
      titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2B1D16' } };
      titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
      ws.getRow(1).height = 34;

      ws.mergeCells('A2:N2');
      const subCell = ws.getCell('A2');
      subCell.value = `Tanggal Cetak: ${witaNow.date} ${witaNow.time} WITA   |   Transaksi Valid: ${validRows.length} order   |   Total Omzet: ${rupiah(totalOmzet)}`;
      subCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF4A3225' } };
      subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF0DC' } };
      subCell.alignment = { vertical: 'middle', horizontal: 'center' };
      ws.getRow(2).height = 24;

      ws.getRow(3).height = 10;

      const columns = [
        { header: 'No', width: 6, align: 'center' },
        { header: 'Kode Pesanan', width: 18, align: 'center' },
        { header: 'Tanggal & Waktu (WITA)', width: 22, align: 'center' },
        { header: 'Nama Pelanggan', width: 22, align: 'left', wrap: true },
        { header: 'No. WhatsApp', width: 18, align: 'center' },
        { header: 'Tipe Pesanan', width: 16, align: 'center' },
        { header: 'Daftar Menu', width: 38, align: 'left', wrap: true },
        { header: 'Metode Pembayaran', width: 18, align: 'center' },
        { header: 'Status Pembayaran', width: 21, align: 'center' },
        { header: 'Status Pesanan', width: 16, align: 'center' },
        { header: 'Subtotal', width: 17, align: 'right', numFmt: '"Rp "#,##0' },
        { header: 'Diskon', width: 15, align: 'right', numFmt: '"Rp "#,##0' },
        { header: 'Ongkos Kirim', width: 16, align: 'right', numFmt: '"Rp "#,##0' },
        { header: 'Total Bayar', width: 19, align: 'right', numFmt: '"Rp "#,##0', bold: true },
      ];

      columns.forEach((col, i) => {
        ws.getColumn(i + 1).width = col.width;
      });

      const borderThin = {
        top: { style: 'thin', color: { argb: 'FFD9D2C9' } },
        left: { style: 'thin', color: { argb: 'FFD9D2C9' } },
        bottom: { style: 'thin', color: { argb: 'FFD9D2C9' } },
        right: { style: 'thin', color: { argb: 'FFD9D2C9' } },
      };

      const headerRow = ws.getRow(4);
      headerRow.height = 30;
      columns.forEach((col, i) => {
        const cell = headerRow.getCell(i + 1);
        cell.value = col.header;
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4A3225' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        cell.border = borderThin;
      });

      rows.forEach((r, idx) => {
        const rowNum = 5 + idx;
        const row = ws.getRow(rowNum);
        const lineEstimate = Math.max(1, Math.ceil(String(r.menu || '').length / 34));
        row.height = Math.max(24, lineEstimate * 16 + 8);
        const zebraBg = idx % 2 === 0 ? 'FFFFFFFF' : 'FFFAF6F0';

        const vals = [
          r.no, r.code, r.waktu_wita, r.customer_name, r.phone,
          r.order_type, r.menu, r.payment_method, r.payment_status, r.status,
          r.subtotal, r.discount, r.delivery_fee, r.total,
        ];

        vals.forEach((val, i) => {
          const col = columns[i];
          const cell = row.getCell(i + 1);
          cell.value = val;
          cell.font = { name: 'Calibri', size: 10, bold: !!col.bold, color: { argb: 'FF1A1A1A' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: zebraBg } };
          cell.alignment = { vertical: 'middle', horizontal: col.align, wrapText: !!col.wrap };
          cell.border = borderThin;
          if (col.numFmt) cell.numFmt = col.numFmt;
        });

        // Highlight status pembayaran & pesanan
        const payCell = row.getCell(9);
        if (r.raw_pay_status === 'paid') {
          payCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1E7DD' } };
          payCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F5132' } };
        } else if (r.raw_pay_status === 'expired') {
          payCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8D7DA' } };
          payCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF842029' } };
        } else if (r.raw_pay_status === 'awaiting_verification') {
          payCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFF4FC' } };
          payCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF055160' } };
        }

        const stCell = row.getCell(10);
        if (r.raw_status === 'completed') {
          stCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1E7DD' } };
          stCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F5132' } };
        } else if (r.raw_status === 'cancelled') {
          stCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8D7DA' } };
          stCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF842029' } };
        } else if (r.raw_status === 'ready') {
          stCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCFE2FF' } };
          stCell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF084298' } };
        }
      });

      const totalRowNum = 5 + rows.length;
      const totalRow = ws.getRow(totalRowNum);
      totalRow.height = 28;
      ws.mergeCells(`A${totalRowNum}:J${totalRowNum}`);
      const totalLabel = totalRow.getCell(1);
      totalLabel.value = 'TOTAL KESELURUHAN (SEMUA TRANSAKSI TERCATAT)';
      totalLabel.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF2B1D16' } };
      totalLabel.alignment = { vertical: 'middle', horizontal: 'right' };

      const sumCols = [
        { idx: 11, colLetter: 'K' },
        { idx: 12, colLetter: 'L' },
        { idx: 13, colLetter: 'M' },
        { idx: 14, colLetter: 'N' },
      ];
      for (let c = 1; c <= 14; c++) {
        const cell = totalRow.getCell(c);
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFE6DC' } };
        cell.border = {
          top: { style: 'medium', color: { argb: 'FF4A3225' } },
          bottom: { style: 'double', color: { argb: 'FF4A3225' } },
          left: borderThin.left,
          right: borderThin.right,
        };
      }
      sumCols.forEach(({ idx, colLetter }) => {
        const cell = totalRow.getCell(idx);
        cell.value = rows.length ? { formula: `SUM(${colLetter}5:${colLetter}${totalRowNum - 1})` } : 0;
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF2B1D16' } };
        cell.alignment = { vertical: 'middle', horizontal: 'right' };
        cell.numFmt = '"Rp "#,##0';
      });

      // Sheet 2: Ringkasan KPI
      const kpiSheet = wb.addWorksheet('Ringkasan KPI', {
        pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1 },
      });
      kpiSheet.getColumn(1).width = 32;
      kpiSheet.getColumn(2).width = 24;
      kpiSheet.mergeCells('A1:B1');
      kpiSheet.getCell('A1').value = 'RINGKASAN KPI E-COMMERCE WARBAN';
      kpiSheet.getCell('A1').font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
      kpiSheet.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2B1D16' } };
      kpiSheet.getCell('A1').alignment = { vertical: 'middle', horizontal: 'center' };
      kpiSheet.getRow(1).height = 30;

      const orderAgg = db.prepare(`
        SELECT COUNT(*) AS total_orders, COALESCE(SUM(total), 0) AS total_revenue,
          COUNT(DISTINCT phone) AS unique_customers
        FROM orders WHERE status != 'cancelled'
      `).get();
      const visitors = db.prepare("SELECT COUNT(DISTINCT session_id) AS n FROM analytics_events WHERE event_name = 'page_view'").get().n;
      const totalVisitors = Math.max(visitors, orderAgg.total_orders);
      const cvr = totalVisitors > 0 ? Number(((orderAgg.total_orders / totalVisitors) * 100).toFixed(2)) : 0;
      const aov = orderAgg.total_orders > 0 ? Math.round(orderAgg.total_revenue / orderAgg.total_orders) : 0;
      const avgFreq = orderAgg.unique_customers > 0 ? Number((orderAgg.total_orders / orderAgg.unique_customers).toFixed(2)) : 0;
      const clv = Math.round(aov * avgFreq);

      const kpiRows = [
        ['Total Pengunjung (Sesi)', totalVisitors, '#,##0'],
        ['Total Transaksi Valid', orderAgg.total_orders, '#,##0'],
        ['Pelanggan Unik', orderAgg.unique_customers, '#,##0'],
        ['Total Omzet Valid', orderAgg.total_revenue, '"Rp "#,##0'],
        ['Conversion Rate (CVR)', cvr / 100, '0.00%'],
        ['Average Order Value (AOV)', aov, '"Rp "#,##0'],
        ['Customer Lifetime Value (CLV)', clv, '"Rp "#,##0'],
      ];
      kpiRows.forEach(([label, val, fmt], i) => {
        const r = kpiSheet.getRow(i + 3);
        r.height = 24;
        const c1 = r.getCell(1);
        const c2 = r.getCell(2);
        c1.value = label;
        c1.font = { name: 'Calibri', size: 10, bold: true };
        c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFAF6F0' } };
        c1.alignment = { vertical: 'middle', horizontal: 'left' };
        c1.border = borderThin;

        c2.value = val;
        c2.font = { name: 'Calibri', size: 10, bold: true };
        c2.alignment = { vertical: 'middle', horizontal: 'right' };
        c2.numFmt = fmt;
        c2.border = borderThin;
      });

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="warban_laporan_transaksi.xlsx"',
      );
      await wb.xlsx.write(res);
      res.end();
    } catch (err) {
      next(err);
    }
  });

  r.delete('/analytics/customers/:phone', (req, res) => {
    const phone = String(req.params.phone || '').trim();
    if (!phone) throw new HttpError(400, 'Nomor telepon tidak valid.', 'bad_phone');
    const info = db.prepare('DELETE FROM orders WHERE phone = ?').run(phone);
    if (!info.changes) throw new HttpError(404, 'Pelanggan tidak ditemukan.', 'not_found');
    res.status(204).end();
  });

  return r;
};
