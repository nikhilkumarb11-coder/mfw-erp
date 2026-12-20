/**
 * Madeena Grand Fireworks ERP — Google Apps Script API
 *
 * This file is a copy kept in GitHub for version history. The live code runs
 * inside the Google Sheet: Extensions → Apps Script. See README.md for setup.
 *
 * All requests are POST with Content-Type text/plain and a JSON body:
 *   { action: "login" | "sync" | "batch" | "getPrivate", token, ... }
 * Responses are JSON: { ok: true, ... } or { ok: false, code, message }.
 *
 * Every round trip to Apps Script costs 1–3 s, so "login" can carry the first
 * full download (withData) and "batch" can carry the next pull (since).
 */

const API_VERSION = '0.5.8';
const TOKEN_DAYS = 30;
const SYNC_OVERLAP_MS = 15000;
const MAX_LOGIN_FAILS = 8;

const COMMON_FIELDS = ['id', 'created_at', 'created_by', 'updated_at', 'updated_by', 'is_deleted'];

const SCHEMA = {
  Customers:      ['name', 'contact_no', 'location', 'aadhar_no', 'aadhar_last4', 'company_name'],
  Orders:         ['order_no', 'kind', 'customer_id', 'order_date', 'delivery_date', 'total', 'status', 'source_quotation_id', 'notes', 'include_notes_on_invoice'],
  OrderItems:     ['order_id', 'item_name', 'qty', 'rate', 'amount', 'sort'],
  Payments:       ['receipt_no', 'order_id', 'date', 'amount', 'note', 'status'],
  Invoices:       ['invoice_no', 'type', 'order_id', 'buyer_name', 'buyer_contact', 'buyer_address', 'date', 'total', 'status', 'void_reason', 'refund_amount', 'cancel_reason', 'paid_amount'],
  InvoiceItems:   ['invoice_id', 'item_name', 'qty', 'rate', 'amount', 'sort'],
  Quotations:     ['quote_no', 'kind', 'customer_id', 'prospect_name', 'prospect_contact', 'date', 'total', 'status', 'converted_order_id', 'notes', 'terms_text'],
  QuotationItems: ['quotation_id', 'item_name', 'qty', 'rate', 'amount', 'sort'],
  Agreements:     ['agreement_no', 'order_id', 'date', 'terms_text', 'total', 'party_name', 'party_contact', 'party_address', 'venue', 'event_date', 'remarks'],
  Terms:          ['title', 'term_text', 'sort', 'default_checked', 'active'],
  Expenses:       ['date', 'category', 'vendor_name', 'amount', 'description'],
  Settings:       ['key', 'value']
};

const NUMERIC_FIELDS = { qty: 1, rate: 1, amount: 1, total: 1, sort: 1, refund_amount: 1, paid_amount: 1 };
const BOOLEAN_FIELDS = { is_deleted: 1, default_checked: 1, active: 1, include_notes_on_invoice: 1 };

/** Fields the server assigns on create; clients can never set or change them. */
const AUTO_NUMBERS = {
  Orders:     { field: 'order_no',     prefix: 'O-',  counter: 'ORD' },
  Payments:   { field: 'receipt_no',   prefix: 'R-',  counter: 'RCPT' },
  Quotations: { field: 'quote_no',     prefix: 'Q-',  counter: 'QUO' },
  Agreements: { field: 'agreement_no', prefix: 'AG-', counter: 'AG' },
  Invoices:   { field: 'invoice_no',   monthly: true }
};

/** Never sent in bulk sync; fetched one record at a time via getPrivate. */
const PRIVATE_FIELDS = { Customers: ['aadhar_no'] };

const ORDER_STATUSES = ['Pending', 'In Production', 'Ready', 'Delivered', 'Cancelled'];
const ORDER_KINDS = ['Order', 'Event'];
const EXPENSE_CATEGORIES = ['Purchase', 'Rent', 'Travel', 'Salaries', 'Maintenance', 'Miscellaneous'];

function isEventKind_(kind) {
  return String(kind || 'Order') === 'Event';
}

/**
 * Per-table server-side rules, run under the write lock with the merged row.
 * prev is null on create. ctx gives access to other tables (including rows
 * written earlier in the same batch). Throw invalid_() to reject an op.
 */
const VALIDATORS = {
  Customers: function (row) {
    if (row.is_deleted) return;
    if (!row.name) throw invalid_('Customer name is required');
    if (!/^\d{10}$/.test(String(row.contact_no))) throw invalid_('Contact number must be 10 digits');
    if (!row.location) throw invalid_('Location is required');
    // Public last-4 for invoices; full number stays in private aadhar_no.
    if (row.aadhar_no && !/x/i.test(String(row.aadhar_no))) {
      const digits = String(row.aadhar_no).replace(/\D/g, '');
      if (digits.length >= 4) row.aadhar_last4 = digits.slice(-4);
    }
    if (row.aadhar_last4) {
      const last4 = String(row.aadhar_last4).replace(/\D/g, '');
      row.aadhar_last4 = last4.length >= 4 ? last4.slice(-4) : '';
    }
  },
  Settings: function (row) {
    if (!row.key) throw invalid_('Setting key is required');
  },
  Orders: function (row, prev, ctx) {
    if (row.is_deleted) {
      if (prev && !prev.is_deleted && paidForOrder_(ctx, row.id) > 0) throw invalid_("An order with payments can't be deleted. Cancel it instead.");
      return;
    }
    if (!row.kind) row.kind = 'Order';
    if (ORDER_KINDS.indexOf(row.kind) === -1) throw invalid_('Type must be Order or Event');
    if (prev && String(prev.kind || 'Order') !== String(row.kind || 'Order')) {
      throw invalid_("An order's type can't be changed after it is saved");
    }
    if (!row.customer_id) throw invalid_('Customer is required');
    if (!row.delivery_date) throw invalid_(isEventKind_(row.kind) ? 'Event date is required' : 'Delivery date is required');
    if (!row.status) row.status = 'Pending';
    if (ORDER_STATUSES.indexOf(row.status) === -1) throw invalid_('Unknown status: ' + row.status);
    if (row.total < 0) throw invalid_("Total can't be negative");
    if (prev) {
      const paid = paidForOrder_(ctx, row.id);
      if (row.total + 0.001 < paid) throw invalid_('Total ₹' + row.total + ' is less than ₹' + paid + ' already paid');
    }
  },
  OrderItems: function (row, prev, ctx) {
    if (row.is_deleted) return;
    if (!row.order_id) throw invalid_('Item is missing its order');
    if (!row.item_name) throw invalid_(isEventKind_((findRow_(ctx, 'Orders', row.order_id) || {}).kind) ? 'Description is required' : 'Item name is required');
    const order = findRow_(ctx, 'Orders', row.order_id);
    if (order && isEventKind_(order.kind)) {
      row.qty = 1;
      row.amount = round2_(Number(row.rate) || 0);
    } else if (!(row.qty > 0)) {
      throw invalid_('Quantity must be more than 0');
    }
  },
  Payments: function (row, prev, ctx) {
    if (prev) {
      if (Number(row.amount) !== Number(prev.amount) || row.order_id !== prev.order_id || row.is_deleted) {
        throw invalid_("A payment can't be changed or deleted. Void it and record a new one.");
      }
      if (prev.status === 'Void' && row.status !== 'Void') throw invalid_('A voided payment stays void');
      if (prev.status === 'Refund' && row.status !== 'Refund' && row.status !== 'Void') {
        throw invalid_('A refund can only be voided');
      }
      if (row.status === 'Void' && prev.status !== 'Void' && prev.status !== 'Refund' && activeInvoiceFor_(ctx, row.order_id)) {
        throw invalid_('This order has a final invoice. Void the invoice first.');
      }
      return;
    }
    if (!row.order_id) throw invalid_('Payment is missing its order');
    if (!(row.amount > 0)) throw invalid_('Payment amount must be more than 0');
    const order = findRow_(ctx, 'Orders', row.order_id);
    if (!order || order.is_deleted) throw invalid_('Order not found');
    if (row.status === 'Refund') {
      if (order.status !== 'Cancelled') throw invalid_('A refund can only be recorded on a cancelled order');
      if (activeRefundFor_(ctx, row.order_id)) throw invalid_('This order already has a refund');
      const held = paidForOrder_(ctx, row.order_id);
      if (row.amount > held + 0.001) throw invalid_('Refund ₹' + row.amount + ' is more than the ₹' + held + ' still held');
      row.status = 'Refund';
      return;
    }
    if (order.status === 'Cancelled') throw invalid_('This order is cancelled');
    const balance = round2_(Number(order.total) - paidForOrder_(ctx, row.order_id));
    if (row.amount > balance + 0.001) throw invalid_('Payment ₹' + row.amount + ' is more than the balance of ₹' + balance);
    row.status = '';
  },
  Invoices: function (row, prev, ctx) {
    if (prev) {
      if (prev.status === 'Void') throw invalid_('This invoice is already void');
      Object.keys(row).forEach(function (k) {
        if (['status', 'void_reason', 'updated_at', 'updated_by'].indexOf(k) === -1 && String(row[k]) !== String(prev[k])) {
          throw invalid_("Invoices can't be edited. Void it and issue a new one.");
        }
      });
      if (row.status !== 'Void') throw invalid_('An invoice can only be voided');
      if (!row.void_reason) throw invalid_('Give a reason for voiding');
      return;
    }
    row.status = 'Issued';
    row.void_reason = '';
    if (row.type !== 'Cancel') {
      row.refund_amount = 0;
      row.cancel_reason = '';
    }
    if (row.type === 'Order') {
      const order = findRow_(ctx, 'Orders', row.order_id);
      if (!order || order.is_deleted) throw invalid_('Order not found');
      if (order.status === 'Cancelled') throw invalid_('This order is cancelled');
      const total = round2_(order.total);
      if (!(total > 0)) throw invalid_('The order total is ₹0');
      const pending = round2_(total - paidForOrder_(ctx, row.order_id));
      if (pending > 0.001) throw invalid_('₹' + pending + ' is still pending on this order');
      if (activeInvoiceFor_(ctx, row.order_id)) throw invalid_('This order already has a final invoice');
      row.total = total;
      row.paid_amount = total;
    } else if (row.type === 'Custom') {
      row.order_id = '';
      if (!row.buyer_name) throw invalid_('Buyer name is required');
      if (!(row.total > 0)) throw invalid_('Invoice total must be more than 0');
      row.refund_amount = 0;
      row.cancel_reason = '';
      row.paid_amount = round2_(row.total);
    } else if (row.type === 'Cancel') {
      const order = findRow_(ctx, 'Orders', row.order_id);
      if (!order || order.is_deleted) throw invalid_('Order not found');
      if (order.status !== 'Cancelled') throw invalid_('A cancel invoice needs a cancelled order');
      if (activeCancelInvoiceFor_(ctx, row.order_id)) throw invalid_('This order already has a cancel invoice');
      if (!row.cancel_reason) throw invalid_('Give a reason for the cancellation');
      const refund = round2_(row.refund_amount);
      if (refund < 0) throw invalid_("Refund can't be negative");
      const collected = collectedGross_(ctx, row.order_id);
      const voided = voidedPaid_(ctx, row.order_id);
      const refunded = refundedFor_(ctx, row.order_id);
      const received = round2_(collected + refunded);
      // Voided receipts are not refunds. A mistaken ₹1,00,000 void must not become the cancel refund.
      const maxRefund = received > 0 ? received : voided;
      if (refund > maxRefund + 0.001) {
        throw invalid_('Refund ₹' + refund + ' is more than the ₹' + maxRefund + ' received');
      }
      if (refunded > 0 && Math.abs(refund - refunded) > 0.001) {
        throw invalid_('Refund on the cancel invoice must match the refund recorded');
      }
      if (refunded <= 0 && refund > 0 && collected > 0.001) {
        throw invalid_('Record the refund before issuing the cancel invoice');
      }
      row.total = round2_(order.total);
      row.refund_amount = refund;
      row.paid_amount = received > 0 ? received : voided;
      row.cancel_reason = String(row.cancel_reason).trim();
    } else {
      throw invalid_('Unknown invoice type');
    }
  },
  Quotations: function (row, prev) {
    if (prev && prev.status === 'Converted' && (row.is_deleted || row.status !== 'Converted' || row.converted_order_id !== prev.converted_order_id)) {
      throw invalid_('This quotation was already converted to an order');
    }
    if (row.is_deleted) return;
    if (!row.kind) row.kind = 'Order';
    if (ORDER_KINDS.indexOf(row.kind) === -1) throw invalid_('Type must be Order or Event');
    if (!row.status) row.status = 'Open';
    if (['Open', 'Converted'].indexOf(row.status) === -1) throw invalid_('Unknown status: ' + row.status);
    if (row.status === 'Converted' && !row.converted_order_id) throw invalid_('Converted quotation needs its order');
    if (!row.customer_id && !row.prospect_name) throw invalid_('Choose a customer or enter the prospect name');
    if (row.prospect_contact && !/^\d{10}$/.test(String(row.prospect_contact))) throw invalid_('Contact number must be 10 digits');
    if (row.total < 0) throw invalid_("Total can't be negative");
  },
  QuotationItems: function (row, prev, ctx) {
    if (row.is_deleted) return;
    const q = findRow_(ctx, 'Quotations', row.quotation_id);
    if (!prev) {
      if (!q || q.is_deleted) throw invalid_('Quotation not found');
    }
    if (!row.item_name) throw invalid_(isEventKind_((q || {}).kind) ? 'Description is required' : 'Item name is required');
    if (q && isEventKind_(q.kind)) {
      row.qty = 1;
      row.amount = round2_(Number(row.rate) || 0);
    } else if (!(row.qty > 0)) {
      throw invalid_('Quantity must be more than 0');
    }
  },
  Agreements: function (row, prev, ctx) {
    if (row.is_deleted) return;
    const order = findRow_(ctx, 'Orders', row.order_id);
    if (!order || order.is_deleted) throw invalid_('Order not found');
    if (!prev && order.status === 'Cancelled') throw invalid_('This order is cancelled');
    if (!row.party_name) throw invalid_('Customer name is required');
    row.total = round2_(order.total);
  },
  Terms: function (row) {
    if (row.is_deleted) return;
    if (!row.title && !row.term_text) throw invalid_('A term needs a title or text');
  },
  Expenses: function (row) {
    if (row.is_deleted) return;
    if (!row.date) throw invalid_('Date is required');
    if (EXPENSE_CATEGORIES.indexOf(row.category) === -1) throw invalid_('Choose a category');
    if (!(row.amount > 0)) throw invalid_('Amount must be more than 0');
    if (row.category === 'Purchase') {
      if (!row.vendor_name) throw invalid_('Vendor name is required for purchases');
    } else {
      row.vendor_name = '';
    }
  },
  InvoiceItems: function (row, prev, ctx) {
    if (prev) throw invalid_("Invoice items can't be changed");
    const inv = findRow_(ctx, 'Invoices', row.invoice_id);
    if (!inv || inv.is_deleted) throw invalid_('Invoice not found');
    if (!row.item_name) throw invalid_('Item name is required');
    if (!(row.qty > 0)) throw invalid_('Quantity must be more than 0');
  }
};

function activeInvoiceFor_(ctx, orderId) {
  return tableCtx_(ctx, 'Invoices').rows.some(function (i) {
    return i.type === 'Order' && i.order_id === orderId && !i.is_deleted && i.status !== 'Void';
  });
}

function activeCancelInvoiceFor_(ctx, orderId) {
  return tableCtx_(ctx, 'Invoices').rows.some(function (i) {
    return i.type === 'Cancel' && i.order_id === orderId && !i.is_deleted && i.status !== 'Void';
  });
}

function activeRefundFor_(ctx, orderId) {
  return tableCtx_(ctx, 'Payments').rows.some(function (p) {
    return p.order_id === orderId && !p.is_deleted && p.status === 'Refund';
  });
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** Tables read inside a batch (under the lock), so missing columns can be added. */
function tableCtx_(ctx, table) {
  return ctx[table] || (ctx[table] = readTable_(table, true));
}

function findRow_(ctx, table, id) {
  const t = tableCtx_(ctx, table);
  const idx = t.index[id];
  return idx == null ? null : t.rows[idx];
}

function paidForOrder_(ctx, orderId) {
  const sum = tableCtx_(ctx, 'Payments').rows.reduce(function (s, p) {
    if (p.order_id !== orderId || p.is_deleted || p.status === 'Void') return s;
    const amt = Number(p.amount) || 0;
    return s + (p.status === 'Refund' ? -amt : amt);
  }, 0);
  return Math.round(sum * 100) / 100;
}

/** Payments still counting as received (excludes voids and refunds). */
function collectedGross_(ctx, orderId) {
  const sum = tableCtx_(ctx, 'Payments').rows.reduce(function (s, p) {
    if (p.order_id !== orderId || p.is_deleted || p.status === 'Void' || p.status === 'Refund') return s;
    return s + (Number(p.amount) || 0);
  }, 0);
  return Math.round(sum * 100) / 100;
}

/** Old cancel path voided receipts to remove income; those amounts count as already refunded. */
function voidedPaid_(ctx, orderId) {
  const sum = tableCtx_(ctx, 'Payments').rows.reduce(function (s, p) {
    if (p.order_id !== orderId || p.is_deleted || p.status !== 'Void') return s;
    if (String(p.note || '').indexOf('Refund') === 0) return s;
    return s + (Number(p.amount) || 0);
  }, 0);
  return Math.round(sum * 100) / 100;
}

function refundedFor_(ctx, orderId) {
  const sum = tableCtx_(ctx, 'Payments').rows.reduce(function (s, p) {
    if (p.order_id !== orderId || p.is_deleted || p.status !== 'Refund') return s;
    return s + (Number(p.amount) || 0);
  }, 0);
  return Math.round(sum * 100) / 100;
}

// ───────────────────────────── HTTP entry points ─────────────────────────────

function doGet() {
  return json_({
    ok: true,
    app: 'MFW ERP API',
    version: API_VERSION,
    // Lets you confirm the live deploy actually includes Order/Event fields.
    features: {
      orderKind: SCHEMA.Orders.indexOf('kind') !== -1,
      quotationTerms: SCHEMA.Quotations.indexOf('terms_text') !== -1,
      cancelInvoice: SCHEMA.Invoices.indexOf('refund_amount') !== -1
    }
  });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, code: 'BAD_REQUEST', message: 'Request body is not valid JSON' });
  }
  try {
    if (req.action === 'login') {
      const res = login_(req.password);
      if (res.ok && req.withData) res.sync = sync_('');
      return json_(res);
    }
    verifyToken_(req.token);
    const user = String(req.device || 'app').slice(0, 40);
    switch (req.action) {
      case 'ping':       return json_({ ok: true, serverTime: nowIso_() });
      case 'sync':       return json_(sync_(req.since));
      case 'batch': {
        const ctx = {};
        const res = batch_(req.ops || [], user, ctx);
        if (req.since) res.sync = sync_(req.since, ctx);
        return json_(res);
      }
      case 'getPrivate': return json_(getPrivate_(req.table, req.id));
      default:           return json_({ ok: false, code: 'BAD_REQUEST', message: 'Unknown action: ' + req.action });
    }
  } catch (err) {
    return json_({ ok: false, code: err.code || 'ERROR', message: String(err && err.message ? err.message : err) });
  }
}

// ───────────────────────────── Auth ─────────────────────────────

let PROPS_ = null;

/** Script properties, read once per request (each read is a slow service call). */
function props_() {
  return PROPS_ || (PROPS_ = PropertiesService.getScriptProperties().getProperties());
}

function login_(password) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('login_fails') || 0);
  if (fails >= MAX_LOGIN_FAILS) {
    return { ok: false, code: 'LOCKED', message: 'Too many wrong attempts. Try again in 15 minutes.' };
  }
  const salt = props_().PASSWORD_SALT;
  const hash = props_().PASSWORD_HASH;
  if (!salt || !hash) {
    return { ok: false, code: 'NOT_SET_UP', message: 'App password not set. Open the Sheet → MFW ERP menu → Set app password.' };
  }
  if (sha256Hex_(salt + String(password || '')) !== hash) {
    cache.put('login_fails', String(fails + 1), 15 * 60);
    return { ok: false, code: 'WRONG_PASSWORD', message: 'Wrong password' };
  }
  cache.remove('login_fails');
  const exp = Date.now() + TOKEN_DAYS * 24 * 3600 * 1000;
  const payload = Utilities.base64EncodeWebSafe(JSON.stringify({ exp: exp }));
  return { ok: true, token: payload + '.' + sign_(payload), expiresAt: exp, serverTime: nowIso_() };
}

function verifyToken_(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || sign_(parts[0]) !== parts[1]) throw error_('AUTH', 'Please log in again');
  let payload;
  try {
    payload = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString());
  } catch (err) {
    throw error_('AUTH', 'Please log in again');
  }
  if (!payload.exp || payload.exp < Date.now()) throw error_('AUTH', 'Session expired, please log in again');
}

function sign_(text) {
  const secret = getTokenSecret_();
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, secret));
}

function getTokenSecret_() {
  let secret = props_().TOKEN_SECRET;
  if (!secret) {
    secret = Utilities.getUuid() + Utilities.getUuid();
    PropertiesService.getScriptProperties().setProperty('TOKEN_SECRET', secret);
    props_().TOKEN_SECRET = secret;
  }
  return secret;
}

function sha256Hex_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); })
    .join('');
}

// ───────────────────────────── Sync (read) ─────────────────────────────

/**
 * Rows changed since `since` (everything when empty). Tables the API hasn't
 * written since the cutoff are skipped without opening the sheet. `ctx` reuses
 * tables a batch already has in memory.
 */
function sync_(since, ctx) {
  if (!since) {
    const cached = fullCacheGet_();
    if (cached) return cached;
  }
  const serverTime = nowIso_();
  const cutoff = since ? new Date(new Date(since).getTime() - SYNC_OVERLAP_MS).toISOString() : '';
  const props = props_();
  const tables = {};
  Object.keys(SCHEMA).forEach(function (table) {
    const lastWrite = props['mod_' + table];
    if (cutoff && (!lastWrite || lastWrite < cutoff)) return;
    const t = (ctx && ctx[table]) || readTable_(table);
    const rows = t.rows
      .filter(function (r) { return !cutoff || String(r.updated_at) > cutoff; })
      .map(function (r) { return publicRow_(table, r); });
    if (rows.length) tables[table] = rows;
  });
  const res = { ok: true, serverTime: serverTime, full: !since, tables: tables };
  if (!since) fullCachePut_(res);
  return res;
}

// The full download (login, "Reload all data") is cached until the next write
// changes a mod_ stamp. Cache values are capped at 100 KB, so it is stored in chunks.
const FULL_CACHE_CHUNK = 90000;
const FULL_CACHE_MAX_CHUNKS = 60;

function fullCacheKey_() {
  const props = props_();
  const sig = Object.keys(SCHEMA).map(function (t) { return props['mod_' + t] || ''; }).join('|');
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, sig);
  return 'full_' + Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '');
}

function fullCacheGet_() {
  try {
    const cache = CacheService.getScriptCache();
    const key = fullCacheKey_();
    const n = Number(cache.get(key) || 0);
    if (!n) return null;
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(key + '_' + i);
    const parts = cache.getAll(keys);
    let json = '';
    for (let i = 0; i < n; i++) {
      if (parts[keys[i]] == null) return null;
      json += parts[keys[i]];
    }
    return JSON.parse(json);
  } catch (e) {
    return null;
  }
}

function fullCachePut_(res) {
  try {
    const json = JSON.stringify(res);
    const n = Math.ceil(json.length / FULL_CACHE_CHUNK);
    if (n > FULL_CACHE_MAX_CHUNKS) return;
    const key = fullCacheKey_();
    const values = {};
    for (let i = 0; i < n; i++) values[key + '_' + i] = json.slice(i * FULL_CACHE_CHUNK, (i + 1) * FULL_CACHE_CHUNK);
    const cache = CacheService.getScriptCache();
    cache.putAll(values, 21600);
    cache.put(key, String(n), 21600);
  } catch (e) {
    // Too large or cache unavailable: logins just read the Sheet.
  }
}

function getPrivate_(table, id) {
  if (!PRIVATE_FIELDS[table]) throw error_('BAD_REQUEST', 'No private fields on ' + table);
  const t = readTable_(table);
  const row = t.rows.filter(function (r) { return r.id === id; })[0];
  if (!row) throw error_('NOT_FOUND', 'Record not found');
  const out = { id: id };
  PRIVATE_FIELDS[table].forEach(function (f) { out[f] = row[f]; });
  return { ok: true, row: out };
}

// ───────────────────────────── Batch (write) ─────────────────────────────

/**
 * ops: [{ opId, table, id, type: "create"|"update", data: {...}, base: updated_at|null }]
 * Each op succeeds or fails on its own; results come back in the same order.
 */
function batch_(ops, user, ctx) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw error_('BUSY', 'Server busy, will retry');
  try {
    const results = ops.map(function (op) {
      try {
        return applyOp_(op, ctx, user);
      } catch (err) {
        const res = { opId: op.opId, ok: false, code: err.code || 'INVALID', message: String(err.message || err) };
        const t = ctx[op.table];
        if (t && t.index[op.id] != null) res.row = publicRow_(op.table, t.rows[t.index[op.id]]);
        return res;
      }
    });
    const touched = Object.keys(ctx).filter(function (name) { return ctx[name].dirty; });
    touched.forEach(function (name) { writeTable_(ctx[name]); });
    if (touched.length) {
      SpreadsheetApp.flush();
      const now = nowIso_();
      const mods = {};
      touched.forEach(function (name) { mods['mod_' + name] = now; });
      PropertiesService.getScriptProperties().setProperties(mods);
      Object.assign(props_(), mods);
    }
    return { ok: true, serverTime: nowIso_(), results: results };
  } finally {
    lock.releaseLock();
  }
}

function applyOp_(op, ctx, user) {
  const table = op.table;
  if (!SCHEMA[table]) throw error_('BAD_REQUEST', 'Unknown table: ' + table);
  if (!op.id) throw error_('BAD_REQUEST', 'Missing id');
  const t = tableCtx_(ctx, table);
  const idx = t.index[op.id];
  const now = nowIso_();
  const data = sanitize_(table, op.data || {});

  if (op.type === 'create') {
    // A retried create (lost response) must not duplicate the row or burn a number.
    if (idx != null) return { opId: op.opId, ok: true, row: publicRow_(table, t.rows[idx]) };
    const row = blankRow_(table);
    Object.keys(data).forEach(function (k) { row[k] = data[k]; });
    row.id = String(op.id);
    row.created_at = now;
    row.created_by = user;
    row.updated_at = now;
    row.updated_by = user;
    row.is_deleted = data.is_deleted === true;
    if (VALIDATORS[table]) VALIDATORS[table](row, null, ctx);
    assignNumber_(table, row);
    t.index[row.id] = t.rows.length;
    t.rows.push(row);
    t.appended.push(row);
    t.dirty = true;
    return { opId: op.opId, ok: true, row: publicRow_(table, row) };
  }

  if (op.type === 'update') {
    if (idx == null) throw error_('NOT_FOUND', 'Record not found (it may have been removed)');
    const prev = t.rows[idx];
    if (op.base && String(prev.updated_at) !== String(op.base)) {
      return { opId: op.opId, ok: false, code: 'CONFLICT', message: 'Changed on another device', row: publicRow_(table, prev) };
    }
    const next = {};
    Object.keys(prev).forEach(function (k) { next[k] = prev[k]; });
    Object.keys(data).forEach(function (k) { next[k] = data[k]; });
    next.updated_at = now;
    next.updated_by = user;
    if (VALIDATORS[table]) VALIDATORS[table](next, prev, ctx);
    t.rows[idx] = next;
    if (prev.__row) {
      t.updatedIdx[idx] = true;
    } else {
      t.appended[t.appended.indexOf(prev)] = next;
    }
    t.dirty = true;
    return { opId: op.opId, ok: true, row: publicRow_(table, next) };
  }

  throw error_('BAD_REQUEST', 'Unknown op type: ' + op.type);
}

/** Keeps only known, client-writable fields and coerces their types. */
function sanitize_(table, data) {
  const out = {};
  const auto = AUTO_NUMBERS[table];
  SCHEMA[table].concat(['is_deleted']).forEach(function (f) {
    if (!(f in data)) return;
    if (auto && f === auto.field) return;
    let v = data[f];
    if (NUMERIC_FIELDS[f]) {
      v = Math.round((Number(v) || 0) * 100) / 100;
    } else if (BOOLEAN_FIELDS[f]) {
      v = v === true || v === 'TRUE' || v === 'true';
    } else {
      v = v == null ? '' : String(v).trim();
    }
    out[f] = v;
  });
  // Masked values come back from clients that only ever saw the mask; never store them.
  (PRIVATE_FIELDS[table] || []).forEach(function (f) {
    if (f in out && /x/i.test(out[f])) delete out[f];
  });
  return out;
}

function assignNumber_(table, row) {
  // Orders and Events share the Orders tab but use separate counters: O-0001 / E-0001.
  if (table === 'Orders') {
    const event = isEventKind_(row.kind);
    const seq = nextSeq_(event ? 'EVT' : 'ORD');
    row.order_no = (event ? 'E-' : 'O-') + ('000' + seq).slice(-4);
    return;
  }
  const auto = AUTO_NUMBERS[table];
  if (!auto) return;
  if (auto.monthly) {
    const tz = Session.getScriptTimeZone();
    const now = new Date();
    const mm = Utilities.formatDate(now, tz, 'MM');
    const yyyy = Utilities.formatDate(now, tz, 'yyyy');
    const seq = nextSeq_('INV-' + yyyy + '-' + mm);
    row[auto.field] = mm + '/' + yyyy + '/' + ('00' + seq).slice(-3);
  } else {
    const seq = nextSeq_(auto.counter);
    row[auto.field] = auto.prefix + ('000' + seq).slice(-4);
  }
}

/** Must be called while holding the script lock. */
function nextSeq_(key) {
  const sh = getSheet_('Counters');
  const last = sh.getLastRow();
  const values = last > 1 ? sh.getRange(2, 1, last - 1, 2).getValues() : [];
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0]) === key) {
      const seq = Number(values[i][1] || 0) + 1;
      sh.getRange(i + 2, 2).setValue(seq);
      return seq;
    }
  }
  sh.getRange(last + 1, 1, 1, 2).setNumberFormats([['@', '0']]).setValues([[key, 1]]);
  return 1;
}

// ───────────────────────────── Sheet I/O ─────────────────────────────

function headersFor_(table) {
  return COMMON_FIELDS.concat(SCHEMA[table]);
}

function getSheet_(name) {
  const sh = activeSpreadsheetOrThrow_().getSheetByName(name);
  if (!sh) throw error_('NOT_SET_UP', 'Sheet tab "' + name + '" missing. Run MFW ERP → Repair missing columns.');
  return sh;
}

/**
 * Appends any SCHEMA columns missing from row 1. Returns the names that were added.
 * Uses the last non-empty header so blank trailing columns don't push new fields out of view.
 */
function ensureColumns_(sh, needed) {
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const raw = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h == null ? '' : h).trim();
  });
  let n = raw.length;
  while (n > 0 && !raw[n - 1]) n--;
  const existing = raw.slice(0, n);
  const missing = needed.filter(function (h) { return existing.indexOf(h) === -1; });
  if (!missing.length) return { headers: existing.length ? existing : needed.slice(), added: [] };

  const startCol = existing.length + 1;
  const startA1 = columnLetter_(startCol) + '1';
  const endA1 = columnLetter_(startCol + missing.length - 1) + '1';
  sh.getRange(startA1 + ':' + endA1).setValues([missing]).setFontWeight('bold').setBackground('#fde8dc');
  missing.forEach(function (h, i) {
    const col = columnLetter_(startCol + i);
    sh.getRange(col + '2:' + col).setNumberFormat(formatFor_(h));
  });
  // Do not flush here — batch_ flushes once after all writes (flush mid-save is very slow).
  return { headers: existing.concat(missing), added: missing };
}

/** addMissing: append columns added to SCHEMA since setup ran (only while holding the lock). */
function readTable_(table, addMissing) {
  const sh = getSheet_(table);
  // One getDataRange in the common case. Re-read only if we just appended headers.
  let values = sh.getDataRange().getValues();
  let headers = (values[0] || []).map(function (h) { return String(h || '').trim(); });
  let headerCount = headers.length;
  while (headerCount > 0 && !headers[headerCount - 1]) headerCount--;
  if (addMissing) {
    const existing = headers.slice(0, headerCount);
    const missing = headersFor_(table).filter(function (h) { return existing.indexOf(h) === -1; });
    if (missing.length) {
      ensureColumns_(sh, headersFor_(table));
      values = sh.getDataRange().getValues();
      headers = (values[0] || []).map(function (h) { return String(h || '').trim(); });
      headerCount = headers.length;
      while (headerCount > 0 && !headers[headerCount - 1]) headerCount--;
    }
  }
  const useHeaders = headers.slice(0, headerCount);

  const tz = Session.getScriptTimeZone();
  const rows = [];
  const index = {};
  for (let r = 1; r < values.length; r++) {
    const obj = {};
    useHeaders.forEach(function (h, c) {
      if (!h) return;
      let v = values[r][c];
      if (Object.prototype.toString.call(v) === '[object Date]') {
        v = isNaN(v.getTime()) ? '' : Utilities.formatDate(v, tz, 'yyyy-MM-dd');
      }
      obj[h] = v;
    });
    if (!obj.id) continue;
    obj.id = String(obj.id);
    obj.is_deleted = obj.is_deleted === true || obj.is_deleted === 'TRUE';
    index[obj.id] = rows.length;
    rows.push(obj);
    obj.__row = r + 1;
  }
  return { name: table, sheet: sh, headers: useHeaders, rows: rows, index: index, appended: [], updatedIdx: {}, dirty: false };
}

function writeTable_(t) {
  const toArray = function (row) {
    return t.headers.map(function (h) { return h && row[h] != null ? row[h] : ''; });
  };
  Object.keys(t.updatedIdx).forEach(function (i) {
    const row = t.rows[i];
    t.sheet.getRange(row.__row, 1, 1, t.headers.length).setValues([toArray(row)]);
  });
  if (t.appended.length) {
    const start = t.sheet.getLastRow() + 1;
    const formats = t.appended.map(function () { return t.headers.map(formatFor_); });
    t.sheet.getRange(start, 1, t.appended.length, t.headers.length)
      .setNumberFormats(formats)
      .setValues(t.appended.map(toArray));
  }
}

/** Text columns stay text so Sheets never turns 12-digit Aadhar into 1.2E+11 or "10/2026/001" into a date. */
function formatFor_(header) {
  if (NUMERIC_FIELDS[header]) return '0.##';
  if (BOOLEAN_FIELDS[header]) return 'General';
  return '@';
}

function blankRow_(table) {
  const row = {};
  headersFor_(table).forEach(function (h) { row[h] = ''; });
  return row;
}

function publicRow_(table, row) {
  const out = {};
  Object.keys(row).forEach(function (k) { if (k.indexOf('__') !== 0) out[k] = row[k]; });
  (PRIVATE_FIELDS[table] || []).forEach(function (f) {
    const v = String(out[f] || '');
    out[f] = v ? 'XXXX XXXX ' + v.slice(-4) : '';
  });
  return out;
}

// ───────────────────────────── Helpers ─────────────────────────────

function nowIso_() {
  return new Date().toISOString();
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function error_(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function invalid_(message) {
  return error_('INVALID', message);
}

// ───────────────────────────── Sheet menu & setup ─────────────────────────────

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('MFW ERP')
    .addItem('Run setup (safe to re-run)', 'setup')
    .addItem('Repair missing columns', 'repairColumns')
    .addItem('Set app password', 'promptSetPassword')
    .addItem('Log out all devices', 'logoutAllDevices')
    .addSeparator()
    .addItem('Back up now', 'backupNow')
    .addItem('Turn on daily backup', 'enableDailyBackup')
    .addItem('Turn off daily backup', 'disableDailyBackup')
    .addToUi();
}

function activeSpreadsheetOrThrow_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss) return ss;
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  throw new Error(
    'No spreadsheet linked to this script.\n\n' +
    'You must open Apps Script FROM the sheet:\n' +
    'MFW ERP - Test → Extensions → Apps Script\n\n' +
    'Do not paste Code.gs into an "Untitled project".'
  );
}

/**
 * Forces SCHEMA columns onto every tab and shows what was added.
 * Deploying alone does NOT add columns — run this (menu or editor ▶ Run).
 */
function repairColumns() {
  const ss = activeSpreadsheetOrThrow_();
  PropertiesService.getScriptProperties().setProperty('SHEET_ID', ss.getId());

  if (SCHEMA.Orders.indexOf('kind') === -1 || SCHEMA.Quotations.indexOf('terms_text') === -1 || SCHEMA.Invoices.indexOf('refund_amount') === -1) {
    throw new Error(
      'This Code.gs is missing required fields (API ' + API_VERSION + ').\n' +
      'Paste the full file from GitHub main, Save, Deploy a New version, then run repairColumns again.'
    );
  }

  const lines = [];
  let total = 0;
  Object.keys(SCHEMA).forEach(function (name) {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    const res = ensureColumns_(sh, headersFor_(name));
    if (res.added.length) {
      total += res.added.length;
      lines.push(name + ': +' + res.added.join(', '));
    } else {
      lines.push(name + ': OK');
    }
  });
  let sh = ss.getSheetByName('Counters');
  if (!sh) sh = ss.insertSheet('Counters');
  const counters = ensureColumns_(sh, ['key', 'last_seq']);
  if (counters.added.length) {
    total += counters.added.length;
    lines.push('Counters: +' + counters.added.join(', '));
  }

  // Hard guarantee for the two fields that were missing in testing.
  total += forceHeader_(ss.getSheetByName('Orders'), 'kind');
  total += forceHeader_(ss.getSheetByName('Quotations'), 'kind');
  total += forceHeader_(ss.getSheetByName('Quotations'), 'terms_text');
  total += forceHeader_(ss.getSheetByName('Invoices'), 'refund_amount');
  total += forceHeader_(ss.getSheetByName('Invoices'), 'cancel_reason');
  total += forceHeader_(ss.getSheetByName('Invoices'), 'paid_amount');

  SpreadsheetApp.flush();
  const msg = 'Sheet: ' + ss.getName() + '\nAPI ' + API_VERSION +
    '\nAdded this run: ' + total +
    '\n\n' + lines.join('\n');
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert('Repair columns', msg, SpreadsheetApp.getUi().ButtonSet.OK); }
  catch (e) { /* run from editor */ }
  ss.toast(total ? ('Added ' + total + ' columns') : 'Columns OK — check Orders col after notes', 'MFW ERP', 10);
}

/** If header name is missing, append it. Returns 1 if added, else 0. */
function forceHeader_(sh, name) {
  if (!sh) return 0;
  const lastCol = Math.max(sh.getLastColumn(), 1);
  const raw = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h == null ? '' : h).trim();
  });
  if (raw.indexOf(name) !== -1) return 0;
  let n = raw.length;
  while (n > 0 && !raw[n - 1]) n--;
  const col = n + 1;
  sh.getRange(columnLetter_(col) + '1').setValue(name).setFontWeight('bold').setBackground('#fde8dc');
  sh.getRange(columnLetter_(col) + '2:' + columnLetter_(col)).setNumberFormat('@');
  return 1;
}

// ───────────────────────────── Backups ─────────────────────────────

const BACKUP_FOLDER = 'MFW ERP Backups';
const BACKUP_KEEP = 30;

/** Copies the whole workbook into a private Drive folder and trims old copies. */
function dailyBackup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SHEET_ID'));
  const folders = DriveApp.getFoldersByName(BACKUP_FOLDER);
  const folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(BACKUP_FOLDER);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HHmm');
  const copy = DriveApp.getFileById(ss.getId()).makeCopy(ss.getName() + ' backup ' + stamp, folder);

  const files = [];
  const it = folder.getFiles();
  while (it.hasNext()) files.push(it.next());
  files.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
  files.slice(BACKUP_KEEP).forEach(function (f) { f.setTrashed(true); });

  PropertiesService.getScriptProperties().setProperty('LAST_BACKUP', new Date().toISOString());
  return copy;
}

function backupNow() {
  const copy = dailyBackup();
  notify_('Backup saved to Drive → ' + BACKUP_FOLDER + ' as "' + copy.getName() + '". The last ' + BACKUP_KEEP + ' copies are kept.');
}

function enableDailyBackup() {
  PropertiesService.getScriptProperties().setProperty('SHEET_ID', SpreadsheetApp.getActiveSpreadsheet().getId());
  removeBackupTriggers_();
  ScriptApp.newTrigger('dailyBackup').timeBased().everyDays(1).atHour(2).create();
  dailyBackup();
  notify_('Daily backup is on. A copy of this Sheet is saved to Drive → ' + BACKUP_FOLDER + ' every night around 2 am; the last ' + BACKUP_KEEP + ' are kept. A first backup was made just now.');
}

function disableDailyBackup() {
  const n = removeBackupTriggers_();
  notify_(n ? 'Daily backup is off. Existing backups stay in Drive.' : 'Daily backup was not on.');
}

function removeBackupTriggers_() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailyBackup') { ScriptApp.deleteTrigger(t); n++; }
  });
  return n;
}

function notify_(msg) {
  Logger.log(msg);
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { /* run from the editor or a trigger */ }
}

/** Creates every tab with headers and text formatting. Re-running only adds what is missing. */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tabs = Object.keys(SCHEMA).map(function (t) { return { name: t, headers: headersFor_(t) }; });
  tabs.push({ name: 'Counters', headers: ['key', 'last_seq'] });
  const addedLines = [];

  tabs.forEach(function (tab) {
    let sh = ss.getSheetByName(tab.name);
    if (!sh) sh = ss.insertSheet(tab.name);
    const res = ensureColumns_(sh, tab.headers);
    if (res.added.length) addedLines.push(tab.name + ': +' + res.added.join(', '));
    const headers = res.headers.length ? res.headers : tab.headers;
    sh.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#fde8dc');
    sh.setFrozenRows(1);

    const byFormat = {};
    headers.forEach(function (h, i) {
      const fmt = tab.name === 'Counters' ? (h === 'last_seq' ? '0' : '@') : formatFor_(h);
      const col = columnLetter_(i + 1);
      (byFormat[fmt] = byFormat[fmt] || []).push(col + '2:' + col);
    });
    Object.keys(byFormat).forEach(function (fmt) { sh.getRangeList(byFormat[fmt]).setNumberFormat(fmt); });
  });

  const blank = ss.getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);

  seedSettings_({ company_name: 'Madeena Grand Fireworks' });
  seedTerms_();
  getTokenSecret_();
  SpreadsheetApp.flush();

  // A toast, not ui.alert(): an alert blocks a run started from the editor until someone clicks OK in the Sheet.
  const tz = Session.getScriptTimeZone();
  const msg = 'Setup complete (API ' + API_VERSION + ').' +
    (addedLines.length ? ' Added: ' + addedLines.join(' · ') + '.' : ' Columns already up to date.') +
    (tz !== 'Asia/Kolkata' ? ' Warning: script time zone is ' + tz + ' — set it to Asia/Kolkata in Project Settings.' : '') +
    (PropertiesService.getScriptProperties().getProperty('PASSWORD_HASH') ? '' : ' Next: MFW ERP → Set app password.');
  ss.toast(msg, 'MFW ERP', 15);
  Logger.log(msg);
}

function columnLetter_(n) {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function seedSettings_(defaults) {
  const t = readTable_('Settings');
  const now = nowIso_();
  Object.keys(defaults).forEach(function (key) {
    if (t.index[key] != null) return;
    const row = blankRow_('Settings');
    row.id = key; row.key = key; row.value = defaults[key];
    row.created_at = now; row.updated_at = now; row.created_by = 'setup'; row.updated_by = 'setup'; row.is_deleted = false;
    t.appended.push(row);
  });
  if (t.appended.length) {
    writeTable_(t);
    PropertiesService.getScriptProperties().setProperty('mod_Settings', now);
  }
}

/** Default agreement terms; ids match the app's own seeding so neither can create duplicates. */
const DEFAULT_TERMS = [
  ['Government Clearances & Permits', 'You shall be solely responsible for obtaining and managing all necessary approvals, permits, and clearances from relevant government authorities, including but not limited to the Police, Fire, and Revenue departments.'],
  ['Payment Terms', 'A minimum of 80% of the total contract payment must be cleared no later than seven (7) days prior to the scheduled event date.'],
  ['Accommodation & Meals', 'You agree to provide and cover the costs of adequate food and accommodation for the team, commencing three (3) days prior to the event date.'],
  ['Site Preparation', 'You are responsible for fully preparing the open ground venue prior to our setup. This specifically includes digging the required pits for 15 poles and providing the necessary figure cutouts.']
];

function seedTerms_() {
  const t = readTable_('Terms', true);
  if (t.rows.length) return;
  const now = nowIso_();
  DEFAULT_TERMS.forEach(function (term, i) {
    const row = blankRow_('Terms');
    row.id = 'term-' + (i + 1); row.title = term[0]; row.term_text = term[1]; row.sort = i;
    row.default_checked = true; row.active = true;
    row.created_at = now; row.updated_at = now; row.created_by = 'setup'; row.updated_by = 'setup'; row.is_deleted = false;
    t.appended.push(row);
  });
  writeTable_(t);
  PropertiesService.getScriptProperties().setProperty('mod_Terms', now);
}

function promptSetPassword() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('Set app password', 'Enter the new password everyone will use to log in (min 6 characters):', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const pw = res.getResponseText();
  if (!pw || pw.length < 6) { ui.alert('Password must be at least 6 characters.'); return; }
  const salt = Utilities.getUuid();
  PropertiesService.getScriptProperties().setProperties({
    PASSWORD_SALT: salt,
    PASSWORD_HASH: sha256Hex_(salt + pw),
    TOKEN_SECRET: Utilities.getUuid() + Utilities.getUuid()
  });
  ui.alert('Password set. All devices must log in again with the new password.');
}

function logoutAllDevices() {
  PropertiesService.getScriptProperties().setProperty('TOKEN_SECRET', Utilities.getUuid() + Utilities.getUuid());
  try { SpreadsheetApp.getUi().alert('Done. Every device will need to log in again.'); } catch (e) { /* run from editor */ }
}
