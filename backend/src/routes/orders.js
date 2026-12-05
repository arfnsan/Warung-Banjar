const express = require('express');
const { z } = require('zod');
const { getSettings } = require('../db');
const { HttpError, normalizePhone, withUniqueCode, rupiah } = require('../utils');
const { validate, formLimiter } = require('../middleware');
const { assertPromoUsable, computeDiscount } = require('../promo');

const phoneField = z.string().trim().transform((v, ctx) => {
  const digits = v.replace(/\D/g, '');
  const maxDigits = digits.startsWith('62') ? 14 : 13;
  if (digits.length > maxDigits) {
    ctx.addIssue({
      code: 'custom',
      message: 'Nomor HP terlalu panjang (maksimal 13 digit untuk nomor Indonesia, contoh: 0812xxxxxxxx).',
    });
    return z.NEVER;
  }
  const p = normalizePhone(v);
  if (!p) ctx.addIssue({ code: 'custom', message: 'Nomor telepon/WhatsApp tidak valid (contoh: 0812xxxxxxxx).' });
  return p;
});

const orderSchema = z.object({
  customer_name: z.string().trim().min(2, 'Nama minimal 2 karakter.').max(80),
  phone: phoneField,
  order_type: z.enum(['delivery', 'pickup']).default('delivery'),
  address: z.string().trim().max(300).default(''),
  notes: z.string().trim().max(300).default(''),
  payment_method: z.enum(['cod', 'transfer', 'qris']).default('cod'),
  promo_code: z.string().trim().toUpperCase().max(30).optional().or(z.literal('')),
  website: z.string().max(200).optional(), // honeypot
  items: z.array(z.object({
    menu_id: z.union([z.number().int().positive(), z.string().trim().min(1).max(80)]),
    qty: z.number().int().min(1, 'Jumlah minimal 1.').max(20, 'Maksimal 20 porsi per menu.'),
  })).min(1, 'Keranjang masih kosong.').max(30),
}).superRefine((o, ctx) => {
  if (o.order_type === 'delivery' && o.address.length < 8) {
    ctx.addIssue({ code: 'custom', path: ['address'], message: 'Alamat pengantaran wajib diisi (min. 8 karakter).' });
  }
});

const trackSchema = z.object({ phone: phoneField });
const PAYMENT_TTL_MS = 60 * 60 * 1000; // 1 jam
const BANK_INFO = {
  bank_name: 'Bank Syariah Indonesia (BSI) — Virtual Account',
  account_name: 'Warung Masakan Banjar',
};

function generatePaymentRef(method, code) {
  if (method === 'transfer') {
    return '8808' + String(Date.now()).slice(-6) + String(Math.floor(1000 + Math.random() * 9000));
  }
  if (method === 'qris') {
    return 'QRIS-' + code;
  }
  return '';
}

function buildPaymentInfo(o) {
  if (!o || o.payment_method === 'cod') return null;
  if (o.payment_method === 'transfer') {
    return {
      method: 'transfer',
      status: o.payment_status || 'unpaid',
      bank_name: BANK_INFO.bank_name,
      account_name: BANK_INFO.account_name,
      account_number: o.payment_ref || '',
      amount: o.total,
      expires_at: o.payment_expires_at || null,
    };
  }
  if (o.payment_method === 'qris') {
    return {
      method: 'qris',
      status: o.payment_status || 'unpaid',
      reference: o.payment_ref || '',
      merchant_name: 'Warban — Warung Masakan Banjar',
      amount: o.total,
      qr_payload: `000201010212WARBAN*${o.code}*${o.payment_ref || ''}*IDR${o.total}`,
      expires_at: o.payment_expires_at || null,
    };
  }
  return null;
}

/** Batalkan otomatis pesanan non-COD yang melewati batas waktu bayar 1 jam */
function expireOverdueOrders(db) {
  const nowIso = new Date().toISOString();
  const overdue = db.prepare(`
    SELECT id, promo_code FROM orders
    WHERE status = 'pending'
      AND payment_method IN ('qris', 'transfer')
      AND payment_status = 'unpaid'
      AND payment_expires_at IS NOT NULL
      AND payment_expires_at <= ?
  `).all(nowIso);
  if (!overdue.length) return 0;

  const updOrder = db.prepare(
    "UPDATE orders SET status = 'cancelled', payment_status = 'expired', updated_at = ? WHERE id = ?"
  );
  const restorePromo = db.prepare(
    "UPDATE promos SET used_count = MAX(0, used_count - 1) WHERE code = ?"
  );
  db.transaction(() => {
    for (const o of overdue) {
      updOrder.run(nowIso, o.id);
      if (o.promo_code) restorePromo.run(o.promo_code);
    }
  })();
  return overdue.length;
}

function loadOrder(db, code) {
  const o = db.prepare('SELECT * FROM orders WHERE code = ?').get(code);
  if (!o) return null;
  o.items = db.prepare('SELECT menu_item_id, name, price, qty, price*qty AS line_total FROM order_items WHERE order_id = ?').all(o.id);
  return o;
}

function publicOrder(o) {
  return {
    code: o.code, status: o.status, order_type: o.order_type, customer_name: o.customer_name,
    address: o.address, notes: o.notes, payment_method: o.payment_method,
    payment_status: o.payment_status || 'unpaid', payment_ref: o.payment_ref || '',
    payment_expires_at: o.payment_expires_at || null, payment: buildPaymentInfo(o),
    promo_code: o.promo_code, items: o.items, subtotal: o.subtotal, discount: o.discount,
    delivery_fee: o.delivery_fee, total: o.total, created_at: o.created_at, updated_at: o.updated_at,
  };
}

function whatsappUrl(number, o) {
  const lines = [
    `Halo Warban, saya ingin konfirmasi pesanan *${o.code}*`,
    `Nama: ${o.customer_name}`,
    `Jenis: ${o.order_type === 'delivery' ? 'Antar' : 'Ambil sendiri'}`,
    ...(o.order_type === 'delivery' ? [`Alamat: ${o.address}`] : []),
    '',
    ...o.items.map((i) => `- ${i.name} x${i.qty} (${rupiah(i.line_total)})`),
    '',
    ...(o.discount ? [`Diskon: -${rupiah(o.discount)}`] : []),
    `Total: ${rupiah(o.total)}`,
    ...(o.notes ? ['', `Catatan: ${o.notes}`] : []),
  ];
  return `https://wa.me/${number}?text=${encodeURIComponent(lines.join('\n'))}`;
}

function customerReadyWhatsappUrl(o) {
  if (!o || !o.phone) return null;
  const payLabel = o.payment_status === 'paid'
    ? 'Lunas'
    : o.payment_method === 'cod'
      ? 'Bayar di tempat (COD/Tunai)'
      : 'Belum lunas';
  const lines = [
    `Halo *${o.customer_name}*, pesanan Anda di *Warban — Warung Masakan Banjar* sudah *SIAP*!`,
    `Kode Pesanan: *${o.code}*`,
    `Jenis: ${o.order_type === 'delivery' ? 'Siap diantar' : 'Siap diambil di warung'}`,
    ...(o.order_type === 'delivery' && o.address ? [`Alamat: ${o.address}`] : []),
    '',
    '*Rincian Pesanan:*',
    ...(o.items || []).map((i) => `- ${i.name} x${i.qty} (${rupiah(i.line_total ?? i.price * i.qty)})`),
    '',
    `Subtotal: ${rupiah(o.subtotal)}`,
    ...(o.discount ? [`Diskon: -${rupiah(o.discount)}`] : []),
    ...(o.delivery_fee ? [`Ongkos Kirim: ${rupiah(o.delivery_fee)}`] : []),
    `*Total Harga: ${rupiah(o.total)}*`,
    `Pembayaran: ${String(o.payment_method || 'cod').toUpperCase()} (${payLabel})`,
    ...(o.notes ? [`Catatan: ${o.notes}`] : []),
    '',
    o.order_type === 'delivery'
      ? 'Pesanan Anda akan segera kami antar. Terima kasih!'
      : 'Silakan datang ke warung untuk mengambil pesanan Anda. Terima kasih!',
  ];
  return `https://wa.me/${o.phone}?text=${encodeURIComponent(lines.join('\n'))}`;
}

module.exports = (db, config) => {
  const r = express.Router();

  /** Buat pesanan. Harga SELALU dihitung ulang di server (client tidak dipercaya). */
  r.post('/', formLimiter(15, 15), validate(orderSchema), (req, res) => {
    const body = req.valid;
    if (body.website) return res.status(201).json({ order: { code: 'WB-OK' } }); // bot: pura-pura sukses

    const settings = getSettings(db);

    const create = db.transaction(() => {
      // 1) gabungkan item duplikat & ambil harga dari DB
      const merged = new Map();
      for (const it of body.items) {
        const row = typeof it.menu_id === 'number'
          ? db.prepare('SELECT id,name,price,is_available FROM menu_items WHERE id = ?').get(it.menu_id)
          : db.prepare('SELECT id,name,price,is_available FROM menu_items WHERE slug = ?').get(it.menu_id);
        if (!row) throw new HttpError(400, `Menu "${it.menu_id}" tidak ditemukan.`, 'menu_not_found');
        if (!row.is_available) throw new HttpError(400, `Maaf, "${row.name}" sedang tidak tersedia.`, 'menu_unavailable');
        const cur = merged.get(row.id);
        const qty = (cur ? cur.qty : 0) + it.qty;
        if (qty > 20) throw new HttpError(400, `Maksimal 20 porsi untuk "${row.name}".`, 'qty_limit');
        merged.set(row.id, { ...row, qty });
      }
      const items = [...merged.values()];
      const subtotal = items.reduce((a, i) => a + i.price * i.qty, 0);
      if (subtotal < settings.min_order) {
        throw new HttpError(400, `Minimal pemesanan ${rupiah(settings.min_order)}.`, 'min_order');
      }

      // 2) promo
      let discount = 0;
      let promoCode = null;
      if (body.promo_code) {
        const p = db.prepare('SELECT * FROM promos WHERE code = ?').get(body.promo_code);
        assertPromoUsable(p, subtotal);
        discount = computeDiscount(p, subtotal);
        promoCode = p.code;
        db.prepare('UPDATE promos SET used_count = used_count + 1 WHERE id = ?').run(p.id);
      }

      // 3) ongkir
      let deliveryFee = 0;
      if (body.order_type === 'delivery') {
        const free = settings.free_delivery_min > 0 && subtotal >= settings.free_delivery_min;
        deliveryFee = free ? 0 : settings.delivery_fee;
      }
      const total = subtotal - discount + deliveryFee;

      // 4) simpan
      const paymentExpiresAt = body.payment_method === 'cod'
        ? null
        : new Date(Date.now() + PAYMENT_TTL_MS).toISOString();
      const code = withUniqueCode('WB', (c) => {
        const paymentRef = generatePaymentRef(body.payment_method, c);
        const info = db.prepare(`INSERT INTO orders
          (code,customer_name,phone,order_type,address,notes,payment_method,payment_status,payment_ref,payment_expires_at,promo_code,subtotal,discount,delivery_fee,total)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          c, body.customer_name, body.phone, body.order_type,
          body.order_type === 'delivery' ? body.address : '', body.notes, body.payment_method,
          'unpaid', paymentRef, paymentExpiresAt, promoCode, subtotal, discount, deliveryFee, total);
        const ins = db.prepare('INSERT INTO order_items (order_id,menu_item_id,name,price,qty) VALUES (?,?,?,?,?)');
        for (const i of items) ins.run(info.lastInsertRowid, i.id, i.name, i.price, i.qty);
        return c;
      });
      return code;
    });

    const code = create();
    const order = loadOrder(db, code);
    res.status(201).json({
      message: 'Pesanan diterima! Kami akan segera mengonfirmasi.',
      order: publicOrder(order),
      whatsapp_url: whatsappUrl(config.whatsapp, order),
    });
  });

  /** Lacak pesanan: butuh kode + nomor HP yang dipakai saat memesan */
  r.get('/:code', formLimiter(60, 15), validate(trackSchema, 'query'), async (req, res) => {
    expireOverdueOrders(db);
    const models = req.app.locals.models;
    const code = String(req.params.code).toUpperCase();
    const record = models && await models.Order.findOne({ where: { code }, include: [{ model: models.OrderItem, as: 'items' }] });
    const o = models ? (record && record.get({ plain: true })) : loadOrder(db, code);
    if (models && o) o.items = o.items.map(i => ({ menu_item_id: i.menu_item_id, name: i.name, price: i.price, qty: i.qty, line_total: i.price * i.qty }));
    // pesan sama untuk "tidak ada" & "HP salah" supaya kode pesanan tidak bisa ditebak
    if (!o || o.phone !== req.valid.phone) throw new HttpError(404, 'Pesanan tidak ditemukan.', 'not_found');
    res.json({ order: publicOrder(o) });
  });

  /** Konfirmasi pembayaran oleh pembeli (QRIS / Transfer Bank) sebelum batas waktu 1 jam */
  r.post('/:code/confirm-payment', formLimiter(20, 15), validate(trackSchema), (req, res) => {
    expireOverdueOrders(db);
    const code = String(req.params.code).toUpperCase();
    const o = loadOrder(db, code);
    if (!o || o.phone !== req.valid.phone) throw new HttpError(404, 'Pesanan tidak ditemukan.', 'not_found');
    if (o.payment_method === 'cod') {
      throw new HttpError(400, 'Pesanan COD tidak memerlukan konfirmasi pembayaran.', 'cod_no_confirm');
    }
    if (o.status === 'cancelled' || o.payment_status === 'expired') {
      throw new HttpError(409, 'Batas waktu pembayaran 1 jam telah lewat dan pesanan dibatalkan.', 'payment_expired');
    }
    if (o.payment_status === 'paid') {
      return res.json({ message: 'Pembayaran sudah diverifikasi.', order: publicOrder(o) });
    }
    db.prepare("UPDATE orders SET payment_status = 'awaiting_verification', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), o.id);
    res.json({
      message: 'Konfirmasi pembayaran diterima. Menunggu verifikasi admin.',
      order: publicOrder(loadOrder(db, code)),
    });
  });

  return r;
};
module.exports.loadOrder = loadOrder;
module.exports.publicOrder = publicOrder;
module.exports.phoneField = phoneField;
module.exports.expireOverdueOrders = expireOverdueOrders;
module.exports.customerReadyWhatsappUrl = customerReadyWhatsappUrl;
