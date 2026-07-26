import PDFDocument from "pdfkit";
import sharp from "sharp";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const outputDir = path.join(rootDir, "demo-documents");

const fontCandidates = [
  "C:/Windows/Fonts/arial.ttf",
  "C:/Windows/Fonts/segoeui.ttf",
  "C:/Windows/Fonts/tahoma.ttf"
];
const fontPath = fontCandidates.find((item) => fs.existsSync(item));

await fsp.mkdir(outputDir, { recursive: true });

function money(value) {
  return Number(value).toLocaleString("ru-RU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function fakeInn(seed) {
  return `77${String(seed).padStart(10, "0")}`.slice(0, 12);
}

function writeLine(doc, label, value, y) {
  doc.fontSize(10).fillColor("#475569").text(label, 50, y, { width: 160 });
  doc.fillColor("#111827").text(value, 210, y, { width: 330 });
}

function drawTable(doc, rows, startY) {
  const columns = [50, 255, 320, 380, 455, 535];
  const headers = ["Наименование", "Кол-во", "Ед.", "Цена", "Сумма"];
  doc.lineWidth(0.5).strokeColor("#cbd5e1");
  doc.rect(50, startY, 485, 24).fillAndStroke("#f1f5f9", "#cbd5e1");
  doc.fillColor("#334155").fontSize(9);
  headers.forEach((header, index) => doc.text(header, columns[index] + 6, startY + 8, { width: columns[index + 1] - columns[index] - 8 }));
  let y = startY + 24;
  rows.forEach((row) => {
    doc.rect(50, y, 485, 30).stroke("#cbd5e1");
    doc.fillColor("#111827").fontSize(9);
    doc.text(row.title, columns[0] + 6, y + 8, { width: 195 });
    doc.text(String(row.quantity), columns[1] + 6, y + 8, { width: 56 });
    doc.text(row.unit, columns[2] + 6, y + 8, { width: 48 });
    doc.text(money(row.price), columns[3] + 6, y + 8, { width: 68 });
    doc.text(money(row.amount), columns[4] + 6, y + 8, { width: 72 });
    y += 30;
  });
  return y;
}

async function createPdf(fileName, data, options = {}) {
  const filePath = path.join(outputDir, fileName);
  const doc = new PDFDocument({ size: "A4", margin: 50 });
  const stream = fs.createWriteStream(filePath);
  doc.pipe(stream);
  if (fontPath) doc.font(fontPath);

  doc.fillColor("#0f172a").fontSize(20).text(data.title, 50, 46);
  doc.fillColor("#475569").fontSize(10).text("Демо-документ. Все реквизиты вымышлены.", 50, 74);
  doc.moveTo(50, 96).lineTo(535, 96).strokeColor("#cbd5e1").stroke();

  writeLine(doc, "Номер", data.number, 116);
  writeLine(doc, "Дата", data.date, 134);
  writeLine(doc, "Поставщик", data.supplier, 164);
  writeLine(doc, "ИНН поставщика", data.supplierInn, 182);
  writeLine(doc, "Покупатель", data.buyer, 212);
  writeLine(doc, "ИНН покупателя", data.buyerInn, 230);

  let y = drawTable(doc, data.positions, 270);
  const subtotal = data.positions.reduce((sum, item) => sum + item.amount, 0);
  const vat = options.wrongVat ? data.vat + 777 : data.vat;
  const total = options.wrongTotal ? subtotal + vat + 333 : subtotal + vat;
  y += 18;
  doc.fontSize(11).fillColor("#111827");
  doc.text(`Сумма без НДС: ${money(subtotal)} RUB`, 330, y, { width: 205, align: "right" });
  doc.text(`НДС: ${money(vat)} RUB`, 330, y + 18, { width: 205, align: "right" });
  doc.fontSize(13).text(`Итого к оплате: ${money(total)} RUB`, 330, y + 42, { width: 205, align: "right" });
  doc.fontSize(10).fillColor("#475569").text(`Назначение платежа: ${data.purpose}`, 50, y + 84, { width: 485 });

  if (options.secondPage) {
    doc.addPage();
    if (fontPath) doc.font(fontPath);
    doc.fillColor("#0f172a").fontSize(18).text("Приложение к документу", 50, 50);
    doc.fillColor("#475569").fontSize(10).text("Вторая страница нужна для проверки многостраничного PDF.", 50, 80);
    doc.fillColor("#111827").fontSize(11).text("Условия поставки: вымышленные. Срок оплаты: 5 рабочих дней.", 50, 120);
  }

  doc.end();
  await new Promise((resolve, reject) => {
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

function svgInvoice(data) {
  const rows = data.positions
    .map((item, index) => {
      const y = 410 + index * 42;
      return `
        <text x="70" y="${y}">${item.title}</text>
        <text x="530" y="${y}">${item.quantity}</text>
        <text x="620" y="${y}">${money(item.price)}</text>
        <text x="760" y="${y}">${money(item.amount)}</text>
      `;
    })
    .join("");
  const subtotal = data.positions.reduce((sum, item) => sum + item.amount, 0);
  const total = subtotal + data.vat;
  return `
    <svg width="980" height="1280" xmlns="http://www.w3.org/2000/svg">
      <rect width="980" height="1280" fill="#fbfaf7"/>
      <rect x="44" y="44" width="892" height="1192" rx="18" fill="#ffffff" stroke="#d8d1c6"/>
      <text x="70" y="105" font-family="Arial" font-size="34" font-weight="700" fill="#111827">${data.title}</text>
      <text x="70" y="145" font-family="Arial" font-size="18" fill="#64748b">Демо-документ. Все реквизиты вымышлены.</text>
      <text x="70" y="215" font-family="Arial" font-size="22" fill="#111827">Номер: ${data.number}</text>
      <text x="70" y="250" font-family="Arial" font-size="22" fill="#111827">Дата: ${data.date}</text>
      <text x="70" y="310" font-family="Arial" font-size="20" fill="#111827">Поставщик: ${data.supplier}</text>
      <text x="70" y="340" font-family="Arial" font-size="20" fill="#111827">ИНН: ${data.supplierInn}</text>
      <line x1="70" y1="380" x2="890" y2="380" stroke="#cbd5e1" stroke-width="2"/>
      ${rows}
      <line x1="70" y1="620" x2="890" y2="620" stroke="#cbd5e1" stroke-width="2"/>
      <text x="600" y="675" font-family="Arial" font-size="22" fill="#111827">Сумма без НДС: ${money(subtotal)}</text>
      <text x="600" y="715" font-family="Arial" font-size="22" fill="#111827">НДС: ${money(data.vat)}</text>
      <text x="600" y="765" font-family="Arial" font-size="28" font-weight="700" fill="#111827">Итого: ${money(total)} RUB</text>
    </svg>
  `;
}

async function createImage(fileName, data, bad = false) {
  const image = sharp(Buffer.from(svgInvoice(data)));
  const pipeline = bad
    ? image.rotate(-2, { background: "#f4efe6" }).blur(3.2).modulate({ brightness: 0.88, saturation: 0.35 }).jpeg({ quality: 45 })
    : image.png();
  await pipeline.toFile(path.join(outputDir, fileName));
}

const baseInvoice = {
  title: "Счёт на оплату",
  number: "INV-2026-014",
  date: "12.04.2026",
  supplier: "ООО Вымышленный Поставщик",
  supplierInn: fakeInn(1400000001),
  buyer: "ООО Учебный Покупатель",
  buyerInn: fakeInn(2400000002),
  vat: 11600,
  purpose: "Оплата оборудования по демо-заказу",
  positions: [
    { title: "Контроллер монтажный DX-10", quantity: 2, unit: "шт", price: 24000, amount: 48000 },
    { title: "Пусконаладочные работы", quantity: 1, unit: "усл", price: 10000, amount: 10000 }
  ]
};

const docs = [
  ["01_invoice_text_pdf.pdf", baseInvoice],
  ["02_invoice_second_pdf.pdf", { ...baseInvoice, number: "INV-2026-019", date: "18.04.2026", supplier: "ООО Северный Макет", supplierInn: fakeInn(1500000003) }],
  ["03_invoice_third_pdf.pdf", { ...baseInvoice, number: "INV-2026-023", date: "21.04.2026", supplier: "ООО Тестовые Детали", supplierInn: fakeInn(1600000004) }],
  ["04_act_installation.pdf", { ...baseInvoice, title: "Акт выполненных работ", number: "ACT-2026-007", purpose: "Монтаж и настройка оборудования", positions: [{ title: "Монтаж шкафа управления", quantity: 1, unit: "усл", price: 42000, amount: 42000 }] }],
  ["05_act_service.pdf", { ...baseInvoice, title: "Акт оказанных услуг", number: "ACT-2026-011", date: "25.04.2026", purpose: "Сервисное обслуживание", positions: [{ title: "Диагностика линии", quantity: 1, unit: "усл", price: 18000, amount: 18000 }] }],
  ["06_waybill.pdf", { ...baseInvoice, title: "Товарная накладная", number: "TORG-2026-004", positions: [{ title: "Датчик давления учебный", quantity: 8, unit: "шт", price: 3500, amount: 28000 }] }],
  ["07_duplicate_invoice.pdf", baseInvoice],
  ["08_wrong_sum_invoice.pdf", { ...baseInvoice, number: "INV-2026-030", date: "28.04.2026" }, { wrongTotal: true }],
  ["09_multipage_invoice.pdf", { ...baseInvoice, number: "INV-2026-041", date: "30.04.2026" }, { secondPage: true }]
];

for (const [fileName, data, options] of docs) {
  await createPdf(fileName, data, options || {});
}

await createImage("10_invoice_photo.png", { ...baseInvoice, number: "INV-2026-052", date: "02.05.2026" });
await createImage("11_bad_scan.jpg", { ...baseInvoice, number: "INV-2026-099", date: "04.05.2026" }, true);

console.log(`Демо-документы созданы: ${outputDir}`);
