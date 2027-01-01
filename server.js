require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const cloudinary = require('cloudinary').v2;

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '2026';
const MONGODB_URI = process.env.MONGODB_URI || '';
const ORDER_PAYMENT_TIMEOUT_MINUTES = Number(process.env.ORDER_PAYMENT_TIMEOUT_MINUTES || 1440);

const PRODUCT_UPLOAD_DIR = path.join(__dirname, 'public', 'img', 'productos');
fs.mkdirSync(PRODUCT_UPLOAD_DIR, { recursive: true });

const hasCloudinaryConfig = Boolean(
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET
);

if (hasCloudinaryConfig) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

app.use(cors());
app.use(express.json({ limit: '10mb' }));

const productSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    brand: { type: String, default: '' },
    description: { type: String, default: '' },
    price: { type: Number, required: true },
    oldPrice: { type: Number, default: 0 },
    offerEndsAt: { type: Date, default: null },
    stock: { type: Number, default: 0, min: 0 },
    unit: { type: String, default: 'UNID.' },
    badge: { type: String, default: 'Nuevo' },
    image: { type: String, default: '' },
    specs: { type: [String], default: [] },
    ratingAvg: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 }
  },
  { timestamps: true }
);

const productRatingSchema = new mongoose.Schema(
  {
    productCode: { type: String, required: true, uppercase: true, trim: true, index: true },
    voterKey: { type: String, required: true, trim: true },
    stars: { type: Number, required: true, min: 1, max: 5 }
  },
  { timestamps: true }
);
productRatingSchema.index({ productCode: 1, voterKey: 1 }, { unique: true });

const orderSchema = new mongoose.Schema(
  {
    orderCode: { type: String, required: true, unique: true, trim: true },
    clientCode: { type: String, required: true, trim: true },
    date: { type: String, required: true },
    docType: { type: String, required: true },
    clientDoc: { type: String, required: true },
    clientName: { type: String, required: true },
    clientPhone: { type: String, required: true },
    clientAddress: { type: String, required: true },
    clientNotes: { type: String, default: '' },
    subtotal: { type: Number, required: true },
    igv: { type: Number, required: true },
    total: { type: Number, required: true },
    status: { type: String, default: 'PENDIENTE' },
    currentLocation: { type: String, default: 'Recepción Don Emy' },
    estimatedDelivery: { type: String, default: 'Por coordinar' },
    expiresAt: { type: Date, default: null, index: true },
    updatedAt: { type: String, default: '' },
    items: { type: Array, required: true, default: [] }
  },
  { timestamps: true }
);

const orderTrackingSchema = new mongoose.Schema(
  {
    orderCode: { type: String, required: true, index: true },
    status: { type: String, required: true },
    title: { type: String, required: true },
    location: { type: String, required: true },
    note: { type: String, default: '' },
    actor: { type: String, default: 'Sistema' },
    createdAt: { type: String, required: true }
  },
  { timestamps: true }
);

const pdfLogSchema = new mongoose.Schema(
  {
    orderCode: { type: String, required: true },
    clientCode: { type: String, required: true },
    clientDoc: { type: String, required: true },
    clientName: { type: String, required: true },
    docType: { type: String, required: true },
    voucherNumber: { type: String, required: true },
    generatedAt: { type: String, required: true }
  },
  { timestamps: true }
);

const newsletterSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    creado_en: { type: Date, default: Date.now }
  },
  { timestamps: true }
);

const Product = mongoose.model('Product', productSchema);
const ProductRating = mongoose.model('ProductRating', productRatingSchema);
const Order = mongoose.model('Order', orderSchema);
const OrderTracking = mongoose.model('OrderTracking', orderTrackingSchema);
const PdfLog = mongoose.model('PdfLog', pdfLogSchema);
const Newsletter = mongoose.model('Newsletter', newsletterSchema);

function parseOfferEndDate(body = {}, fallback = null) {
  const raw =
    body.offerEndsAt ??
    body.offer_ends_at ??
    body.offerExpiresAt ??
    body.offer_expires_at ??
    body.ofertaHasta ??
    body.oferta_hasta ??
    body.promoEndsAt ??
    body.promo_ends_at;

  if (raw === undefined) return fallback;
  if (raw === null || raw === '') return null;

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return fallback;
    const d = new Date(raw < 1e12 ? raw * 1000 : raw);
    return Number.isNaN(d.getTime()) ? fallback : d;
  }

  const d = new Date(String(raw));
  return Number.isNaN(d.getTime()) ? fallback : d;
}

async function settleExpiredProductOffer(prodDoc) {
  if (!prodDoc || !prodDoc.offerEndsAt) return prodDoc;

  const endMs = new Date(prodDoc.offerEndsAt).getTime();
  if (Number.isNaN(endMs) || endMs > Date.now()) return prodDoc;

  const currentPrice = Number(prodDoc.price || 0);
  const normalPrice = Number(prodDoc.oldPrice || 0);
  const restoredPrice = normalPrice > currentPrice ? normalPrice : currentPrice;

  if (prodDoc._id) {
    await Product.updateOne(
      { _id: prodDoc._id },
      {
        $set: {
          price: restoredPrice,
          oldPrice: 0,
          offerEndsAt: null
        }
      }
    );
  }

  return {
    ...prodDoc,
    price: restoredPrice,
    oldPrice: 0,
    offerEndsAt: null
  };
}

function buildClientCode(doc) {
  const clean = String(doc || '00000000').replace(/\D/g, '');
  return 'CLI-' + clean.slice(-6).padStart(6, '0');
}

function parseStockValue(rawStock, fallback = 0) {
  if (rawStock === undefined || rawStock === null || rawStock === '') {
    return fallback;
  }
  const num = Number(rawStock);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.floor(num);
}

async function recalculateProductRating(productCode, productDoc = null) {
  const cleanCode = String(productCode || '').trim().toUpperCase();
  const stats = await ProductRating.aggregate([
    { $match: { productCode: cleanCode } },
    {
      $group: {
        _id: '$productCode',
        count: { $sum: 1 },
        avg: { $avg: '$stars' }
      }
    }
  ]);

  const ratingCount = stats[0]?.count || 0;
  const ratingAvg = ratingCount > 0 ? +Number(stats[0].avg).toFixed(1) : 0;

  if (productDoc) {
    productDoc.ratingAvg = ratingAvg;
    productDoc.ratingCount = ratingCount;
    await productDoc.save();
  } else {
    await Product.updateOne(
      { code: cleanCode },
      { $set: { ratingAvg, ratingCount } }
    );
  }

  return { ratingAvg, ratingCount };
}

async function restoreOrderStock(orderDoc) {
  const items = Array.isArray(orderDoc?.items) ? orderDoc.items : [];
  let changed = false;

  for (const it of items) {
    if (it && it.stockDeducted && it.id && Number(it.qty) > 0) {
      const prodCode = String(it.id).trim().toUpperCase();
      await Product.updateOne(
        { code: prodCode },
        { $inc: { stock: Number(it.qty) } }
      );
      it.stockDeducted = false;
      changed = true;
    }
  }

  if (changed && typeof orderDoc.markModified === 'function') {
    orderDoc.markModified('items');
  }
  return changed;
}

async function cancelExpiredPendingOrders() {
  const now = new Date();
  const expiredOrders = await Order.find({
    status: 'PENDIENTE',
    expiresAt: { $ne: null, $lte: now }
  });

  for (const order of expiredOrders) {
    const nowIso = now.toISOString();

    await restoreOrderStock(order);
    order.status = 'CANCELADO';
    order.updatedAt = nowIso;
    order.expiresAt = null;
    await order.save();

    await OrderTracking.create({
      orderCode: order.orderCode,
      status: 'CANCELADO',
      title: 'Pedido cancelado automáticamente',
      location: order.currentLocation || 'Recepción · Don Emy',
      note: 'Venció el plazo de 24 horas para confirmar el pago. El stock fue devuelto al catálogo.',
      actor: 'Sistema',
      createdAt: nowIso
    });
  }
}

async function saveProductImage(rawImage, code, fallback = '') {
  const val = String(rawImage || '').trim();
  if (!val) return fallback;

  const match = val.match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return val;

  const safeCode = String(code || 'prod').replace(/[^A-Za-z0-9_-]/g, '_');

  if (hasCloudinaryConfig) {
    const uploaded = await cloudinary.uploader.upload(val, {
      folder: 'donemy/productos',
      public_id: `${safeCode}-${Date.now()}`,
      resource_type: 'image'
    });
    return uploaded.secure_url;
  }

  const extMap = { jpeg: 'jpg', jpg: 'jpg', png: 'png', webp: 'webp', gif: 'gif' };
  const ext = extMap[match[1].toLowerCase()] || 'png';
  const fileName = `${safeCode}-${Date.now()}.${ext}`;
  const fullPath = path.join(PRODUCT_UPLOAD_DIR, fileName);

  fs.writeFileSync(fullPath, Buffer.from(match[2], 'base64'));
  return `/img/productos/${fileName}`;
}

function normalizeText(str = '') {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function detectShippingZone(address = '') {
  const addr = normalizeText(address);

  if (/chillia|chilia|teneria|colpabamba|chinchupata|canta|alborada|allaca|lluchubamba|carhuacocha|rosapampa|shacana|nueva delicia|huanchilca|taullish|nunamarca/.test(addr)) {
    return { zone: 'LOCAL', label: 'Entrega local', extraDays: 0, isAgency: false };
  }

  if (/pataz|tayabamba|huancaspata|parcoy|retamas|llacuabamba|buldibuyo|huaylillas|santiago de challas|urpay|taurija|pias/.test(addr)) {
    return { zone: 'PATAZ', label: 'Envío provincial (Pataz)', extraDays: 1, isAgency: true };
  }

  if (/trujillo|chao|viru|huamachuco|chepen|pacasmayo|otuzco|laredo|esperanza|el porvenir|florencia de mora|huanchaco|victor larco|moche|salaverry|la libertad/.test(addr)) {
    return { zone: 'LA_LIBERTAD', label: 'Agencia / encomienda', extraDays: 2, isAgency: true };
  }

  if (/lima|cajamarca|piura|chiclayo|lambayeque|ancash|chimbote|huaraz|arequipa|cusco|tacna|ica|junin|huancayo|tarapoto|san martin|loreto|iquitos|puno|ayacucho|huanuco|tumbes|ucayali|pucallpa|moquegua|pasco|apurimac|madre de dios|amazonas|chachapoyas/.test(addr)) {
    return { zone: 'NACIONAL', label: 'Agencia interprovincial', extraDays: 4, isAgency: true };
  }

  return { zone: 'DESCONOCIDA', label: 'Por coordinar', extraDays: null, isAgency: true };
}

function detectBadgeStatus(items = []) {
  let hasOutOfStock = false;
  let hasToManufacture = false;

  for (const it of items) {
    const badge = normalizeText(it?.badge || '');

    if (/0\s*stock|sin\s*stock|agotado|no\s*disponible/.test(badge)) {
      hasOutOfStock = true;
    } else if (/fabricar|a\s*pedido|a\s*medida|bajo\s*pedido/.test(badge)) {
      hasToManufacture = true;
    }
  }

  if (hasOutOfStock) return 'SIN_STOCK';
  if (hasToManufacture) return 'POR_FABRICAR';
  return 'EN_STOCK';
}

function computeDefaultEstimatedDelivery(
  items = [],
  baseDate = new Date(),
  clientAddress = '',
  orderTotal = 0
) {
  const badgeStatus = detectBadgeStatus(items);
  const zoneInfo = detectShippingZone(clientAddress);

  if (badgeStatus === 'SIN_STOCK') {
    return 'Por coordinar (sin stock)';
  }

  if (zoneInfo.extraDays === null && badgeStatus === 'EN_STOCK') {
    return 'Por coordinar según ubicación';
  }

  const limaFormatter = new Intl.DateTimeFormat('es-PE', {
    timeZone: 'America/Lima',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  });

  const parts = limaFormatter.formatToParts(baseDate);
  const getPart = (type) => parts.find((p) => p.type === type)?.value || '0';
  const year = Number(getPart('year'));
  const month = Number(getPart('month')) - 1;
  const day = Number(getPart('day'));
  const hour = Number(getPart('hour'));

  const target = new Date(year, month, day);
  const fabDays = badgeStatus === 'POR_FABRICAR' ? 3 : 0;
  const shipDays = zoneInfo.extraDays ?? 1;
  let totalDays = fabDays + shipDays;

  if (badgeStatus === 'EN_STOCK' && shipDays === 0 && hour >= 15) {
    totalDays += 1;
  }

  target.setDate(target.getDate() + totalDays);

  if (target.getDay() === 0) {
    target.setDate(target.getDate() + 1);
  }

  const today = new Date(year, month, day);
  const tomorrow = new Date(year, month, day + 1);

  let dayLabel = target.toLocaleDateString('es-PE', {
    weekday: 'short',
    day: '2-digit',
    month: '2-digit'
  });

  if (target.getTime() === today.getTime()) {
    dayLabel = 'Hoy';
  } else if (target.getTime() === tomorrow.getTime()) {
    dayLabel = 'Mañana';
  }

  if (badgeStatus === 'POR_FABRICAR') {
    const modo = zoneInfo.isAgency
      ? `Fabricación + ${zoneInfo.label}`
      : 'Fabricación + entrega local';
    return `${dayLabel} · ${modo}`;
  }

  if (zoneInfo.isAgency) {
    const fleteNota = Number(orderTotal) > 0 && Number(orderTotal) < 50
      ? ' · Flete por agencia'
      : ` · ${zoneInfo.label}`;
    return `${dayLabel}${fleteNota}`;
  }

  return `${dayLabel} · Entrega local`;
}

function buildStatusTransitionMessage(prevStatus, nextStatus, order) {
  const to = String(nextStatus || '').toUpperCase();
  const destino = order?.clientAddress ? ` (${order.clientAddress})` : '';

  if (to === 'EN PROCESO') {
    return {
      title: 'En preparación y despacho',
      note: `Estamos alistando tu pedido y coordinando su atención o traslado${destino}.`
    };
  }

  if (to === 'ENTREGADO') {
    return {
      title: 'Pedido entregado',
      note: `Entrega confirmada y registrada en el sistema${destino}. ¡Gracias por tu compra!`
    };
  }

  if (to === 'CANCELADO') {
    return {
      title: 'Pedido cancelado',
      note: `El pedido fue cancelado y su stock devuelto al inventario${destino}.`
    };
  }

  return {
    title: 'Pedido pendiente de atención',
    note: `Tu orden se encuentra registrada y en espera de programación o despacho${destino}.`
  };
}

function requireAdminPin(req, res, next) {
  const pin = String(req.headers['x-admin-pin'] || req.body?.pin || req.query?.pin || '');
  const expected = String(ADMIN_PIN);
  const a = Buffer.from(pin, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0 || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ ok: false, error: 'PIN de administrador inválido' });
  }
  next();
}

function createMailTransporter() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null;
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugifyProduct(text = '') {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function resolveAbsoluteUrl(req, rawUrl = '') {
  const baseUrl = (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const clean = String(rawUrl || '').trim();
  if (!clean) return `${baseUrl}/img/logotipo_rojo.webp`;
  if (/^https?:\/\//i.test(clean)) return clean;
  return `${baseUrl}${clean.startsWith('/') ? '' : '/'}${clean}`;
}

function sanitizeHref(url = '') {
  const clean = String(url || '').trim();
  if (/^https?:\/\//i.test(clean)) return clean;
  return '#';
}

function formatMessageWithLinks(raw = '') {
  const text = String(raw || '');
  const tokenRegex = /(\[[^\]]+\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<]+)/gi;

  let result = '';
  let lastIndex = 0;
  let match;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      result += escapeHtml(text.slice(lastIndex, match.index));
    }

    const fullMatch = match[0];
    if (fullMatch.startsWith('[')) {
      const labelMatch = fullMatch.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/i);
      const label = escapeHtml(labelMatch?.[1] || 'clic aquí');
      const href = escapeHtml(sanitizeHref(labelMatch?.[2] || ''));
      result += `<a href="${href}" target="_blank" rel="noopener noreferrer" style="color: #2563EB; font-weight: bold; text-decoration: underline;">${label}</a>`;
    } else {
      const href = escapeHtml(sanitizeHref(fullMatch));
      result += `<a href="${href}" target="_blank" rel="noopener noreferrer" style="color: #2563EB; font-weight: bold; text-decoration: underline;">${href}</a>`;
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    result += escapeHtml(text.slice(lastIndex));
  }

  return result;
}

function getLogoAttachment() {
  const relPath = process.env.LOGO_PATH || path.join('public', 'img', 'logotipo_don_emy_fondo_blanco.jpeg');
  const fullPath = path.isAbsolute(relPath) ? relPath : path.join(__dirname, relPath);

  if (!fs.existsSync(fullPath)) {
    return null;
  }

  return {
    filename: path.basename(fullPath),
    path: fullPath,
    cid: 'logoDonEmy'
  };
}

function buildEmailHtml({ title, message, footerNote, hasLogo = false }) {
  const brandHeader = hasLogo
    ? `
      <img
        src="cid:logoDonEmy"
        alt="Don Emy"
        height="68"
        style="height: 68px; max-height: 68px; width: auto; display: block; border: 0;"
      />
    `
    : `<div style="font-size: 22px; font-weight: bold; color: #1B3A8C; line-height: 1.2;">Don Emy</div>`;

  return `
    <div style="background: #f4f5f7; padding: 28px 14px; font-family: Arial, Helvetica, sans-serif; color: #1f2937;">
      <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
        <div style="padding: 24px 28px 18px 28px; border-bottom: 1px solid #e5e7eb; text-align: left;">
          ${brandHeader}
        </div>
        <div style="padding: 26px 28px;">
          <h2 style="color: #111827; font-size: 19px; font-weight: 700; margin: 0 0 16px 0; line-height: 1.35;">${escapeHtml(title)}</h2>
          <div style="white-space: pre-line; font-size: 14px; line-height: 1.7; color: #374151;">${formatMessageWithLinks(message)}</div>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 26px 0 16px 0;" />
          <p style="font-size: 12px; color: #6b7280; margin: 0 0 6px 0; line-height: 1.5;">Trujillo · Anexo Huanchilca, Chillia - Pataz</p>
          <p style="font-size: 11px; color: #9ca3af; margin: 0; line-height: 1.5;">${escapeHtml(footerNote)}</p>
        </div>
      </div>
    </div>
  `;
}

function buildCatalogListSnapshot(req, products = [], heading = 'Catálogo Don Emy') {
  const cardsHtml = products
    .map((p, idx) => {
      const slug = `${String(p.code || '').toLowerCase()}-${slugifyProduct(p.name)}`;
      const url = resolveAbsoluteUrl(req, `/producto/${slug}`);
      const img = resolveAbsoluteUrl(req, p.image);
      const stockNum = parseStockValue(p.stock, 0);
      const isMadeToOrder = /fabricar|a\s*pedido|a\s*medida|bajo\s*pedido/.test(normalizeText(p.badge || ''));
      const dispon = isMadeToOrder || stockNum > 0 ? `Disponible (${stockNum})` : 'Agotado';

      return `
        <article data-code="${escapeHtml(p.code || '')}">
          <h3><a href="${escapeHtml(url)}">${escapeHtml(p.name || 'Producto')}</a></h3>
          <p>Código: ${escapeHtml(p.code || '')} | Categoría: ${escapeHtml(p.category || '')}${p.brand ? ` | Marca: ${escapeHtml(p.brand)}` : ''}</p>
          <p>Precio: S/ ${Number(p.price || 0).toFixed(2)} ${escapeHtml(p.unit || 'UNID.')} | ${escapeHtml(dispon)}</p>
          ${p.description ? `<p>${escapeHtml(p.description)}</p>` : ''}
          ${img ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(p.name || 'Producto')}" />` : ''}
        </article>
      `;
    })
    .join('\n');

  const itemListLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: heading,
    numberOfItems: products.length,
    itemListElement: products.map((p, i) => {
      const slug = `${String(p.code || '').toLowerCase()}-${slugifyProduct(p.name)}`;
      const url = resolveAbsoluteUrl(req, `/producto/${slug}`);
      const img = resolveAbsoluteUrl(req, p.image);
      const stockNum = parseStockValue(p.stock, 0);
      const isMadeToOrder = /fabricar|a\s*pedido|a\s*medida|bajo\s*pedido/.test(normalizeText(p.badge || ''));
      const inStock = isMadeToOrder || stockNum > 0;
      return {
        '@type': 'ListItem',
        position: i + 1,
        url,
        item: {
          '@type': 'Product',
          name: p.name,
          sku: p.code,
          brand: p.brand ? { '@type': 'Brand', name: p.brand } : undefined,
          category: p.category,
          description: p.description || `${p.name} en ${p.category}`,
          image: img ? [img] : undefined,
          offers: {
            '@type': 'Offer',
            url,
            priceCurrency: 'PEN',
            price: Number(p.price || 0).toFixed(2),
            availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock'
          }
        }
      };
    })
  };

  const htmlBlock = `
    <section id="ssr-catalog-snapshot" aria-label="${escapeHtml(heading)}" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;">
      <h2>${escapeHtml(heading)}</h2>
      ${cardsHtml}
    </section>
  `;

  return { htmlBlock, itemListLd };
}

async function connectDatabase() {
  if (!MONGODB_URI) {
    throw new Error('Falta MONGODB_URI en las variables de entorno (.env)');
  }
  await mongoose.connect(MONGODB_URI);
}

app.get('/api/products', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10);
    const offset = parseInt(req.query.offset, 10) || 0;
    const category = (req.query.category || '').trim();
    const search = (req.query.search || '').trim();
    const sort = String(req.query.sort || 'default').trim();

    const filter = {};
    if (category && category !== 'TODOS' && category !== 'Todos') {
      filter.category = new RegExp(`^${category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    }
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { name: rx },
        { code: rx },
        { category: rx },
        { brand: rx },
        { description: rx }
      ];
    }

    let sortObj = { createdAt: -1, _id: -1 };
    if (sort === 'price-asc') sortObj = { price: 1, createdAt: -1, _id: -1 };
    else if (sort === 'price-desc') sortObj = { price: -1, createdAt: -1, _id: -1 };
    else if (sort === 'name-asc') sortObj = { name: 1, createdAt: -1, _id: -1 };

    const total = await Product.countDocuments(filter);
    let query = Product.find(filter).sort(sortObj);
    if (!isNaN(limit) && limit > 0) {
      query = query.skip(offset).limit(limit);
    }

    const rawRows = await query.lean();
    const rows = await Promise.all(rawRows.map((r) => settleExpiredProductOffer(r)));
    const products = rows.map((r) => {
      const stockNum = parseStockValue(r.stock, 0);
      return {
        id: r.code,
        dbId: r._id,
        code: r.code,
        name: r.name,
        category: r.category,
        brand: r.brand || '',
        description: r.description || '',
        price: r.price,
        oldPrice: r.oldPrice || 0,
        offerEndsAt: r.offerEndsAt || null,
        stock: stockNum,
        cantidad: stockNum,
        unit: r.unit,
        badge: r.badge,
        image: r.image,
        specs: Array.isArray(r.specs) ? r.specs : [],
        ratingAvg: Number(r.ratingAvg || 0),
        ratingCount: Number(r.ratingCount || 0),
        createdAt: r.createdAt || null,
        updatedAt: r.updatedAt || null
      };
    });

    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      ok: true,
      products,
      total,
      hasMore: !isNaN(limit) && limit > 0 ? offset + products.length < total : false
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Error al obtener productos' });
  }
});

app.post('/api/products/:productId/rating', async (req, res) => {
  try {
    const productCode = String(req.params.productId || '').trim().toUpperCase();
    const voterKey = String(req.body?.voterKey || '').trim().slice(0, 80);
    const stars = Number(req.body?.stars);

    if (!productCode || !voterKey) {
      return res.status(400).json({ ok: false, error: 'Falta código de producto o identificador' });
    }
    if (!Number.isInteger(stars) || stars < 0 || stars > 5) {
      return res.status(400).json({ ok: false, error: 'Calificación inválida (debe ser de 0 a 5)' });
    }

    const prod = await Product.findOne({ code: productCode });
    if (!prod) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado' });
    }

    if (stars === 0) {
      await ProductRating.deleteOne({ productCode, voterKey });
    } else {
      await ProductRating.findOneAndUpdate(
        { productCode, voterKey },
        { $set: { stars } },
        { upsert: true, new: true }
      );
    }

    const { ratingAvg, ratingCount } = await recalculateProductRating(productCode, prod);

    res.json({
      ok: true,
      productCode,
      userRating: stars,
      ratingAvg,
      ratingCount
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Error al guardar la calificación' });
  }
});

app.get('/api/products/:productId/ratings', requireAdminPin, async (req, res) => {
  try {
    const productCode = String(req.params.productId || '').trim().toUpperCase();
    const prod = await Product.findOne({ code: productCode }).lean();
    if (!prod) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado' });
    }

    const votes = await ProductRating.find({ productCode })
      .sort({ updatedAt: -1, _id: -1 })
      .lean();

    const breakdown = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const v of votes) {
      const s = Number(v.stars);
      if (breakdown[s] !== undefined) breakdown[s] += 1;
    }

    res.json({
      ok: true,
      productCode,
      productName: prod.name,
      ratingAvg: Number(prod.ratingAvg || 0),
      ratingCount: Number(prod.ratingCount || votes.length),
      breakdown,
      votes: votes.map((v) => ({
        stars: v.stars,
        updatedAt: v.updatedAt || v.createdAt
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Error al consultar calificaciones del producto' });
  }
});

app.post('/api/products', requireAdminPin, async (req, res) => {
  try {
    const {
      code,
      name,
      category,
      brand = '',
      description = '',
      descripcion = '',
      price,
      oldPrice = 0,
      stock = 0,
      cantidad,
      unit = 'UNID.',
      badge = 'Nuevo',
      image,
      specs = []
    } = req.body;

    if (!code || !name || !category || Number(price) <= 0) {
      return res.status(400).json({ ok: false, error: 'Código, nombre, categoría y precio válido son obligatorios' });
    }

    const cleanCode = String(code).trim().toUpperCase();
    const cleanName = String(name).trim();
    const cleanCategory = String(category).trim();
    const cleanBrand = String(brand || '').trim();
    const cleanDescription = String(description || descripcion || '').trim();
    const cleanOldPrice = Number(oldPrice) > 0 ? +Number(oldPrice).toFixed(2) : 0;
    const offerEndsAt = parseOfferEndDate(req.body, null);
    const cleanStock = parseStockValue(stock ?? cantidad, 0);
    const cleanUnit = String(unit).trim() || 'UNID.';
    const cleanBadge = String(badge).trim() || 'Nuevo';
    const nowDate = new Date();

    const specList = Array.isArray(specs)
      ? specs.filter(Boolean)
      : String(specs || '').split(',').map((s) => s.trim()).filter(Boolean);

    const finalImage = await saveProductImage(image, cleanCode, '');

    const createdDoc = await Product.create({
      code: cleanCode,
      name: cleanName,
      category: cleanCategory,
      brand: cleanBrand,
      description: cleanDescription,
      price: +Number(price).toFixed(2),
      oldPrice: cleanOldPrice,
      offerEndsAt,
      stock: cleanStock,
      unit: cleanUnit,
      badge: cleanBadge,
      image: finalImage,
      specs: specList,
      ratingAvg: 0,
      ratingCount: 0,
      createdAt: nowDate,
      updatedAt: nowDate
    });

    res.status(201).json({
      ok: true,
      product: {
        id: cleanCode,
        code: cleanCode,
        name: cleanName,
        category: cleanCategory,
        brand: cleanBrand,
        description: cleanDescription,
        price: +Number(price).toFixed(2),
        oldPrice: cleanOldPrice,
        offerEndsAt: createdDoc.offerEndsAt || null,
        stock: cleanStock,
        cantidad: cleanStock,
        unit: cleanUnit,
        badge: cleanBadge,
        image: finalImage,
        specs: specList,
        ratingAvg: 0,
        ratingCount: 0,
        createdAt: createdDoc.createdAt,
        updatedAt: createdDoc.updatedAt
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.put('/api/products/:productId', requireAdminPin, async (req, res) => {
  try {
    const targetId = String(req.params.productId || '').trim().toUpperCase();
    const existing = await Product.findOne({ code: targetId });
    if (!existing) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado' });
    }

    const {
      code,
      name,
      category,
      brand = '',
      description = '',
      descripcion = '',
      price,
      oldPrice = 0,
      stock,
      cantidad,
      unit = 'UNID.',
      badge = 'Nuevo',
      image,
      specs = []
    } = req.body;

    if (!code || !name || !category || Number(price) <= 0) {
      return res.status(400).json({ ok: false, error: 'Código, nombre, categoría y precio válido son obligatorios' });
    }

    const cleanCode = String(code).trim().toUpperCase();
    const cleanName = String(name).trim();
    const cleanCategory = String(category).trim();
    const cleanBrand = String(brand || '').trim();
    const cleanDescription = String(description || descripcion || '').trim();
    const cleanOldPrice = Number(oldPrice) > 0 ? +Number(oldPrice).toFixed(2) : 0;
    const offerEndsAt = parseOfferEndDate(req.body, existing.offerEndsAt || null);
    const cleanStock = parseStockValue(stock ?? cantidad, parseStockValue(existing.stock, 0));
    const cleanUnit = String(unit).trim() || 'UNID.';
    const cleanBadge = String(badge).trim() || 'Nuevo';
    const nowDate = new Date();

    const specList = Array.isArray(specs)
      ? specs.filter(Boolean)
      : String(specs || '').split(',').map((s) => s.trim()).filter(Boolean);

    const finalImage = await saveProductImage(
      image,
      cleanCode,
      existing.image === '/img/logotipo_rojo.webp' ? '' : (existing.image || '')
    );

    if (cleanCode !== existing.code) {
      await ProductRating.updateMany({ productCode: existing.code }, { $set: { productCode: cleanCode } });
    }

    existing.code = cleanCode;
    existing.name = cleanName;
    existing.category = cleanCategory;
    existing.brand = cleanBrand;
    existing.description = cleanDescription;
    existing.price = +Number(price).toFixed(2);
    existing.oldPrice = cleanOldPrice;
    existing.offerEndsAt = offerEndsAt;
    existing.stock = cleanStock;
    existing.unit = cleanUnit;
    existing.badge = cleanBadge;
    existing.image = finalImage;
    existing.specs = specList;
    existing.createdAt = nowDate;
    existing.updatedAt = nowDate;
    await existing.save();

    res.json({
      ok: true,
      product: {
        id: cleanCode,
        code: cleanCode,
        name: cleanName,
        category: cleanCategory,
        brand: cleanBrand,
        description: cleanDescription,
        price: +Number(price).toFixed(2),
        oldPrice: cleanOldPrice,
        offerEndsAt: existing.offerEndsAt || null,
        stock: cleanStock,
        cantidad: cleanStock,
        unit: cleanUnit,
        badge: cleanBadge,
        image: finalImage,
        specs: specList,
        ratingAvg: Number(existing.ratingAvg || 0),
        ratingCount: Number(existing.ratingCount || 0),
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/products/:productId', requireAdminPin, async (req, res) => {
  try {
    const targetId = String(req.params.productId || '').trim().toUpperCase();
    const deleted = await Product.findOneAndDelete({ code: targetId });
    if (!deleted) {
      return res.status(404).json({ ok: false, error: 'Producto no encontrado' });
    }
    await ProductRating.deleteMany({ productCode: targetId });
    res.json({ ok: true, deletedId: targetId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/orders', async (req, res) => {
  const discountedItems = [];

  try {
    const {
      docType,
      clientDoc,
      clientName,
      clientPhone,
      clientAddress,
      clientNotes = '',
      status = 'PENDIENTE',
      estimatedDelivery = '',
      items = []
    } = req.body;

    if (!docType || !clientDoc || !clientName || !clientPhone || !clientAddress || !Array.isArray(items) || !items.length) {
      return res.status(400).json({ ok: false, error: 'Faltan datos obligatorios o productos en el pedido' });
    }

    const cleanDocType = String(docType).toUpperCase() === 'FACTURA' ? 'FACTURA' : 'BOLETA';
    const cleanDoc = String(clientDoc).trim();
    if (cleanDocType === 'FACTURA' && !/^\d{11}$/.test(cleanDoc)) {
      return res.status(400).json({ ok: false, error: 'El RUC para Factura debe tener 11 dígitos' });
    }
    if (cleanDocType === 'BOLETA' && !/^\d{8}$/.test(cleanDoc)) {
      return res.status(400).json({ ok: false, error: 'El DNI para Boleta debe tener 8 dígitos' });
    }

    const normalizedItems = [];
    for (const it of items) {
      const qty = parseInt(it.qty, 10);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 999) {
        return res.status(400).json({ ok: false, error: 'Cantidad de producto inválida' });
      }

      const itemCode = String(it.id || it.code || '').trim().toUpperCase();
      const rawProd = itemCode ? await Product.findOne({ code: itemCode }).lean() : null;
      const dbProd = rawProd ? await settleExpiredProductOffer(rawProd) : null;

      const price = dbProd ? Number(dbProd.price) : Number(it.price);
      if (!Number.isFinite(price) || price <= 0) {
        return res.status(400).json({ ok: false, error: `Precio inválido para ${it.name || itemCode || 'ítem'}` });
      }

      const effectiveBadge = dbProd ? (dbProd.badge || 'Disponible') : String(it.badge || 'Disponible').trim();
      const isMadeToOrder = /fabricar|a\s*pedido|a\s*medida|bajo\s*pedido/.test(normalizeText(effectiveBadge));

      if (dbProd && !isMadeToOrder) {
        const updatedProd = await Product.findOneAndUpdate(
          { code: dbProd.code, stock: { $gte: qty } },
          { $inc: { stock: -qty } },
          { new: true }
        ).lean();

        if (!updatedProd) {
          for (const prev of discountedItems) {
            await Product.updateOne({ code: prev.code }, { $inc: { stock: prev.qty } });
          }
          const available = parseStockValue(dbProd.stock, 0);
          return res.status(400).json({
            ok: false,
            error: `Stock insuficiente para "${dbProd.name}" (${dbProd.code}). Disponible: ${available}`
          });
        }

        discountedItems.push({ code: dbProd.code, qty });
      }

      normalizedItems.push({
        id: dbProd ? dbProd.code : (itemCode || 'ITEM'),
        name: dbProd ? dbProd.name : String(it.name || 'Producto').trim(),
        category: dbProd ? dbProd.category : String(it.category || '').trim(),
        badge: effectiveBadge,
        unit: dbProd ? dbProd.unit : String(it.unit || 'UNID.').trim(),
        qty,
        price: +price.toFixed(2),
        lineTotal: +(qty * price).toFixed(2),
        image: dbProd ? dbProd.image : String(it.image || '').trim(),
        stockDeducted: Boolean(dbProd && !isMadeToOrder)
      });
    }

    const total = +normalizedItems.reduce((acc, i) => acc + i.lineTotal, 0).toFixed(2);
    const subtotal = +(total / 1.18).toFixed(2);
    const igv = +(total - subtotal).toFixed(2);
    const orderCode =
      req.body.orderCode && /^[A-Za-z0-9-]{4,30}$/.test(String(req.body.orderCode).trim())
        ? String(req.body.orderCode).trim()
        : `cod-pedido-${new Date().getFullYear()}-${String(Math.floor(1000 + Math.random() * 9000))}`;
    const clientCode = buildClientCode(cleanDoc);
    const date = req.body.date || new Date().toLocaleString('es-PE');
    const nowIso = new Date().toISOString();
    const initialLocation = 'Recepción · Don Emy';
    const cleanAddress = String(clientAddress).trim();

    const providedEta = String(estimatedDelivery || '').trim();
    const cleanEta =
      providedEta && providedEta.toLowerCase() !== 'por coordinar'
        ? providedEta
        : computeDefaultEstimatedDelivery(normalizedItems, new Date(), cleanAddress, total);

    const cleanStatus = String(status || 'PENDIENTE').toUpperCase().trim();
    const expiresAt =
      cleanStatus === 'PENDIENTE'
        ? new Date(Date.now() + ORDER_PAYMENT_TIMEOUT_MINUTES * 60 * 1000)
        : null;

    const created = {
      orderCode,
      clientCode,
      date,
      docType: cleanDocType,
      clientDoc: cleanDoc,
      clientName: String(clientName).trim(),
      clientPhone: String(clientPhone).trim(),
      clientAddress: cleanAddress,
      clientNotes: String(clientNotes).trim(),
      subtotal,
      igv,
      total,
      status: cleanStatus,
      currentLocation: initialLocation,
      estimatedDelivery: cleanEta,
      expiresAt,
      updatedAt: nowIso,
      items: normalizedItems
    };

    await Order.create(created);

    await OrderTracking.create({
      orderCode,
      status: cleanStatus,
      title: 'Pedido registrado',
      location: initialLocation,
      note: 'Orden validada y registrada.',
      actor: 'Sistema',
      createdAt: nowIso
    });

    res.status(201).json({ ok: true, order: created });
  } catch (err) {
    for (const prev of discountedItems) {
      await Product.updateOne({ code: prev.code }, { $inc: { stock: prev.qty } }).catch(() => { });
    }
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/orders/:orderCode/track', async (req, res) => {
  try {
    const code = String(req.params.orderCode || '').trim();
    if (!code || code.length > 40) {
      return res.status(400).json({ ok: false, error: 'Código de pedido inválido' });
    }

    const order = await Order.findOne({ orderCode: code }).lean();
    if (!order) {
      return res.status(404).json({ ok: false, error: 'El código de pedido no existe en el sistema' });
    }

    const rawEvents = await OrderTracking.find({ orderCode: code }).sort({ _id: -1 }).lean();
    const events = rawEvents.map((ev) => ({
      id: ev._id,
      status: ev.status,
      title: ev.title,
      location: ev.location,
      note: ev.note,
      actor: ev.actor,
      createdAt: ev.createdAt
    }));

    const items = Array.isArray(order.items) ? order.items : [];
    const resolvedEta =
      order.estimatedDelivery &&
        String(order.estimatedDelivery).trim() &&
        String(order.estimatedDelivery).trim().toLowerCase() !== 'por coordinar'
        ? order.estimatedDelivery
        : computeDefaultEstimatedDelivery(
          items,
          order.createdAt ? new Date(order.createdAt) : new Date(),
          order.clientAddress,
          order.total
        );

    res.json({
      ok: true,
      order: {
        orderCode: order.orderCode,
        clientCode: order.clientCode,
        date: order.date,
        docType: order.docType,
        clientDoc: order.clientDoc,
        clientName: order.clientName,
        clientPhone: order.clientPhone,
        clientAddress: order.clientAddress,
        clientNotes: order.clientNotes,
        subtotal: order.subtotal,
        igv: order.igv,
        total: order.total,
        status: order.status,
        currentLocation: order.currentLocation || 'Recepción Don Emy',
        estimatedDelivery: resolvedEta,
        expiresAt: order.expiresAt || null,
        updatedAt: order.updatedAt || order.createdAt,
        items,
        events
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Error al consultar el pedido' });
  }
});

app.post('/api/orders/:orderCode/tracking', requireAdminPin, async (req, res) => {
  try {
    const code = String(req.params.orderCode || '').trim();
    const order = await Order.findOne({ orderCode: code });
    if (!order) {
      return res.status(404).json({ ok: false, error: 'Pedido no encontrado' });
    }

    const allowedStatuses = ['PENDIENTE', 'EN PROCESO', 'ENTREGADO', 'CANCELADO'];
    const nextStatus = req.body?.status ? String(req.body.status).toUpperCase().trim() : order.status;
    if (!allowedStatuses.includes(nextStatus)) {
      return res.status(400).json({ ok: false, error: 'Estado no válido' });
    }

    const currentStatus = String(order.status || 'PENDIENTE').toUpperCase();
    if (currentStatus === 'ENTREGADO' && nextStatus !== 'ENTREGADO') {
      return res.status(409).json({
        ok: false,
        error: 'Este pedido ya figura como ENTREGADO.'
      });
    }
    if (currentStatus === 'CANCELADO' && nextStatus !== 'CANCELADO') {
      return res.status(409).json({
        ok: false,
        error: 'Este pedido ya figura como CANCELADO.'
      });
    }

    const cleanLocation = String(req.body?.location || '').trim();
    if (cleanLocation.length < 3) {
      return res.status(400).json({ ok: false, error: 'Indica una ubicación válida (mínimo 3 caracteres)' });
    }

    const cleanActor = String(req.body?.actor || 'Admin / Asesor').trim().slice(0, 60);
    const cleanTitle = String(req.body?.title || `Ubicación: ${cleanLocation}`).trim().slice(0, 100);
    const cleanNote = String(req.body?.note || '').trim().slice(0, 250);
    const parsedItems = Array.isArray(order.items) ? order.items : [];
    const nextEta = req.body?.estimatedDelivery !== undefined && String(req.body.estimatedDelivery).trim() !== ''
      ? String(req.body.estimatedDelivery).trim().slice(0, 80)
      : (order.estimatedDelivery || computeDefaultEstimatedDelivery(parsedItems, new Date(), order.clientAddress, order.total));
    const nowIso = new Date().toISOString();

    if (currentStatus === 'EN PROCESO' && nextStatus === 'PENDIENTE') {
      await OrderTracking.deleteMany({ orderCode: code, status: /^EN PROCESO$/i });
    }

    if (nextStatus === 'CANCELADO') {
      await restoreOrderStock(order);
      order.expiresAt = null;
    } else if (nextStatus === 'EN PROCESO' || nextStatus === 'ENTREGADO') {
      order.expiresAt = null;
    }

    order.status = nextStatus;
    order.currentLocation = cleanLocation;
    order.estimatedDelivery = nextEta;
    order.updatedAt = nowIso;
    await order.save();

    await OrderTracking.create({
      orderCode: code,
      status: nextStatus,
      title: cleanTitle,
      location: cleanLocation,
      note: cleanNote,
      actor: cleanActor,
      createdAt: nowIso
    });

    res.json({
      ok: true,
      orderCode: code,
      status: nextStatus,
      currentLocation: cleanLocation,
      estimatedDelivery: nextEta,
      expiresAt: order.expiresAt || null,
      updatedAt: nowIso
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/orders', requireAdminPin, async (req, res) => {
  try {
    const rows = await Order.find().sort({ _id: -1 }).lean();
    const orders = rows.map((r) => ({
      orderCode: r.orderCode,
      clientCode: r.clientCode,
      date: r.date,
      docType: r.docType,
      clientDoc: r.clientDoc,
      clientName: r.clientName,
      clientPhone: r.clientPhone,
      clientAddress: r.clientAddress,
      clientNotes: r.clientNotes,
      subtotal: r.subtotal,
      igv: r.igv,
      total: r.total,
      status: r.status,
      currentLocation: r.currentLocation || 'Recepción Don Emy',
      estimatedDelivery: r.estimatedDelivery || 'Por coordinar',
      expiresAt: r.expiresAt || null,
      updatedAt: r.updatedAt || r.createdAt,
      items: Array.isArray(r.items) ? r.items : []
    }));

    const pdfLogs = await PdfLog.find().sort({ _id: -1 }).lean();
    res.json({ ok: true, orders, pdfLogs });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch('/api/orders/:orderCode/status', requireAdminPin, async (req, res) => {
  try {
    const { orderCode } = req.params;
    const { status } = req.body;
    const allowed = ['PENDIENTE', 'EN PROCESO', 'ENTREGADO', 'CANCELADO'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ ok: false, error: 'Estado no válido' });
    }

    const order = await Order.findOne({ orderCode });
    if (!order) {
      return res.status(404).json({ ok: false, error: 'Pedido no encontrado' });
    }

    const currentStatus = String(order.status || 'PENDIENTE').toUpperCase();
    if (currentStatus === status) {
      return res.json({ ok: true, orderCode, status, updatedAt: order.updatedAt });
    }

    if (currentStatus === 'ENTREGADO' && status !== 'ENTREGADO') {
      return res.status(409).json({
        ok: false,
        error: 'Este pedido ya figura como ENTREGADO.'
      });
    }
    if (currentStatus === 'CANCELADO' && status !== 'CANCELADO') {
      return res.status(409).json({
        ok: false,
        error: 'Este pedido ya figura como CANCELADO.'
      });
    }

    const nowIso = new Date().toISOString();
    const location = order.currentLocation || 'Recepción Don Emy';

    if (status === 'CANCELADO') {
      await restoreOrderStock(order);
      order.expiresAt = null;
    } else if (status === 'EN PROCESO' || status === 'ENTREGADO') {
      order.expiresAt = null;
    }

    if (currentStatus === 'EN PROCESO' && status === 'PENDIENTE') {
      await OrderTracking.deleteMany({ orderCode, status: /^EN PROCESO$/i });

      order.status = 'PENDIENTE';
      order.updatedAt = nowIso;
      await order.save();

      const { title, note } = buildStatusTransitionMessage('EN PROCESO', 'PENDIENTE', order);
      const pendingEvent = await OrderTracking.findOne({ orderCode, status: /^PENDIENTE$/i }).sort({ _id: 1 });

      if (pendingEvent) {
        pendingEvent.title = title;
        pendingEvent.location = location;
        pendingEvent.note = note;
        pendingEvent.actor = 'Admin';
        pendingEvent.createdAt = nowIso;
        await pendingEvent.save();
      } else {
        await OrderTracking.create({
          orderCode,
          status: 'PENDIENTE',
          title,
          location,
          note,
          actor: 'Admin',
          createdAt: nowIso
        });
      }

      return res.json({ ok: true, orderCode, status: 'PENDIENTE', updatedAt: nowIso });
    }

    const { title, note } = buildStatusTransitionMessage(currentStatus, status, order);

    order.status = status;
    order.updatedAt = nowIso;
    await order.save();

    await OrderTracking.create({
      orderCode,
      status,
      title,
      location,
      note,
      actor: 'Admin',
      createdAt: nowIso
    });

    res.json({ ok: true, orderCode, status, updatedAt: nowIso });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/pdfs', requireAdminPin, async (req, res) => {
  try {
    const { orderCode, docType, voucherNumber } = req.body;
    const ord = await Order.findOne({ orderCode }).lean();
    if (!ord) {
      return res.status(404).json({ ok: false, error: 'Pedido no encontrado para registrar PDF' });
    }

    const entry = {
      orderCode: ord.orderCode,
      clientCode: ord.clientCode,
      clientDoc: ord.clientDoc,
      clientName: ord.clientName,
      docType: docType || ord.docType,
      voucherNumber: voucherNumber || ord.orderCode,
      generatedAt: new Date().toLocaleString('es-PE')
    };

    await PdfLog.create(entry);
    res.status(201).json({ ok: true, pdfLog: entry });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/newsletter', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    return res.status(400).json({ ok: false, error: 'Correo inválido' });
  }

  try {
    const existing = await Newsletter.findOne({ email }).lean();
    if (!existing) {
      await Newsletter.create({ email });

      const transporter = createMailTransporter();
      if (transporter) {
        const logoAttachment = getLogoAttachment();
        const welcomeMsg =
          '¡Gracias por suscribirte a Don Emy!\n\n' +
          'A partir de ahora recibirás nuestras novedades, ofertas de la semana y promociones exclusivas directamente en tu correo.';

        await transporter.sendMail({
          from: `"Don Emy" <${process.env.SMTP_USER}>`,
          to: email,
          subject: '¡Bienvenido a Don Emy!',
          text: welcomeMsg,
          html: buildEmailHtml({
            title: '¡Bienvenido a nuestro boletín!',
            message: welcomeMsg,
            footerNote: 'Recibiste este correo porque acabas de suscribirte en nuestra web.',
            hasLogo: Boolean(logoAttachment)
          }),
          attachments: logoAttachment ? [logoAttachment] : []
        }).catch(() => {});
      }
    }

    return res.json({ ok: true, message: 'Correo registrado en el boletín' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Error al guardar en la base de datos' });
  }
});

app.get('/api/newsletter', requireAdminPin, async (req, res) => {
  try {
    const rows = await Newsletter.find().sort({ _id: -1 }).lean();
    const subscribers = rows.map((r) => ({
      id: r._id,
      email: r.email,
      creado_en: r.creado_en
    }));
    res.json({ ok: true, subscribers, total: subscribers.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Error al obtener suscriptores' });
  }
});

app.post('/api/newsletter/send', requireAdminPin, async (req, res) => {
  try {
    const subject = String(req.body?.subject || '').trim();
    const message = String(req.body?.message || '').trim();

    if (!subject || !message) {
      return res.status(400).json({ ok: false, error: 'Escribe un asunto y un mensaje.' });
    }

    const transporter = createMailTransporter();
    if (!transporter) {
      return res.status(500).json({
        ok: false,
        error: 'El servicio de correos no está disponible en este momento. Verifica la configuración.'
      });
    }

    const requestedEmails = Array.isArray(req.body?.emails)
      ? req.body.emails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
      : [];

    const subscribers = requestedEmails.length
      ? requestedEmails.map((email) => ({ email }))
      : await Newsletter.find().sort({ _id: 1 }).lean();

    if (!subscribers.length) {
      return res.status(400).json({ ok: false, error: 'No hay correos suscritos para enviar.' });
    }

    const logoAttachment = getLogoAttachment();
    const attachments = logoAttachment ? [logoAttachment] : [];
    const hasLogo = Boolean(logoAttachment);

    let sent = 0;
    const failed = [];

    for (const sub of subscribers) {
      try {
        await transporter.sendMail({
          from: `"Don Emy" <${process.env.SMTP_USER}>`,
          to: sub.email,
          subject,
          text: message,
          html: buildEmailHtml({
            title: subject,
            message,
            footerNote: 'Recibiste este mensaje porque estás suscrito al boletín de novedades y ofertas.',
            hasLogo
          }),
          attachments
        });
        sent += 1;
      } catch (mailErr) {
        console.error('Error SMTP al enviar a', sub.email, '->', mailErr.message);
        failed.push({ email: sub.email, error: mailErr.message });
      }
    }

    res.json({ ok: true, total: subscribers.length, sent, failed });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: 'Error al procesar el envío del boletín.' });
  }
});

app.delete('/api/newsletter/:id', requireAdminPin, async (req, res) => {
  try {
    const deleted = await Newsletter.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ ok: false, error: 'Suscriptor no encontrado' });
    }
    res.json({ ok: true, deletedId: req.params.id });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Error al eliminar suscriptor' });
  }
});

app.delete('/api/orders/:orderCode', requireAdminPin, async (req, res) => {
  try {
    const { orderCode } = req.params;
    const { confirmCode } = req.body || {};

    if (!confirmCode || confirmCode.trim() !== orderCode) {
      return res.status(400).json({
        ok: false,
        error: 'Debes confirmar escribiendo el código exacto del pedido'
      });
    }

    const deleted = await Order.findOneAndDelete({ orderCode }).lean();
    if (!deleted) {
      return res.status(404).json({ ok: false, error: 'Pedido no encontrado' });
    }

    await restoreOrderStock(deleted);
    await OrderTracking.deleteMany({ orderCode });

    res.json({ ok: true, deletedOrderCode: orderCode });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/rastreo', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'rastreo.html'));
});

app.get('/terminos-y-condiciones', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terminos.html'));
});

app.get('/politicas-de-privacidad', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacidad.html'));
});

app.get('/index.html', (req, res) => res.redirect(301, '/catalogo'));
app.get('/inicio.html', (req, res) => res.redirect(301, '/'));
app.get('/rastreo.html', (req, res) => res.redirect(301, '/rastreo'));
app.get('/terminos.html', (req, res) => res.redirect(301, '/terminos-y-condiciones'));
app.get('/privacidad.html', (req, res) => res.redirect(301, '/politicas-de-privacidad'));

connectDatabase()
  .then(() => {
    cancelExpiredPendingOrders().catch((e) => { });
    setInterval(() => {
      cancelExpiredPendingOrders().catch((e) => { });
    }, 60 * 1000);

    app.get('/', async (req, res) => {
      try {
        const inicioPath = path.join(__dirname, 'public', 'inicio.html');
        if (!fs.existsSync(inicioPath)) {
          return res.status(404).send('Inicio no encontrado');
        }

        let html = fs.readFileSync(inicioPath, 'utf8');
        const rawFeatured = await Product.find({}).sort({ createdAt: -1, _id: -1 }).limit(4).lean();
        const featured = await Promise.all(rawFeatured.map((r) => settleExpiredProductOffer(r)));

        const homeUrl = resolveAbsoluteUrl(req, '/');
        const logoUrl = resolveAbsoluteUrl(req, '/img/logotipo_rojo.webp');
        const { htmlBlock, itemListLd } = buildCatalogListSnapshot(
          req,
          featured,
          'Productos Destacados · Don Emy'
        );

        const headTags = [
          `<link rel="canonical" href="${escapeHtml(homeUrl)}" />`,
          `<meta property="og:url" content="${escapeHtml(homeUrl)}" />`,
          `<meta property="og:image" content="${escapeHtml(logoUrl)}" />`,
          `<meta name="twitter:image" content="${escapeHtml(logoUrl)}" />`,
          `<script type="application/ld+json">${JSON.stringify(itemListLd).replace(/</g, '\\u003c')}</script>`
        ].join('\n        ');

        html = html.replace('</head>', `        ${headTags}\n</head>`);
        if (/<body([^>]*)>/i.test(html)) {
          html = html.replace(/<body([^>]*)>/i, `<body$1>\n${htmlBlock}`);
        }

        res.type('html').send(html);
      } catch (err) {
        res.status(500).send('Error al cargar la página de inicio');
      }
    });

    app.get('/catalogo', async (req, res) => {
      try {
        const indexPath = path.join(__dirname, 'public', 'index.html');
        if (!fs.existsSync(indexPath)) {
          return res.status(404).send('Catálogo no encontrado');
        }

        let html = fs.readFileSync(indexPath, 'utf8');
        const rawProducts = await Product.find({}).sort({ createdAt: -1, _id: -1 }).limit(50).lean();
        const products = await Promise.all(rawProducts.map((r) => settleExpiredProductOffer(r)));

        const catalogUrl = resolveAbsoluteUrl(req, '/catalogo');
        const { htmlBlock, itemListLd } = buildCatalogListSnapshot(
          req,
          products,
          'Catálogo Completo · Don Emy'
        );

        const headTags = [
          `<link rel="canonical" href="${escapeHtml(catalogUrl)}" />`,
          `<meta property="og:url" content="${escapeHtml(catalogUrl)}" />`,
          `<script type="application/ld+json">${JSON.stringify(itemListLd).replace(/</g, '\\u003c')}</script>`
        ].join('\n        ');

        html = html.replace('</head>', `        ${headTags}\n</head>`);
        if (/<body([^>]*)>/i.test(html)) {
          html = html.replace(/<body([^>]*)>/i, `<body$1>\n${htmlBlock}`);
        }

        res.type('html').send(html);
      } catch (err) {
        res.status(500).send('Error al cargar el catálogo');
      }
    });

    app.get('/producto/:slug', async (req, res) => {
      try {
        const rawSlug = String(req.params.slug || '').trim();
        const possibleCode = rawSlug.split('-')[0]?.toUpperCase();

        const rawProd =
          (possibleCode ? await Product.findOne({ code: possibleCode }).lean() : null) ||
          (await Product.findOne({ code: rawSlug.toUpperCase() }).lean());

        const indexPath = path.join(__dirname, 'public', 'index.html');
        if (!fs.existsSync(indexPath)) {
          return res.status(404).send('Catálogo no encontrado');
        }

        let html = fs.readFileSync(indexPath, 'utf8');
        const prod = rawProd ? await settleExpiredProductOffer(rawProd) : null;

        if (prod) {
          const slug = `${String(prod.code || '').toLowerCase()}-${slugifyProduct(prod.name)}`;
          const productUrl = resolveAbsoluteUrl(req, `/producto/${slug}`);
          const title = `${prod.name} | Don Emy`;
          const desc =
            prod.description ||
            `${prod.name} en ${prod.category} — Precio S/ ${Number(prod.price || 0).toFixed(2)}. Compra en Don Emy.`;
          const img = resolveAbsoluteUrl(req, prod.image);
          const stockNum = parseStockValue(prod.stock, 0);
          const isMadeToOrder = /fabricar|a\s*pedido|a\s*medida|bajo\s*pedido/.test(normalizeText(prod.badge || ''));
          const inStock = isMadeToOrder || stockNum > 0;

          const jsonLd = {
            '@context': 'https://schema.org',
            '@type': 'Product',
            name: prod.name,
            sku: prod.code,
            brand: prod.brand ? { '@type': 'Brand', name: prod.brand } : undefined,
            category: prod.category,
            description: desc,
            url: productUrl,
            image: img ? [img] : undefined,
            offers: {
              '@type': 'Offer',
              url: productUrl,
              priceCurrency: 'PEN',
              price: Number(prod.price || 0).toFixed(2),
              availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock'
            }
          };

          const headTags = [
            `<meta name="description" content="${escapeHtml(desc.slice(0, 155))}" />`,
            `<link rel="canonical" href="${escapeHtml(productUrl)}" />`,
            `<meta property="og:title" content="${escapeHtml(title)}" />`,
            `<meta property="og:description" content="${escapeHtml(desc.slice(0, 155))}" />`,
            `<meta property="og:url" content="${escapeHtml(productUrl)}" />`,
            `<meta property="og:image" content="${escapeHtml(img)}" />`,
            `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>`,
            `<script>
          window.__PRELOADED_PRODUCT__ = ${JSON.stringify({
            id: prod.code,
            code: prod.code,
            name: prod.name,
            category: prod.category,
            brand: prod.brand || '',
            description: prod.description || '',
            price: prod.price,
            oldPrice: prod.oldPrice || 0,
            offerEndsAt: prod.offerEndsAt || null,
            stock: stockNum,
            cantidad: stockNum,
            unit: prod.unit || 'UNID.',
            badge: prod.badge || '',
            image: prod.image || '',
            specs: Array.isArray(prod.specs) ? prod.specs : [],
            url: `/producto/${slug}`
          }).replace(/</g, '\\u003c')};
        </script>`
          ].join('\n        ');

          const ssrSnapshot = `
      <section id="ssr-product-data" data-product-code="${escapeHtml(prod.code)}" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;">
        <h1>${escapeHtml(prod.name)}</h1>
        <p>Código: ${escapeHtml(prod.code)}</p>
        <p>Categoría: ${escapeHtml(prod.category)}</p>
        <p>Precio: S/ ${Number(prod.price || 0).toFixed(2)} ${escapeHtml(prod.unit || 'UNID.')}</p>
        <p>Disponibilidad: ${inStock ? 'Disponible' : 'Sin stock'}</p>
        <p>${escapeHtml(desc)}</p>
        ${img ? `<img src="${escapeHtml(img)}" alt="${escapeHtml(prod.name)}" />` : ''}
      </section>
    `;

          html = /<title>.*?<\/title>/i.test(html)
            ? html.replace(/<title>.*?<\/title>/i, `<title>${escapeHtml(title)}</title>`)
            : html.replace('</head>', `<title>${escapeHtml(title)}</title>\n</head>`);

          if (/<meta\s+property="og:image"[^>]*>/i.test(html)) {
            html = html.replace(
              /<meta\s+property="og:image"[^>]*>/i,
              `<meta property="og:image" content="${escapeHtml(img)}" />`
            );
          }

          html = html.replace('</head>', `        ${headTags}\n</head>`);
          if (/<body([^>]*)>/i.test(html)) {
            html = html.replace(/<body([^>]*)>/i, `<body$1>\n${ssrSnapshot}`);
          }
        }

        res.type('html').send(html);
      } catch (err) {
        res.status(500).send('Error al cargar el producto');
      }
    });

    app.get('/sitemap.xml', async (req, res) => {
      try {
        const baseUrl = (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
        const products = await Product.find({}, { code: 1, name: 1, updatedAt: 1 }).lean();
        const today = new Date().toISOString().split('T')[0];

        const staticPages = [
          { path: '/', changefreq: 'daily', priority: '1.0' },
          { path: '/catalogo', changefreq: 'daily', priority: '0.9' },
          { path: '/rastreo', changefreq: 'weekly', priority: '0.6' },
          { path: '/terminos-y-condiciones', changefreq: 'monthly', priority: '0.4' },
          { path: '/politicas-de-privacidad', changefreq: 'monthly', priority: '0.4' }
        ];

        const staticUrls = staticPages
          .map(
            (page) => `
          <url>
            <loc>${baseUrl}${page.path}</loc>
            <lastmod>${today}</lastmod>
            <changefreq>${page.changefreq}</changefreq>
            <priority>${page.priority}</priority>
          </url>`
          )
          .join('');

        const productUrls = products
          .map((p) => {
            const slug = `${String(p.code || '').toLowerCase()}-${slugifyProduct(p.name)}`;
            const lastmod = p.updatedAt ? new Date(p.updatedAt).toISOString().split('T')[0] : today;
            return `
          <url>
            <loc>${baseUrl}/producto/${slug}</loc>
            <lastmod>${lastmod}</lastmod>
            <changefreq>weekly</changefreq>
            <priority>0.8</priority>
          </url>`;
          })
          .join('');

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${staticUrls}${productUrls}
</urlset>`;

        res.type('application/xml').send(xml);
      } catch (err) {
        res.status(500).send('Error al generar sitemap');
      }
    });

    app.use(express.static(path.join(__dirname, 'public')));

    app.listen(PORT, () => {
      console.log(`Servidor BITSYNE corriendo en http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    process.exit(1);
  });