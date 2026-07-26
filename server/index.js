import "dotenv/config";
import express from "express";
import cors from "cors";
import multer from "multer";
import Database from "better-sqlite3";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import { createWorker } from "tesseract.js";
import sharp from "sharp";
import { google } from "googleapis";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const storageDir = path.join(rootDir, "storage");
const uploadsDir = path.join(storageDir, "uploads");
const processedDir = path.join(storageDir, "processed");
const tessdataDir = path.join(storageDir, "tessdata");
const dbPath = path.join(storageDir, "docextract.db");

await fsp.mkdir(uploadsDir, { recursive: true });
await fsp.mkdir(processedDir, { recursive: true });
await fsp.mkdir(tessdataDir, { recursive: true });

const app = express();
const port = Number(process.env.API_PORT || 8787);
const appPassword = process.env.APP_PASSWORD || "demo";
const sessionSecret = process.env.APP_SESSION_SECRET || "local-demo-secret";
const maxFileMb = Number(process.env.MAX_FILE_MB || 15);
const maxFileSize = maxFileMb * 1024 * 1024;
const allowedMimes = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp"
]);
const extensionMime = new Map([
  [".pdf", "application/pdf"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"]
]);

function detectMime(mimeType, originalName) {
  if (allowedMimes.has(mimeType)) return mimeType;
  return extensionMime.get(path.extname(originalName || "").toLowerCase()) || mimeType;
}

const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    stored_name TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    status TEXT NOT NULL,
    doc_type TEXT DEFAULT '',
    doc_number TEXT DEFAULT '',
    doc_date TEXT DEFAULT '',
    supplier TEXT DEFAULT '',
    supplier_inn TEXT DEFAULT '',
    supplier_kpp TEXT DEFAULT '',
    buyer TEXT DEFAULT '',
    buyer_inn TEXT DEFAULT '',
    subtotal TEXT DEFAULT '',
    vat TEXT DEFAULT '',
    total TEXT DEFAULT '',
    currency TEXT DEFAULT '',
    payment_purpose TEXT DEFAULT '',
    confidence_json TEXT DEFAULT '{}',
    warnings_json TEXT DEFAULT '[]',
    raw_text TEXT DEFAULT '',
    comment TEXT DEFAULT '',
    uploaded_by TEXT DEFAULT 'Оператор',
    verified_by TEXT DEFAULT '',
    verified_at TEXT DEFAULT '',
    sheets_status TEXT DEFAULT 'not_sent',
    sheets_error TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS positions (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    title TEXT DEFAULT '',
    quantity TEXT DEFAULT '',
    unit TEXT DEFAULT '',
    price TEXT DEFAULT '',
    amount TEXT DEFAULT '',
    vat TEXT DEFAULT '',
    article TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    meta_json TEXT DEFAULT '{}',
    created_at TEXT NOT NULL
  );
`);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase();
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: maxFileSize },
  fileFilter: (_req, file, cb) => {
    if (!allowedMimes.has(detectMime(file.mimetype, file.originalname))) {
      cb(new Error("Поддерживаются только PDF, JPG, PNG и WEBP."));
      return;
    }
    cb(null, true);
  }
});

app.use(cors({ origin: process.env.CLIENT_ORIGIN || "http://127.0.0.1:5173", credentials: true }));
app.use(express.json({ limit: "2mb" }));

function now() {
  return new Date().toISOString();
}

function signSession(value) {
  const signature = crypto.createHmac("sha256", sessionSecret).update(value).digest("hex");
  return `${value}.${signature}`;
}

function verifySession(cookieValue = "") {
  const [value, signature] = cookieValue.split(".");
  if (!value || !signature) return false;
  const expected = crypto.createHmac("sha256", sessionSecret).update(value).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function getCookie(req, name) {
  const raw = req.headers.cookie || "";
  const found = raw
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return found ? decodeURIComponent(found.slice(name.length + 1)) : "";
}

function requireAuth(req, res, next) {
  if (verifySession(getCookie(req, "docextract_session"))) {
    next();
    return;
  }
  res.status(401).json({ error: "Нужно войти в сервис." });
}

function sendSessionCookie(res) {
  const token = signSession(`local:${Date.now()}`);
  res.setHeader(
    "Set-Cookie",
    `docextract_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
  );
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", "docextract_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
}

function addEvent(documentId, type, message, meta = {}) {
  db.prepare(
    "INSERT INTO events (id, document_id, type, message, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(crypto.randomUUID(), documentId, type, message, JSON.stringify(meta), now());
}

function parseJson(value, fallback) {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function rowToDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    storedName: row.stored_name,
    originalName: row.original_name,
    mimeType: row.mime_type,
    size: row.size,
    status: row.status,
    docType: row.doc_type,
    docNumber: row.doc_number,
    docDate: row.doc_date,
    supplier: row.supplier,
    supplierInn: row.supplier_inn,
    supplierKpp: row.supplier_kpp,
    buyer: row.buyer,
    buyerInn: row.buyer_inn,
    subtotal: row.subtotal,
    vat: row.vat,
    total: row.total,
    currency: row.currency,
    paymentPurpose: row.payment_purpose,
    confidence: parseJson(row.confidence_json, {}),
    warnings: parseJson(row.warnings_json, []),
    rawText: row.raw_text,
    comment: row.comment,
    uploadedBy: row.uploaded_by,
    verifiedBy: row.verified_by,
    verifiedAt: row.verified_at,
    sheetsStatus: row.sheets_status,
    sheetsError: row.sheets_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function getDocumentRow(id) {
  return db.prepare("SELECT * FROM documents WHERE id = ?").get(id);
}

function getDocument(id) {
  const row = getDocumentRow(id);
  if (!row) return null;
  const positions = db.prepare("SELECT * FROM positions WHERE document_id = ?").all(id).map((item) => ({
    id: item.id,
    title: item.title,
    quantity: item.quantity,
    unit: item.unit,
    price: item.price,
    amount: item.amount,
    vat: item.vat,
    article: item.article
  }));
  const events = db
    .prepare("SELECT * FROM events WHERE document_id = ? ORDER BY created_at DESC")
    .all(id)
    .map((item) => ({
      id: item.id,
      type: item.type,
      message: item.message,
      meta: parseJson(item.meta_json, {}),
      createdAt: item.created_at
    }));
  return { ...rowToDocument(row), positions, events };
}

function updateDocumentFields(id, fields) {
  const current = getDocument(id);
  if (!current) return;
  const merged = { ...current, ...fields };
  db.prepare(`
    UPDATE documents SET
      status = ?,
      doc_type = ?,
      doc_number = ?,
      doc_date = ?,
      supplier = ?,
      supplier_inn = ?,
      supplier_kpp = ?,
      buyer = ?,
      buyer_inn = ?,
      subtotal = ?,
      vat = ?,
      total = ?,
      currency = ?,
      payment_purpose = ?,
      confidence_json = ?,
      warnings_json = ?,
      raw_text = ?,
      comment = ?,
      verified_by = ?,
      verified_at = ?,
      sheets_status = ?,
      sheets_error = ?,
      updated_at = ?
    WHERE id = ?
  `).run(
    merged.status || "",
    merged.docType || "",
    merged.docNumber || "",
    merged.docDate || "",
    merged.supplier || "",
    merged.supplierInn || "",
    merged.supplierKpp || "",
    merged.buyer || "",
    merged.buyerInn || "",
    merged.subtotal || "",
    merged.vat || "",
    merged.total || "",
    merged.currency || "",
    merged.paymentPurpose || "",
    JSON.stringify(merged.confidence || {}),
    JSON.stringify(merged.warnings || []),
    merged.rawText || "",
    merged.comment || "",
    merged.verifiedBy || "",
    merged.verifiedAt || "",
    merged.sheetsStatus || "not_sent",
    merged.sheetsError || "",
    now(),
    id
  );
}

function replacePositions(documentId, positions = []) {
  const remove = db.prepare("DELETE FROM positions WHERE document_id = ?");
  const insert = db.prepare(`
    INSERT INTO positions (id, document_id, title, quantity, unit, price, amount, vat, article)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const tx = db.transaction((items) => {
    remove.run(documentId);
    for (const item of items) {
      insert.run(
        item.id || crypto.randomUUID(),
        documentId,
        item.title || "",
        item.quantity || "",
        item.unit || "",
        item.price || "",
        item.amount || "",
        item.vat || "",
        item.article || ""
      );
    }
  });
  tx(positions);
}

function parseAmount(value) {
  if (value === null || value === undefined) return null;
  const normalized = String(value)
    .replace(/\s/g, "")
    .replace(/[^\d,.-]/g, "")
    .replace(",", ".");
  const result = Number(normalized);
  return Number.isFinite(result) ? result : null;
}

function normalizeAmount(value) {
  const amount = parseAmount(value);
  return amount === null ? "" : amount.toFixed(2);
}

function findFirst(text, regex) {
  const match = text.match(regex);
  return match?.[1]?.trim() || "";
}

function findLineAmount(text, labels, exactStart = false) {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const lower = line.toLowerCase();
    const matched = labels.some((label) => (exactStart ? lower.startsWith(label) : lower.includes(label)));
    if (!matched) continue;
    const amounts = [...line.matchAll(/(\d[\d\s]*[,.]\d{2})/g)].map((item) => item[1]);
    if (amounts.length > 0) return amounts[amounts.length - 1];
  }
  return "";
}

function normalizeDate(value) {
  if (!value) return "";
  const trimmed = value.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[3].padStart(2, "0")}.${iso[2].padStart(2, "0")}.${iso[1]}`;
  }
  const ru = trimmed.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (ru) {
    const year = ru[3].length === 2 ? `20${ru[3]}` : ru[3];
    return `${ru[1].padStart(2, "0")}.${ru[2].padStart(2, "0")}.${year}`;
  }
  const months = {
    января: "01",
    февраля: "02",
    марта: "03",
    апреля: "04",
    мая: "05",
    июня: "06",
    июля: "07",
    августа: "08",
    сентября: "09",
    октября: "10",
    ноября: "11",
    декабря: "12"
  };
  const wordDate = trimmed.toLowerCase().match(/(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+(\d{4})/);
  if (wordDate) {
    return `${wordDate[1].padStart(2, "0")}.${months[wordDate[2]]}.${wordDate[3]}`;
  }
  return trimmed;
}

function normalizeDocType(value = "") {
  const lower = String(value).toLowerCase();
  if (lower.includes("счет-фактура") || lower.includes("счёт-фактура")) return "Счёт-фактура";
  if (lower.includes("универсальный передаточный документ") || lower.includes("упд")) return "УПД";
  if (lower.includes("товарная накладная") || lower.includes("накладная")) return "Накладная";
  if (lower.includes("акт")) return "Акт";
  if (lower.includes("кассовый чек") || lower.includes("квитанция")) return "Чек";
  if (lower.includes("счет") || lower.includes("счёт")) return "Счёт";
  return String(value || "");
}

function detectDocType(text) {
  const lower = text.toLowerCase();
  if (lower.includes("счет-фактура") || lower.includes("счёт-фактура")) return "Счёт-фактура";
  if (lower.includes("универсальный передаточный документ") || lower.includes("упд")) return "УПД";
  if (lower.includes("товарная накладная") || lower.includes("накладная")) return "Накладная";
  if (lower.includes("акт выполненных") || lower.includes("акт оказанных") || lower.includes(" акт ")) return "Акт";
  if (lower.includes("счет на оплату") || lower.includes("счёт на оплату") || lower.includes("счет №") || lower.includes("счёт №")) return "Счёт";
  if (lower.includes("кассовый чек") || lower.includes("квитанция")) return "Чек";
  return "";
}

function confidenceDefaults(fields) {
  const result = {};
  for (const key of Object.keys(fields)) {
    result[key] = fields[key] ? "yellow" : "red";
  }
  return result;
}

function heuristicParse(text) {
  const compactText = text.replace(/\r/g, "\n");
  const docType = detectDocType(compactText);
  const docNumber =
    findFirst(compactText, /(?:сч[её]т|акт|накладная|упд)[^\n№#]{0,40}[№#]\s*([A-Za-zА-Яа-я0-9/_-]+)/i) ||
    findFirst(compactText, /(?:номер|№)\s*:?\s*([A-Za-zА-Яа-я0-9/_-]+)/i);
  const docDate = normalizeDate(
    findFirst(compactText, /(?:от|дата)\s*(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/i) ||
      findFirst(compactText, /(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})/i)
  );
  const supplier =
    findFirst(compactText, /(?:поставщик|исполнитель|продавец)\s*:?\s*([^\n]+)/i) ||
    findFirst(compactText, /(?:организация)\s*:?\s*([^\n]+)/i);
  const buyer = findFirst(compactText, /(?:покупатель|заказчик)\s*:?\s*([^\n]+)/i);
  const inns = [...compactText.matchAll(/ИНН(?:\s+[А-Яа-яёЁ]+)?\s*[:№]?\s*(\d{10,12})/gi)].map((item) => item[1]);
  const supplierInn = inns[0] || "";
  const buyerInn = inns[1] || "";
  const supplierKpp = findFirst(compactText, /КПП\s*[:№]?\s*(\d{9})/i);
  const subtotal = normalizeAmount(findLineAmount(compactText, ["сумма без ндс"]));
  const vat = normalizeAmount(findLineAmount(compactText, ["ндс"], true));
  const total = normalizeAmount(findLineAmount(compactText, ["итого к оплате", "всего к оплате", "итого"]));
  const calculatedSubtotal = parseAmount(total) !== null && parseAmount(vat) !== null ? parseAmount(total) - parseAmount(vat) : null;
  const finalSubtotal = subtotal || (calculatedSubtotal !== null ? calculatedSubtotal.toFixed(2) : "");
  const currency = /eur|евро/i.test(compactText) ? "EUR" : /usd|доллар/i.test(compactText) ? "USD" : /руб|₽|rur|rub/i.test(compactText) ? "RUB" : "";
  const paymentPurpose = findFirst(compactText, /(?:назначение платежа)\s*:?\s*([^\n]+)/i);
  const fields = {
    docType: normalizeDocType(docType),
    docNumber,
    docDate,
    supplier,
    supplierInn,
    supplierKpp,
    buyer,
    buyerInn,
    subtotal: finalSubtotal,
    vat,
    total,
    currency,
    paymentPurpose
  };

  return {
    fields,
    positions: guessPositions(compactText),
    confidence: confidenceDefaults(fields),
    warnings: ["Данные разобраны запасным правилом. Проверьте поля вручную."]
  };
}

function guessPositions(text) {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const positions = [];
  for (const line of lines) {
    if (positions.length >= 12) break;
    if (!/\d+[,.]\d{2}/.test(line) || /итого|всего|ндс|номер|дата|инн/i.test(line)) continue;
    if (/\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(line)) continue;
    const amount = normalizeAmount(line.match(/(\d[\d\s]*[,.]\d{2})(?!.*\d[\d\s]*[,.]\d{2})/)?.[1] || "");
    const firstAmountIndex = line.search(/\d[\d\s]*[,.]\d{2}/);
    const beforeAmount = firstAmountIndex >= 0 ? line.slice(0, firstAmountIndex) : line;
    const title = beforeAmount.replace(/\d+\s*(шт|усл|кг|м|ед)?$/i, "").replace(/\s{2,}/g, " ").trim();
    if (title.length > 4 && amount) {
      positions.push({ id: crypto.randomUUID(), title, quantity: "", unit: "", price: "", amount, vat: "", article: "" });
    }
  }
  return positions;
}

function normalizeAiResult(result) {
  const fields = result.fields || result.document || result || {};
  const normalized = {
    docType: normalizeDocType(fields.docType || fields.type || fields.document_type || ""),
    docNumber: fields.docNumber || fields.number || fields.invoice_number || fields.act_number || "",
    docDate: normalizeDate(fields.docDate || fields.date || fields.document_date || ""),
    supplier: fields.supplier || fields.executor || fields.seller || "",
    supplierInn: fields.supplierInn || fields.executorInn || fields.sellerInn || fields.supplier_inn || "",
    supplierKpp: fields.supplierKpp || fields.supplier_kpp || "",
    buyer: fields.buyer || fields.customer || "",
    buyerInn: fields.buyerInn || fields.customerInn || fields.buyer_inn || "",
    subtotal: normalizeAmount(fields.subtotal || fields.sumWithoutVat || fields.amount_without_vat || ""),
    vat: normalizeAmount(fields.vat || fields.vatAmount || fields.vat_amount || ""),
    total: normalizeAmount(fields.total || fields.totalWithVat || fields.amount_total || fields.sum || ""),
    currency: fields.currency || "",
    paymentPurpose: fields.paymentPurpose || fields.payment_purpose || ""
  };
  const confidence = { ...confidenceDefaults(normalized), ...(result.confidence || {}) };
  const positions = Array.isArray(result.positions)
    ? result.positions.map((item) => ({
        id: crypto.randomUUID(),
        title: item.title || item.name || "",
        quantity: String(item.quantity || ""),
        unit: item.unit || "",
        price: normalizeAmount(item.price || ""),
        amount: normalizeAmount(item.amount || item.sum || ""),
        vat: normalizeAmount(item.vat || ""),
        article: item.article || ""
      }))
    : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings.filter(Boolean) : [];
  return { fields: normalized, positions, confidence, warnings };
}

function extractJson(text) {
  const cleaned = text.replace(/```json|```/gi, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) {
      return JSON.parse(cleaned.slice(first, last + 1));
    }
    throw new Error("ИИ вернул ответ не в формате JSON.");
  }
}

async function requestOpenRouter({ model, messages, maxTokens = 1600, timeoutMs = 45000, useReasoning = false }) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY не указан.");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let errorText = "";
  try {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "HTTP-Referer": process.env.OPENROUTER_SITE_URL || "http://127.0.0.1:5173",
          "X-Title": process.env.OPENROUTER_APP_NAME || "DocExtract Portfolio MVP"
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: maxTokens,
          ...(useReasoning ? {} : { reasoning: { effort: "none", exclude: true } }),
          messages
        })
      });
      if (response.ok) break;
      errorText = await response.text();
      if (![429, 500, 502, 503, 520].includes(response.status) || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("OpenRouter не ответил за 45 секунд.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  if (!response?.ok) {
    throw new Error(`OpenRouter вернул ошибку ${response?.status || "без кода"}: ${errorText.slice(0, 300)}`);
  }

  const data = await response.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  if (!content) {
    const finishReason = choice?.finish_reason ? ` Причина завершения: ${choice.finish_reason}.` : "";
    const refusal = choice?.message?.refusal ? ` Отказ модели: ${choice.message.refusal}.` : "";
    const reasoning = choice?.message?.reasoning ? " Модель вернула только служебное размышление без JSON." : "";
    throw new Error(`OpenRouter не вернул JSON с полями.${finishReason}${refusal}${reasoning}`);
  }
  return content;
}

async function parseWithOpenRouter(text) {
  const model = process.env.OPENROUTER_MODEL || "z-ai/glm-4.5-air:free";
  const prompt = `Разбери бухгалтерский документ. Верни только JSON без markdown.
Не придумывай значения: если поля нет, поставь пустую строку.
Если НДС можно точно вычислить как итог минус сумма без НДС, можно заполнить НДС этим расчётом.
Если строка таблицы уже содержит итоговую сумму позиции, сохрани эту сумму.
Для ИНН и КПП используй только строки с явными метками ИНН и КПП, не бери похожие числа из адресов и банковских реквизитов.
Формат:
{"fields":{"docType":"","docNumber":"","docDate":"","supplier":"","supplierInn":"","supplierKpp":"","buyer":"","buyerInn":"","subtotal":"","vat":"","total":"","currency":"","paymentPurpose":""},"positions":[{"title":"","quantity":"","unit":"","price":"","amount":"","vat":"","article":""}],"confidence":{},"warnings":[]}
Для confidence используй green, yellow или red.
Текст:
${text.slice(0, 16000)}`;

  const content = await requestOpenRouter({
    model,
    maxTokens: 2200,
    timeoutMs: 60000,
    messages: [{ role: "user", content: prompt }]
  });
  return normalizeAiResult(extractJson(content));
}

async function preprocessImageForOcr(document) {
  const filePath = path.join(uploadsDir, document.storedName);
  const parsed = path.parse(document.storedName);
  const outputPath = path.join(processedDir, `${parsed.name}-ocr.png`);
  const metadata = await sharp(filePath).metadata();
  const targetWidth = metadata.width && metadata.width < 2200 ? metadata.width * 2 : metadata.width;
  let pipeline = sharp(filePath)
    .rotate()
    .grayscale()
    .linear(1.35, -22)
    .normalize()
    .sharpen({ sigma: 1 });

  if (targetWidth) {
    pipeline = pipeline.resize({ width: targetWidth, kernel: "lanczos3" });
  }

  await pipeline.png().toFile(outputPath);
  return outputPath;
}

async function extractImageWithTesseract(document) {
  const preparedPath = await preprocessImageForOcr(document);
  const worker = await createWorker(process.env.OCR_LANG || "rus+eng", 1, { cachePath: tessdataDir });
  try {
    const result = await worker.recognize(preparedPath);
    return {
      text: (result.data.text || "").trim(),
      processedFile: path.basename(preparedPath)
    };
  } finally {
    await worker.terminate();
  }
}

async function extractDocumentContent(document) {
  const filePath = path.join(uploadsDir, document.storedName);
  if (document.mimeType === "application/pdf") {
    const buffer = await fsp.readFile(filePath);
    const result = await pdfParse(buffer);
    const text = (result.text || "").trim();
    if (text.length > 20) {
      return {
        text,
        events: [{ type: "text_extracted", message: "Текст извлечён из PDF.", meta: { source: "pdf_text", length: text.length } }]
      };
    }
    throw new Error("PDF похож на скан без текстового слоя. Загрузите страницу как изображение или проверьте вручную.");
  }

  if (document.mimeType.startsWith("image/")) {
    const result = await extractImageWithTesseract(document);
    return {
      text: result.text,
      events: [
        {
          type: "image_preprocessed",
          message: "Картинка улучшена для OCR: серый режим, контраст, резкость и увеличение текста.",
          meta: { source: "sharp", file: result.processedFile }
        },
        {
          type: "ocr_finished",
          message: "Tesseract распознал улучшенное изображение.",
          meta: { source: "tesseract", length: result.text.length }
        }
      ]
    };
  }

  throw new Error("Неподдерживаемый тип файла.");
}

function validateDocument(fields, positions, existingWarnings = []) {
  const warnings = [...existingWarnings];
  const subtotal = parseAmount(fields.subtotal);
  const vat = parseAmount(fields.vat);
  const total = parseAmount(fields.total);

  if (!fields.docType) warnings.push("Тип документа не определён.");
  if (!fields.docNumber) warnings.push("Номер документа не найден.");
  if (!fields.docDate || !/\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(fields.docDate)) warnings.push("Дата документа выглядит сомнительно.");
  if (fields.supplierInn && !/^\d{10}(\d{2})?$/.test(fields.supplierInn)) warnings.push("ИНН поставщика выглядит неверно.");
  if (fields.buyerInn && !/^\d{10}(\d{2})?$/.test(fields.buyerInn)) warnings.push("ИНН покупателя выглядит неверно.");
  if (total === null || total <= 0) warnings.push("Сумма документа не найдена или равна нулю.");
  if (!fields.currency) warnings.push("Валюта не определена.");
  if (subtotal !== null && vat !== null && total !== null && Math.abs(subtotal + vat - total) > 1) {
    warnings.push("Сумма без НДС и НДС не совпадает с итоговой суммой.");
  }

  const positionsTotal = positions.reduce((sum, item) => sum + (parseAmount(item.amount) || 0), 0);
  const totalsToCompare = [total, subtotal].filter((value) => value !== null);
  if (
    positions.length > 0 &&
    totalsToCompare.length > 0 &&
    positionsTotal > 0 &&
    Math.min(...totalsToCompare.map((value) => Math.abs(positionsTotal - value))) > 1
  ) {
    warnings.push("Сумма по позициям не совпадает с итоговой суммой.");
  }

  return [...new Set(warnings)];
}

function textTokens(value = "") {
  return new Set(
    String(value || "")
      .toLowerCase()
      .replace(/[^0-9a-zа-яё]+/gi, " ")
      .split(/\s+/)
      .filter((token) => token.length >= 4)
  );
}

function textSimilarity(left = "", right = "") {
  const leftTokens = textTokens(left);
  const rightTokens = textTokens(right);
  if (leftTokens.size < 12 || rightTokens.size < 12) return 0;
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) intersection += 1;
  }
  return intersection / Math.max(leftTokens.size, rightTokens.size);
}

function findDuplicateWarning(documentId, fields, originalName, rawText = "") {
  const docs = db.prepare("SELECT * FROM documents WHERE id != ?").all(documentId);
  const currentTotal = parseAmount(fields.total);
  for (const row of docs) {
    const otherTotal = parseAmount(row.total);
    const sameNumber = Boolean(fields.docNumber && row.doc_number && fields.docNumber === row.doc_number);
    const sameDate = Boolean(fields.docDate && row.doc_date && fields.docDate === row.doc_date);
    const sameInn = Boolean(fields.supplierInn && row.supplier_inn && fields.supplierInn === row.supplier_inn);
    const sameSupplier = Boolean(fields.supplier && row.supplier && fields.supplier.toLowerCase() === row.supplier.toLowerCase());
    const sameTotal = Boolean(currentTotal !== null && otherTotal !== null && Math.abs(currentTotal - otherTotal) < 1);
    const sameFileName = Boolean(originalName && row.original_name && path.parse(originalName).name === path.parse(row.original_name).name);

    const strongNumberDuplicate = sameNumber && (sameInn || sameSupplier) && (sameDate || sameTotal);
    const strongAmountDuplicate = sameInn && sameDate && sameTotal;
    const strongFileDuplicate = sameFileName && (sameNumber || sameTotal || sameInn);
    const strongTextDuplicate = textSimilarity(rawText, row.raw_text) >= 0.78 && (sameNumber || sameDate || sameTotal || sameInn || sameSupplier);

    if (strongNumberDuplicate || strongAmountDuplicate || strongFileDuplicate || strongTextDuplicate) {
      return `Похожий документ уже есть: ${row.original_name} от ${row.created_at.slice(0, 10)}.`;
    }
  }
  return "";
}

function dateToNumber(value = "") {
  const text = String(value || "").trim();
  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Number(`${iso[1]}${iso[2].padStart(2, "0")}${iso[3].padStart(2, "0")}`);
  const ru = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (ru) {
    const year = ru[3].length === 2 ? `20${ru[3]}` : ru[3];
    return Number(`${year}${ru[2].padStart(2, "0")}${ru[1].padStart(2, "0")}`);
  }
  return null;
}

function getFilteredDocuments(query = {}) {
  const rows = db.prepare("SELECT * FROM documents ORDER BY created_at DESC").all();
  const search = String(query.search || "").toLowerCase();
  const status = String(query.status || "");
  const type = String(query.type || "");
  const supplier = String(query.supplier || "").toLowerCase();
  const dateFrom = dateToNumber(query.dateFrom);
  const dateTo = dateToNumber(query.dateTo);
  const onlyWarnings = String(query.onlyWarnings || "") === "true";
  const onlyDuplicates = String(query.onlyDuplicates || "") === "true";

  return rows.map(rowToDocument).filter((doc) => {
    const docDate = dateToNumber(doc.docDate);
    if (status && doc.status !== status) return false;
    if (type && doc.docType !== type) return false;
    if (supplier && !String(doc.supplier || "").toLowerCase().includes(supplier)) return false;
    if (dateFrom && (!docDate || docDate < dateFrom)) return false;
    if (dateTo && (!docDate || docDate > dateTo)) return false;
    if (onlyWarnings && doc.warnings.length === 0) return false;
    if (onlyDuplicates && !doc.warnings.some((warning) => warning.toLowerCase().includes("похож"))) return false;
    if (!search) return true;
    return [
      doc.originalName,
      doc.docType,
      doc.docNumber,
      doc.docDate,
      doc.supplier,
      doc.supplierInn,
      doc.buyer,
      doc.buyerInn,
      doc.total
    ].some((value) => String(value || "").toLowerCase().includes(search));
  });
}

async function processDocument(documentId) {
  const row = getDocumentRow(documentId);
  if (!row) return;
  const document = rowToDocument(row);
  updateDocumentFields(documentId, { status: "обрабатывается", warnings: [] });
  addEvent(documentId, "processing_started", "Начато распознавание документа.");

  try {
    const extracted = await extractDocumentContent(document);
    updateDocumentFields(documentId, { rawText: extracted.text });
    for (const event of extracted.events) {
      addEvent(documentId, event.type, event.message, event.meta);
    }

    let parsed;
    try {
      parsed = await parseWithOpenRouter(extracted.text);
      addEvent(documentId, "ai_finished", "OpenRouter GLM разобрала поля документа.", {
        model: process.env.OPENROUTER_MODEL || "z-ai/glm-4.5-air:free"
      });
    } catch (error) {
      parsed = heuristicParse(extracted.text);
      addEvent(documentId, "ai_fallback", "GLM не вернула результат, использован запасной разбор.", {
        error: error.message,
        model: process.env.OPENROUTER_MODEL || "z-ai/glm-4.5-air:free"
      });
    }

    const duplicateWarning = findDuplicateWarning(documentId, parsed.fields, document.originalName, extracted.text);
    const warnings = validateDocument(parsed.fields, parsed.positions, [
      ...(duplicateWarning ? [duplicateWarning] : [])
    ]);
    const status = warnings.length > 0 ? "требует проверки" : "распознан";

    updateDocumentFields(documentId, {
      ...parsed.fields,
      confidence: parsed.confidence,
      warnings,
      status
    });
    replacePositions(documentId, parsed.positions);
    addEvent(documentId, "checks_finished", warnings.length ? "Найдены предупреждения." : "Проверки пройдены.", { warnings });
  } catch (error) {
    console.error(error);
    updateDocumentFields(documentId, {
      status: "ошибка",
      warnings: [error.message],
      confidence: {}
    });
    addEvent(documentId, "processing_error", "Документ не удалось обработать.", { error: error.message, stack: error.stack });
  }
}

async function sendToSheets(documentId) {
  const document = getDocument(documentId);
  if (!document) throw new Error("Документ не найден.");
  const spreadsheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!spreadsheetId || !clientEmail || !privateKey) {
    updateDocumentFields(documentId, {
      sheetsStatus: "not_configured",
      sheetsError: "Google Sheets не настроен."
    });
    addEvent(documentId, "sheets_not_configured", "Google Sheets не настроен.");
    return { ok: false, status: "not_configured" };
  }

  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"]
  });
  const sheets = google.sheets({ version: "v4", auth });
  const row = [
    document.createdAt,
    document.docType,
    document.docNumber,
    document.docDate,
    document.supplier,
    document.supplierInn,
    document.buyer,
    document.subtotal,
    document.vat,
    document.total,
    document.currency,
    document.status,
    `/api/documents/${document.id}/file`,
    document.comment,
    document.verifiedBy,
    document.verifiedAt
  ];

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "Documents!A:P",
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [row] }
  });

  updateDocumentFields(documentId, { sheetsStatus: "sent", sheetsError: "" });
  addEvent(documentId, "sheets_sent", "Документ отправлен в Google Sheets.");
  return { ok: true, status: "sent" };
}

function csvEscape(value) {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

app.get("/api/session", (req, res) => {
  res.json({ authenticated: verifySession(getCookie(req, "docextract_session")) });
});

app.post("/api/login", (req, res) => {
  if (req.body?.password !== appPassword) {
    res.status(401).json({ error: "Неверный пароль." });
    return;
  }
  sendSessionCookie(res);
  res.json({ ok: true });
});

app.post("/api/logout", (_req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/documents", requireAuth, (req, res) => {
  res.json({ documents: getFilteredDocuments(req.query) });
});

app.post("/api/documents", requireAuth, (req, res, next) => {
  upload.array("files", 10)(req, res, (error) => {
    if (error) {
      next(error);
      return;
    }
    const files = req.files || [];
    const created = [];
    const createdAt = now();
    for (const file of files) {
      const id = crypto.randomUUID();
      const mimeType = detectMime(file.mimetype, file.originalname);
      db.prepare(`
        INSERT INTO documents (id, stored_name, original_name, mime_type, size, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, file.filename, file.originalname, mimeType, file.size, "новый", createdAt, createdAt);
      addEvent(id, "uploaded", "Файл загружен.", { originalName: file.originalname, size: file.size });
      created.push(getDocument(id));
      processDocument(id);
    }
    res.status(201).json({ documents: created });
  });
});

app.get("/api/documents/:id", requireAuth, (req, res) => {
  const document = getDocument(req.params.id);
  if (!document) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  res.json({ document });
});

app.get("/api/documents/:id/file", requireAuth, (req, res) => {
  const row = getDocumentRow(req.params.id);
  if (!row) {
    res.status(404).json({ error: "Файл не найден." });
    return;
  }
  res.setHeader("Content-Type", row.mime_type);
  res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(row.original_name)}"`);
  fs.createReadStream(path.join(uploadsDir, row.stored_name)).pipe(res);
});

app.delete("/api/documents/:id", requireAuth, async (req, res) => {
  const row = getDocumentRow(req.params.id);
  if (!row) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  db.prepare("DELETE FROM documents WHERE id = ?").run(req.params.id);
  await fsp.unlink(path.join(uploadsDir, row.stored_name)).catch(() => undefined);
  res.json({ ok: true });
});

app.patch("/api/documents/:id", requireAuth, (req, res) => {
  const document = getDocument(req.params.id);
  if (!document) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  const fields = req.body?.document || {};
  const positions = Array.isArray(req.body?.positions) ? req.body.positions : document.positions;
  const confidence = {
    ...document.confidence,
    docType: fields.docType ? "green" : document.confidence.docType,
    docNumber: fields.docNumber ? "green" : document.confidence.docNumber,
    docDate: fields.docDate ? "green" : document.confidence.docDate,
    supplier: fields.supplier ? "green" : document.confidence.supplier,
    total: fields.total ? "green" : document.confidence.total
  };
  const warnings = validateDocument({ ...document, ...fields }, positions, []);
  updateDocumentFields(req.params.id, {
    ...fields,
    confidence,
    warnings,
    status: fields.status || document.status
  });
  replacePositions(req.params.id, positions);
  addEvent(req.params.id, "manual_saved", "Пользователь сохранил правки.");
  res.json({ document: getDocument(req.params.id) });
});

app.post("/api/documents/:id/reprocess", requireAuth, (req, res) => {
  const document = getDocument(req.params.id);
  if (!document) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  processDocument(req.params.id);
  res.json({ ok: true });
});

app.post("/api/documents/:id/confirm", requireAuth, async (req, res) => {
  const document = getDocument(req.params.id);
  if (!document) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  updateDocumentFields(req.params.id, {
    status: "проверен",
    verifiedBy: "Оператор",
    verifiedAt: now()
  });
  addEvent(req.params.id, "confirmed", "Документ подтверждён пользователем.");
  const sheets = await sendToSheets(req.params.id).catch((error) => {
    updateDocumentFields(req.params.id, { sheetsStatus: "error", sheetsError: error.message });
    addEvent(req.params.id, "sheets_error", "Ошибка отправки в Google Sheets.", { error: error.message });
    return { ok: false, status: "error" };
  });
  res.json({ document: getDocument(req.params.id), sheets });
});

app.post("/api/documents/:id/mark-duplicate", requireAuth, (req, res) => {
  const document = getDocument(req.params.id);
  if (!document) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  updateDocumentFields(req.params.id, { status: "дубль" });
  addEvent(req.params.id, "marked_duplicate", "Документ отмечен как дубль.");
  res.json({ document: getDocument(req.params.id) });
});

app.post("/api/documents/:id/send-sheets", requireAuth, async (req, res) => {
  const document = getDocument(req.params.id);
  if (!document) {
    res.status(404).json({ error: "Документ не найден." });
    return;
  }
  const result = await sendToSheets(req.params.id).catch((error) => {
    updateDocumentFields(req.params.id, { sheetsStatus: "error", sheetsError: error.message });
    addEvent(req.params.id, "sheets_error", "Ошибка отправки в Google Sheets.", { error: error.message });
    return { ok: false, status: "error", error: error.message };
  });
  res.json({ document: getDocument(req.params.id), sheets: result });
});

app.get("/api/export.csv", requireAuth, (req, res) => {
  const rows = getFilteredDocuments(req.query);
  const headers = [
    "Дата загрузки",
    "Тип",
    "Номер",
    "Дата документа",
    "Поставщик",
    "ИНН поставщика",
    "Покупатель",
    "Сумма без НДС",
    "НДС",
    "Сумма с НДС",
    "Валюта",
    "Статус",
    "Комментарий",
    "Кто проверил",
    "Дата подтверждения"
  ];
  const lines = [
    headers.map(csvEscape).join(";"),
    ...rows.map((doc) =>
      [
        doc.createdAt,
        doc.docType,
        doc.docNumber,
        doc.docDate,
        doc.supplier,
        doc.supplierInn,
        doc.buyer,
        doc.subtotal,
        doc.vat,
        doc.total,
        doc.currency,
        doc.status,
        doc.comment,
        doc.verifiedBy,
        doc.verifiedAt
      ]
        .map(csvEscape)
        .join(";")
    )
  ];
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=\"docextract-export.csv\"");
  res.send(`\ufeff${lines.join("\n")}`);
});

app.get("/api/export-positions.csv", requireAuth, (req, res) => {
  const documents = getFilteredDocuments(req.query);
  const headers = [
    "Дата документа",
    "Тип",
    "Номер",
    "Поставщик",
    "ИНН поставщика",
    "Статус",
    "Позиция",
    "Количество",
    "Ед.",
    "Цена",
    "Сумма",
    "НДС",
    "Файл"
  ];
  const lines = [headers.map(csvEscape).join(";")];
  for (const doc of documents) {
    const positions = db.prepare("SELECT * FROM positions WHERE document_id = ?").all(doc.id);
    for (const item of positions) {
      lines.push(
        [
          doc.docDate,
          doc.docType,
          doc.docNumber,
          doc.supplier,
          doc.supplierInn,
          doc.status,
          item.title,
          item.quantity,
          item.unit,
          item.price,
          item.amount,
          item.vat,
          doc.originalName
        ]
          .map(csvEscape)
          .join(";")
      );
    }
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=\"docextract-positions.csv\"");
  res.send(`\ufeff${lines.join("\n")}`);
});

app.use((error, _req, res, _next) => {
  res.status(400).json({ error: error.message || "Ошибка запроса." });
});

app.listen(port, "127.0.0.1", () => {
  console.log(`DocExtract API запущен: http://127.0.0.1:${port}`);
});
