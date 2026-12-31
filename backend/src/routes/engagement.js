const express = require("express");
const { z } = require("zod");
const { validate, formLimiter } = require("../middleware");

const reviewSchema = z.object({
  name: z.string().trim().min(2, "Nama minimal 2 karakter.").max(60),
  rating: z.coerce.number().int().min(1, "Rating 1–5.").max(5, "Rating 1–5."),
  comment: z.string().trim().min(10, "Ulasan minimal 10 karakter.").max(500),
  website: z.string().max(200).optional(),
});

const newsletterSchema = z.object({
  email: z
    .email("Email tidak valid.")
    .max(120)
    .transform((v) => v.toLowerCase()),
  website: z.string().max(200).optional(),
});

module.exports = (db) => {
  const r = express.Router();

  /** Ulasan yang sudah disetujui admin + ringkasan rating */
  r.get("/reviews", async (req, res) => {
    const limit = Math.min(
      50,
      Math.max(1, parseInt(req.query.limit, 10) || 10),
    );
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const items = await db.all(
      `SELECT id,name,rating,comment,created_at FROM reviews
      WHERE is_approved = 1 ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      limit,
      offset,
    );
    const stat = await db.get(
      "SELECT COUNT(*) AS count, ROUND(AVG(rating),2) AS average FROM reviews WHERE is_approved = 1",
    );
    const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const d of await db.all(
      "SELECT rating, COUNT(*) AS c FROM reviews WHERE is_approved = 1 GROUP BY rating",
    ))
      dist[d.rating] = d.c;
    res.json({
      summary: {
        count: stat.count,
        average: stat.average || 0,
        distribution: dist,
      },
      items,
    });
  });

  /** Ulasan baru masuk antrean moderasi (tidak langsung tampil) */
  r.post("/reviews", formLimiter(5, 60), validate(reviewSchema), async (req, res) => {
    const b = req.valid;
    if (!b.website)
      await db.run(
        "INSERT INTO reviews (name,rating,comment) VALUES (?,?,?)",
        b.name,
        b.rating,
        b.comment,
      );
    res
      .status(201)
      .json({
        message:
          "Terima kasih atas ulasannya! Ulasan akan tampil setelah ditinjau.",
      });
  });

  r.post(
    "/newsletter",
    formLimiter(5, 15),
    validate(newsletterSchema),
    async (req, res) => {
      const b = req.valid;
      if (!b.website)
        await db.run(
          "INSERT INTO newsletter_subscribers (email) VALUES (?) ON CONFLICT(email) DO NOTHING",
          b.email,
        );
      // respons sama baik email baru maupun sudah terdaftar
      res.status(201).json({ message: "Berhasil berlangganan. Terima kasih!" });
    },
  );

  return r;
};
