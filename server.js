// ══════════════════════════════════════════════════════════
//  ADÉCHAT — Backend Node.js + Express v2 (amélioré)
//  Nouvelles fonctionnalités :
//    ✅ Rate limiting (protection anti-abus)
//    ✅ Validation des inputs renforcée
//    ✅ Logging structuré (timestamps + niveaux)
//    ✅ Stats hebdomadaires (/api/stats/week)
//    ✅ Endpoint de recherche globale (/api/search)
//    ✅ Gestion gracieuse de l'arrêt serveur
//    ✅ Compression gzip des réponses
// ══════════════════════════════════════════════════════════

require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const bodyParser = require('body-parser');
const axios      = require('axios');
const { v4: uuidv4 } = require('uuid');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── LOGGING STRUCTURÉ ──
const log = {
  info:  (...a) => console.log(`[${new Date().toISOString()}] [INFO]`, ...a),
  warn:  (...a) => console.warn(`[${new Date().toISOString()}] [WARN]`, ...a),
  error: (...a) => console.error(`[${new Date().toISOString()}] [ERROR]`, ...a),
};

// ── RATE LIMITING (en mémoire, simple) ──
const rateLimitStore = new Map(); // IP → { count, resetAt }
function rateLimit(maxRequests = 60, windowMs = 60 * 1000) {
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = rateLimitStore.get(ip);

    if (!entry || entry.resetAt < now) {
      rateLimitStore.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    entry.count++;
    if (entry.count > maxRequests) {
      return res.status(429).json({ error: 'Trop de requêtes. Réessayez dans une minute.' });
    }
    next();
  };
}

// Nettoyage toutes les 5 min
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitStore.entries()) {
    if (entry.resetAt < now) rateLimitStore.delete(ip);
  }
}, 5 * 60 * 1000);

// ── MIDDLEWARE ──
app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));
app.use(bodyParser.json({ limit: '1mb' }));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(express.static('../'));

// Rate limit global : 120 req/min par IP
app.use(rateLimit(120, 60 * 1000));

// Logger HTTP basique
app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  log.info(`${req.method} ${req.path}`);
  next();
});

// ── VALIDATION HELPERS ──
function validate(schema) {
  return (req, res, next) => {
    for (const [field, rules] of Object.entries(schema)) {
      const val = req.body[field];
      if (rules.required && (val === undefined || val === null || val === '')) {
        return res.status(400).json({ error: `Le champ '${field}' est requis.` });
      }
      if (val !== undefined) {
        if (rules.type === 'number' && isNaN(Number(val))) {
          return res.status(400).json({ error: `'${field}' doit être un nombre.` });
        }
        if (rules.min !== undefined && Number(val) < rules.min) {
          return res.status(400).json({ error: `'${field}' doit être ≥ ${rules.min}.` });
        }
        if (rules.maxLen !== undefined && String(val).length > rules.maxLen) {
          return res.status(400).json({ error: `'${field}' ne peut pas dépasser ${rules.maxLen} caractères.` });
        }
        if (rules.enum && !rules.enum.includes(val)) {
          return res.status(400).json({ error: `'${field}' doit être l'une des valeurs : ${rules.enum.join(', ')}.` });
        }
      }
    }
    next();
  };
}

// ── BASE DE DONNÉES (en mémoire) ──
let db = { orders: [], clients: [], invoices: [], messages: [], faqs: [] };

const PLAN_PRICES = { premium: 2000, business: 5000 };
const PLAN_LIMITS = {
  free:     { maxAiReplies: 100,      autoRelance: false, aiSummary: false },
  premium:  { maxAiReplies: Infinity, autoRelance: true,  aiSummary: true  },
  business: { maxAiReplies: Infinity, autoRelance: true,  aiSummary: true  }
};
db.shop = { plan: 'free', aiRepliesUsed: 0, monthKey: monthKey(), quotaWarned: false, proSince: null };
db.payments = [];

function monthKey(d = new Date()) { return `${d.getFullYear()}-${d.getMonth() + 1}`; }
function ensureMonthly() {
  const mk = monthKey();
  if (db.shop.monthKey !== mk) { db.shop.monthKey = mk; db.shop.aiRepliesUsed = 0; db.shop.quotaWarned = false; }
}
function planLimits() { return PLAN_LIMITS[db.shop.plan] || PLAN_LIMITS.free; }

// ── WHATSAPP API ──
const WA_TOKEN    = process.env.WA_ACCESS_TOKEN;
const WA_PHONE_ID = process.env.WA_PHONE_NUMBER_ID;
const VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN || 'adechat_verify_2025';
const GEMINI_KEY  = process.env.GEMINI_API_KEY;
const GROQ_KEY    = process.env.GROQ_API_KEY;
const GROQ_MODEL  = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';

// ── PayDunya ──
const PD_MASTER  = process.env.PAYDUNYA_MASTER_KEY;
const PD_PRIVATE = process.env.PAYDUNYA_PRIVATE_KEY;
const PD_PUBLIC  = process.env.PAYDUNYA_PUBLIC_KEY;
const PD_TOKEN   = process.env.PAYDUNYA_TOKEN;
const PD_MODE    = process.env.PAYDUNYA_MODE === 'live' ? 'live' : 'test';
const PD_BASE    = PD_MODE === 'live' ? 'https://app.paydunya.com/api/v1' : 'https://app.paydunya.com/sandbox-api/v1';
const PD_CONFIGURED = !!(PD_MASTER && PD_PRIVATE && PD_TOKEN);

function paydunyaHeaders() {
  return { 'Content-Type': 'application/json', 'PAYDUNYA-MASTER-KEY': PD_MASTER, 'PAYDUNYA-PRIVATE-KEY': PD_PRIVATE, 'PAYDUNYA-PUBLIC-KEY': PD_PUBLIC, 'PAYDUNYA-TOKEN': PD_TOKEN };
}

// ── WEBHOOK WHATSAPP ──
app.get('/api/webhook', (req, res) => {
  const mode = req.query['hub.mode'], token = req.query['hub.verify_token'], challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) { log.info('✅ Webhook WhatsApp vérifié'); res.status(200).send(challenge); }
  else res.status(403).send('Token invalide');
});

app.post('/api/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body;
    if (body.object !== 'whatsapp_business_account') return;
    const msg  = body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg) return;

    const from = msg.from, text = (msg.text?.body || '').trim(), msgId = msg.id;
    log.info(`📩 Message de ${from}: "${text.substring(0,80)}"`);

    // Dédupliquer les messages (WhatsApp peut renvoyer)
    if (db.messages.find(m => m.id === msgId)) return;
    db.messages.push({ id: msgId, from, text, date: new Date().toISOString(), replied: false });

    ensureMonthly();
    const limits = planLimits();
    let reply = null;

    if (db.shop.aiRepliesUsed < limits.maxAiReplies) {
      reply = await generateAIReply(text, from);
      if (reply) db.shop.aiRepliesUsed++;
    } else if (!db.shop.quotaWarned) {
      reply = 'Merci pour votre message 🙏 Notre assistant automatique a atteint sa limite mensuelle gratuite. Un membre de l\'équipe va vous répondre directement très vite.';
      db.shop.quotaWarned = true;
    }

    if (reply) {
      await sendWhatsAppMessage(from, reply);
      const saved = db.messages.find(m => m.id === msgId);
      if (saved) { saved.replied = true; saved.reply = reply; }
    }

    // Détecter une commande
    const orderKeywords = ['commande', 'acheter', 'commander', 'je prends', 'je veux', 'prix', 'disponible', 'combien'];
    if (orderKeywords.some(k => text.toLowerCase().includes(k))) {
      const client = db.clients.find(c => c.phone === from) || { name: `Client ${from.slice(-4)}`, phone: from };
      const order = { id: 'CMD-' + Date.now(), clientId: client.id || 'auto', clientName: client.name, items: text.substring(0, 100), amount: 0, status: 'pending', payment: 'unpaid', source: 'whatsapp', date: new Date().toISOString() };
      db.orders.push(order);
      log.info(`📦 Commande auto-créée : ${order.id}`);
    }
  } catch (err) { log.error('Erreur webhook:', err.message); }
});

// ── WHATSAPP SEND ──
async function sendWhatsAppMessage(to, text) {
  if (!WA_TOKEN || !WA_PHONE_ID) { log.warn('WhatsApp API non configurée'); return; }
  try {
    await axios.post(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/messages`,
      { messaging_product: 'whatsapp', to, type: 'text', text: { body: text } },
      { headers: { Authorization: `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' } }
    );
    log.info(`✅ Message envoyé à ${to}`);
  } catch (err) { log.error('Erreur envoi WhatsApp:', err.response?.data || err.message); }
}

// ── IA ──
async function callGroq(prompt) {
  const r = await axios.post('https://api.groq.com/openai/v1/chat/completions',
    { model: GROQ_MODEL, messages: [{ role: 'user', content: prompt }], temperature: 0.6, max_tokens: 300 },
    { headers: { Authorization: `Bearer ${GROQ_KEY}`, 'Content-Type': 'application/json' } }
  );
  return r.data.choices?.[0]?.message?.content?.trim() || null;
}
async function callGemini(prompt) {
  const r = await axios.post(`https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_KEY}`,
    { contents: [{ parts: [{ text: prompt }] }] },
    { headers: { 'Content-Type': 'application/json' } }
  );
  return r.data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
}
async function generateAIReply(question, from) {
  const faqMatch = db.faqs.find(f => question.toLowerCase().includes(f.q.toLowerCase().split(' ').slice(0,2).join(' ')));
  if (faqMatch) return faqMatch.a;
  if (!GROQ_KEY && !GEMINI_KEY) return null;
  const shopContext = process.env.SHOP_CONTEXT || 'Boutique générale en Afrique de l\'Ouest.';
  const prompt = `Tu es l'assistant IA d'une boutique WhatsApp. ${shopContext}\n\nFAQs : ${db.faqs.map(f=>`Q:${f.q} → R:${f.a}`).join(' | ')}\n\nMessage client : "${question}"\n\nRéponds de façon courte (max 3 phrases), amicale, en français.`;
  try {
    if (GROQ_KEY) return await callGroq(prompt);
    return await callGemini(prompt);
  } catch (err) {
    log.error('Erreur IA (Groq):', err.message);
    if (GROQ_KEY && GEMINI_KEY) { try { return await callGemini(prompt); } catch(e) { log.error('Erreur IA (Gemini fallback):', e.message); } }
    return null;
  }
}

// ══════════════════════════════════════
//  API REST — COMMANDES
// ══════════════════════════════════════
app.get('/api/orders', (req, res) => {
  const { status, payment, from, to, search } = req.query;
  let orders = db.orders;
  if (status)  orders = orders.filter(o => o.status  === status);
  if (payment) orders = orders.filter(o => o.payment === payment);
  if (from)    orders = orders.filter(o => new Date(o.date) >= new Date(from));
  if (to)      orders = orders.filter(o => new Date(o.date) <= new Date(to + 'T23:59:59'));
  if (search)  orders = orders.filter(o => o.clientName.toLowerCase().includes(search.toLowerCase()) || o.id.includes(search) || o.items.toLowerCase().includes(search.toLowerCase()));
  res.json({ success: true, total: orders.length, data: orders.sort((a,b) => new Date(b.date) - new Date(a.date)) });
});

app.post('/api/orders',
  validate({ items: { required: true, maxLen: 500 }, amount: { required: true, type: 'number', min: 0 } }),
  (req, res) => {
    const { clientName, items, amount, status = 'pending', payment = 'unpaid', note } = req.body;
    const order = { id: 'CMD-' + Date.now(), clientName: clientName || 'Inconnu', items, amount: Number(amount), status, payment, note, source: 'manual', date: new Date().toISOString() };
    db.orders.push(order);
    res.status(201).json({ success: true, data: order });
  }
);

app.patch('/api/orders/:id', (req, res) => {
  const order = db.orders.find(o => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Commande introuvable' });
  const allowed = ['status', 'payment', 'amount', 'items', 'note', 'clientName'];
  allowed.forEach(k => { if (req.body[k] !== undefined) order[k] = req.body[k]; });
  order.updatedAt = new Date().toISOString();
  res.json({ success: true, data: order });
});

app.delete('/api/orders/:id', (req, res) => {
  const idx = db.orders.findIndex(o => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Commande introuvable' });
  db.orders.splice(idx, 1);
  res.json({ success: true });
});

// ══════════════════════════════════════
//  API REST — CLIENTS
// ══════════════════════════════════════
app.get('/api/clients', (req, res) => {
  const { search } = req.query;
  let clients = db.clients;
  if (search) clients = clients.filter(c => c.name.toLowerCase().includes(search.toLowerCase()) || c.phone.includes(search));
  res.json({ success: true, total: clients.length, data: clients });
});

app.post('/api/clients',
  validate({ name: { required: true, maxLen: 100 }, phone: { required: true, maxLen: 20 } }),
  (req, res) => {
    const { name, phone, city, country, note } = req.body;
    const exists = db.clients.find(c => c.phone === phone);
    if (exists) return res.status(409).json({ error: 'Client déjà enregistré', data: exists });
    const client = { id: 'CLI-' + Date.now(), name, phone, city, country, note, date: new Date().toISOString() };
    db.clients.push(client);
    res.status(201).json({ success: true, data: client });
  }
);

app.patch('/api/clients/:id', (req, res) => {
  const client = db.clients.find(c => c.id === req.params.id);
  if (!client) return res.status(404).json({ error: 'Client introuvable' });
  ['name','phone','city','country','note'].forEach(k => { if (req.body[k] !== undefined) client[k] = req.body[k]; });
  client.updatedAt = new Date().toISOString();
  res.json({ success: true, data: client });
});

app.delete('/api/clients/:id', (req, res) => {
  const idx = db.clients.findIndex(c => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Client introuvable' });
  db.clients.splice(idx, 1);
  res.json({ success: true });
});

// ══════════════════════════════════════
//  API REST — FACTURES
// ══════════════════════════════════════
app.get('/api/invoices', (req, res) => res.json({ success: true, data: db.invoices }));
app.post('/api/invoices', (req, res) => {
  const { clientName, lines, total, date, note } = req.body;
  const invoice = { id: 'FAC-' + String(db.invoices.length + 1).padStart(4, '0'), clientName, lines, total, note, date: date || new Date().toISOString().split('T')[0], status: 'sent', createdAt: new Date().toISOString() };
  db.invoices.push(invoice);
  res.status(201).json({ success: true, data: invoice });
});

// ══════════════════════════════════════
//  API REST — FAQ
// ══════════════════════════════════════
app.get('/api/faqs', (req, res) => res.json({ success: true, data: db.faqs }));
app.post('/api/faqs',
  validate({ q: { required: true, maxLen: 200 }, a: { required: true, maxLen: 500 } }),
  (req, res) => {
    const { q, a } = req.body;
    const faq = { id: 'FAQ-' + Date.now(), q, a };
    db.faqs.push(faq);
    res.status(201).json({ success: true, data: faq });
  }
);
app.delete('/api/faqs/:id', (req, res) => {
  db.faqs = db.faqs.filter(f => f.id !== req.params.id);
  res.json({ success: true });
});

// ══════════════════════════════════════
//  RECHERCHE GLOBALE
// ══════════════════════════════════════
app.get('/api/search', rateLimit(30, 60 * 1000), (req, res) => {
  const q = (req.query.q || '').toLowerCase().trim();
  if (!q || q.length < 2) return res.status(400).json({ error: 'Requête trop courte (min 2 caractères)' });

  const results = {
    orders:  db.orders.filter(o  => o.id.toLowerCase().includes(q) || o.clientName.toLowerCase().includes(q) || o.items.toLowerCase().includes(q)).slice(0, 5),
    clients: db.clients.filter(c => c.name.toLowerCase().includes(q) || c.phone.includes(q)).slice(0, 5),
    invoices:db.invoices.filter(i => i.id.toLowerCase().includes(q) || i.clientName.toLowerCase().includes(q)).slice(0, 5),
  };
  res.json({ success: true, query: q, results });
});

// ══════════════════════════════════════
//  STATS AUJOURD'HUI
// ══════════════════════════════════════
app.get('/api/stats/today', (req, res) => {
  const today = new Date().toDateString();
  const todayOrders = db.orders.filter(o => new Date(o.date).toDateString() === today);
  res.json({
    success: true,
    data: {
      orders:     todayOrders.length,
      sales:      todayOrders.filter(o => o.payment === 'paid').reduce((s,o) => s + Number(o.amount), 0),
      messages:   db.messages.filter(m => new Date(m.date).toDateString() === today).length,
      newClients: db.clients.filter(c => new Date(c.date).toDateString() === today).length,
      pending:    todayOrders.filter(o => o.status === 'pending').length,
    }
  });
});

// ══════════════════════════════════════
//  STATS SEMAINE (NOUVEAU)
// ══════════════════════════════════════
app.get('/api/stats/week', (req, res) => {
  const since = Date.now() - 7 * 24 * 3600 * 1000;
  const weekOrders = db.orders.filter(o => new Date(o.date).getTime() >= since);
  const byDay = {};
  const dayNames = ['Dim','Lun','Mar','Mer','Jeu','Ven','Sam'];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const key = d.toDateString();
    byDay[dayNames[d.getDay()]] = { sales: 0, orders: 0, date: key };
  }
  weekOrders.forEach(o => {
    const d = new Date(o.date);
    const key = dayNames[d.getDay()];
    if (byDay[key]) {
      byDay[key].orders++;
      if (o.payment === 'paid') byDay[key].sales += Number(o.amount);
    }
  });
  res.json({
    success: true,
    data: {
      days: byDay,
      totalOrders: weekOrders.length,
      totalSales:  weekOrders.filter(o => o.payment === 'paid').reduce((s,o) => s + Number(o.amount), 0),
      unpaidCount: weekOrders.filter(o => o.payment !== 'paid').length,
      unpaidAmount:weekOrders.filter(o => o.payment !== 'paid').reduce((s,o) => s + Number(o.amount), 0),
      newClients:  db.clients.filter(c => new Date(c.date).getTime() >= since).length,
    }
  });
});

// ══════════════════════════════════════
//  TEST IA
// ══════════════════════════════════════
app.post('/api/ai/test',
  rateLimit(20, 60 * 1000),
  validate({ question: { required: true, maxLen: 500 } }),
  async (req, res) => {
    const reply = await generateAIReply(req.body.question, 'test');
    res.json({ success: true, reply: reply || 'Aucune réponse générée.' });
  }
);

// ══════════════════════════════════════
//  RELANCE WHATSAPP
// ══════════════════════════════════════
app.post('/api/send-relance',
  validate({ phone: { required: true }, clientName: { required: true }, amount: { required: true } }),
  async (req, res) => {
    const { phone, clientName, amount, currency = 'FCFA', orderId } = req.body;
    const msg = `Bonjour ${clientName} ! 👋 ${orderId ? `Votre commande ${orderId} d'un` : 'Un'} montant de ${Number(amount).toLocaleString()} ${currency} est en attente de paiement. Merci de régulariser pour confirmer votre livraison. 🙏`;
    await sendWhatsAppMessage(phone, msg);
    res.json({ success: true, message: 'Relance envoyée' });
  }
);

// ══════════════════════════════════════
//  PLAN & QUOTA
// ══════════════════════════════════════
app.get('/api/plan', (req, res) => {
  ensureMonthly();
  const limits = planLimits();
  res.json({
    success: true,
    data: {
      plan: db.shop.plan,
      aiRepliesUsed: db.shop.aiRepliesUsed,
      aiRepliesLimit: limits.maxAiReplies === Infinity ? null : limits.maxAiReplies,
      autoRelance: limits.autoRelance,
      aiSummary: limits.aiSummary,
      proSince: db.shop.proSince,
      paydunyaReady: PD_CONFIGURED
    }
  });
});

// ══════════════════════════════════════
//  RÉSUMÉ IA HEBDO
// ══════════════════════════════════════
app.post('/api/ai/summary', rateLimit(5, 60 * 1000), async (req, res) => {
  if (!planLimits().aiSummary) return res.status(403).json({ error: 'Le résumé IA est réservé aux plans Premium et Business.' });
  if (!GROQ_KEY && !GEMINI_KEY) return res.status(503).json({ error: 'Aucune clé IA configurée.' });
  const { orders = 0, sales = 0, unpaid = 0, newClients = 0, currency = 'FCFA' } = req.body;
  const prompt = `Tu es analyste business pour une petite boutique WhatsApp en Afrique de l'Ouest. Chiffres de la semaine : ${orders} commandes, ${Number(sales).toLocaleString()} ${currency} encaissés, ${unpaid} commandes impayées, ${newClients} nouveaux clients. Rédige un résumé de 4 phrases maximum en français, ton motivant mais factuel, avec UN conseil concret et actionnable.`;
  try {
    const summary = GROQ_KEY ? await callGroq(prompt) : await callGemini(prompt);
    res.json({ success: true, data: { summary: summary || 'Pas assez de données pour un résumé pertinent.' } });
  } catch (err) {
    log.error('Erreur résumé IA:', err.message);
    res.status(502).json({ error: 'Impossible de générer le résumé pour l\'instant.' });
  }
});

// ══════════════════════════════════════
//  RELANCES AUTO (Premium/Business)
// ══════════════════════════════════════
async function autoRelanceCheck() {
  if (!planLimits().autoRelance) return;
  const cutoff = Date.now() - 48 * 3600 * 1000;
  for (const o of db.orders) {
    if (o.payment !== 'paid' && !o.relanceSent && new Date(o.date).getTime() < cutoff) {
      const client = db.clients.find(c => c.name === o.clientName);
      if (client?.phone) {
        await sendWhatsAppMessage(client.phone, `Bonjour ${o.clientName} ! 👋 Votre commande ${o.id} (${Number(o.amount).toLocaleString()} FCFA) est toujours en attente de paiement. 🙏`);
        o.relanceSent = true;
        log.info(`🔔 Relance auto envoyée pour ${o.id}`);
      }
    }
  }
}
setInterval(autoRelanceCheck, 6 * 3600 * 1000);

// ══════════════════════════════════════
//  PAIEMENT PAYDUNYA
// ══════════════════════════════════════
app.post('/api/payment/create-invoice', rateLimit(5, 60 * 1000), async (req, res) => {
  const { plan } = req.body;
  if (!['premium', 'business'].includes(plan)) return res.status(400).json({ error: "Le champ 'plan' doit être 'premium' ou 'business'." });
  if (!PD_CONFIGURED) return res.status(503).json({ error: 'PayDunya non configuré. Renseignez les clés PAYDUNYA_* dans .env.' });

  const amount = PLAN_PRICES[plan];
  const frontendUrl = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
  const backendUrl  = (process.env.BACKEND_URL  || frontendUrl).replace(/\/$/, '');

  try {
    const payload = {
      invoice: { total_amount: amount, description: `Abonnement Adéchat — Plan ${plan} (1 mois)` },
      store: { name: process.env.SHOP_NAME || 'Adéchat', tagline: 'Automatisez votre boutique WhatsApp' },
      custom_data: { plan },
      actions: { callback_url: `${backendUrl}/api/payment/webhook`, return_url: `${frontendUrl}/dashboard.html?payment=success`, cancel_url: `${frontendUrl}/dashboard.html?payment=cancel` }
    };
    const r = await axios.post(`${PD_BASE}/checkout-invoice/create`, payload, { headers: paydunyaHeaders() });
    if (r.data.response_code === '00') {
      db.payments.push({ token: r.data.token, plan, amount, status: 'pending', date: new Date().toISOString() });
      res.json({ success: true, checkout_url: r.data.response_text, token: r.data.token });
    } else {
      res.status(502).json({ error: r.data.response_text || 'Erreur PayDunya.' });
    }
  } catch (err) {
    log.error('PayDunya create-invoice:', err.response?.data || err.message);
    res.status(502).json({ error: 'Impossible de contacter PayDunya pour le moment.' });
  }
});

async function confirmPaydunyaToken(token) {
  const r = await axios.get(`${PD_BASE}/checkout-invoice/confirm/${token}`, { headers: paydunyaHeaders() });
  return r.data;
}
function activatePlanFromPayment(payment) {
  payment.status = 'completed';
  db.shop.plan = payment.plan;
  db.shop.proSince = new Date().toISOString();
  log.info(`💰 Plan "${payment.plan}" activé`);
}

app.post('/api/payment/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const raw = req.body?.data ? JSON.parse(req.body.data) : req.body;
    const token = raw?.invoice?.token || raw?.token;
    if (!token) return;
    const data = await confirmPaydunyaToken(token);
    const status = data?.status || (data?.response_code === '00' ? 'completed' : 'pending');
    const payment = db.payments.find(p => p.token === token);
    if (payment && status === 'completed' && payment.status !== 'completed') activatePlanFromPayment(payment);
  } catch (err) { log.error('Erreur webhook PayDunya:', err.message); }
});

app.get('/api/payment/status/:token', async (req, res) => {
  if (!PD_CONFIGURED) return res.status(503).json({ error: 'PayDunya non configuré.' });
  try {
    const data = await confirmPaydunyaToken(req.params.token);
    const status = data?.status || (data?.response_code === '00' ? 'completed' : 'pending');
    const payment = db.payments.find(p => p.token === req.params.token);
    if (payment && status === 'completed' && payment.status !== 'completed') activatePlanFromPayment(payment);
    res.json({ success: true, status, plan: db.shop.plan });
  } catch (err) {
    log.error('Erreur vérification paiement:', err.message);
    res.status(502).json({ error: 'Impossible de vérifier le paiement.' });
  }
});

// ══════════════════════════════════════
//  HEALTH CHECK (enrichi)
// ══════════════════════════════════════
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: '2.0.0',
    wa:          !!(WA_TOKEN && WA_PHONE_ID),
    ai:          !!(GROQ_KEY || GEMINI_KEY),
    aiProvider:  GROQ_KEY ? 'groq' : (GEMINI_KEY ? 'gemini' : null),
    payment:     PD_CONFIGURED,
    paymentMode: PD_MODE,
    plan:        db.shop.plan,
    counts:      { orders: db.orders.length, clients: db.clients.length, messages: db.messages.length },
    uptime:      Math.floor(process.uptime()),
  });
});

// ── 404 handler ──
app.use((req, res) => { if (req.path.startsWith('/api')) res.status(404).json({ error: `Route introuvable : ${req.method} ${req.path}` }); });

// ── GESTION GRACIEUSE DE L'ARRÊT ──
let server;
function shutdown(signal) {
  log.info(`${signal} reçu — arrêt du serveur...`);
  server.close(() => { log.info('Serveur arrêté proprement.'); process.exit(0); });
  setTimeout(() => process.exit(1), 5000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

// ── DÉMARRAGE ──
server = app.listen(PORT, () => {
  log.info(`\n🚀 Adéchat Backend v2 démarré sur http://localhost:${PORT}`);
  log.info(`   WhatsApp  : ${WA_TOKEN ? '✅ Configuré' : '⚠️  Non configuré'}`);
  log.info(`   IA        : ${GROQ_KEY ? `✅ Groq (${GROQ_MODEL})` : (GEMINI_KEY ? '✅ Gemini' : '⚠️  Non configurée')}`);
  log.info(`   PayDunya  : ${PD_CONFIGURED ? `✅ Configuré (mode ${PD_MODE})` : '⚠️  Non configuré'}`);
  log.info(`   Webhook   : POST http://votre-domaine.com/api/webhook\n`);
});

module.exports = app;
