import {
  AlertTriangle,
  Building2,
  CalendarDays,
  Check,
  CopyCheck,
  Database,
  Download,
  Eye,
  FileText,
  Filter,
  Loader2,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  Upload
} from "lucide-react";
import { ChangeEvent, DragEvent, FormEvent, useEffect, useMemo, useState } from "react";

type Confidence = "green" | "yellow" | "red";

type Position = {
  id: string;
  title: string;
  quantity: string;
  unit: string;
  price: string;
  amount: string;
  vat: string;
  article: string;
};

type EventItem = {
  id: string;
  type: string;
  message: string;
  meta?: Record<string, string | number | boolean | null>;
  createdAt: string;
};

type DocumentItem = {
  id: string;
  originalName: string;
  mimeType: string;
  size: number;
  status: string;
  docType: string;
  docNumber: string;
  docDate: string;
  supplier: string;
  supplierInn: string;
  supplierKpp: string;
  buyer: string;
  buyerInn: string;
  subtotal: string;
  vat: string;
  total: string;
  currency: string;
  paymentPurpose: string;
  confidence: Record<string, Confidence>;
  warnings: string[];
  rawText: string;
  comment: string;
  uploadedBy: string;
  verifiedBy: string;
  verifiedAt: string;
  sheetsStatus: string;
  sheetsError: string;
  createdAt: string;
  updatedAt: string;
  positions?: Position[];
  events?: EventItem[];
};

type Filters = {
  search: string;
  supplier: string;
  dateFrom: string;
  dateTo: string;
  status: string;
  type: string;
  onlyWarnings: boolean;
  onlyDuplicates: boolean;
};

const emptyFilters: Filters = {
  search: "",
  supplier: "",
  dateFrom: "",
  dateTo: "",
  status: "",
  type: "",
  onlyWarnings: false,
  onlyDuplicates: false
};

const statuses = ["новый", "обрабатывается", "распознан", "требует проверки", "проверен", "дубль", "ошибка", "архив"];
const documentTypes = ["Счёт", "Счёт-фактура", "Акт", "Накладная", "УПД", "Чек"];

const fieldLabels: Array<[keyof DocumentItem, string]> = [
  ["docType", "Тип"],
  ["docNumber", "Номер"],
  ["docDate", "Дата"],
  ["supplier", "Поставщик / исполнитель"],
  ["supplierInn", "ИНН поставщика"],
  ["supplierKpp", "КПП"],
  ["buyer", "Покупатель / заказчик"],
  ["buyerInn", "ИНН покупателя"],
  ["subtotal", "Сумма без НДС"],
  ["vat", "НДС"],
  ["total", "Сумма с НДС"],
  ["currency", "Валюта"],
  ["paymentPurpose", "Назначение"]
];

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    headers: options?.body instanceof FormData ? undefined : { "Content-Type": "application/json" },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || "Запрос не выполнен.");
  }
  return data as T;
}

function formatDate(value: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatBytes(size: number) {
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} КБ`;
  return `${(size / 1024 / 1024).toFixed(1)} МБ`;
}

function filtersToParams(filters: Filters) {
  const params = new URLSearchParams();
  if (filters.search) params.set("search", filters.search);
  if (filters.supplier) params.set("supplier", filters.supplier);
  if (filters.dateFrom) params.set("dateFrom", filters.dateFrom);
  if (filters.dateTo) params.set("dateTo", filters.dateTo);
  if (filters.status) params.set("status", filters.status);
  if (filters.type) params.set("type", filters.type);
  if (filters.onlyWarnings) params.set("onlyWarnings", "true");
  if (filters.onlyDuplicates) params.set("onlyDuplicates", "true");
  return params;
}

function statusClass(status: string) {
  if (status === "проверен") return "status status-ok";
  if (status === "ошибка") return "status status-error";
  if (status === "дубль" || status === "требует проверки") return "status status-warn";
  if (status === "обрабатывается") return "status status-work";
  return "status";
}

function confidenceClass(value?: Confidence) {
  if (value === "green") return "confidence confidence-green";
  if (value === "red") return "confidence confidence-red";
  return "confidence confidence-yellow";
}

function cleanEditableDocument(document: DocumentItem) {
  const result: Record<string, string> = {};
  for (const [key] of fieldLabels) {
    result[key] = String(document[key] || "");
  }
  result.status = document.status;
  result.comment = document.comment || "";
  return result;
}

function getReadSource(document: DocumentItem) {
  const event = document.events?.find((item) => item.type === "ocr_finished" || item.type === "text_extracted");
  const wasPreprocessed = document.events?.some((item) => item.type === "image_preprocessed");
  if (!event) return "";
  if (event.type === "ocr_finished") {
    return wasPreprocessed ? "Источник чтения: улучшенная картинка + Tesseract." : "Источник чтения: Tesseract.";
  }
  return "Источник чтения: текстовый слой PDF.";
}

function getAiState(document: DocumentItem) {
  const source = getReadSource(document);
  if (document.status === "обрабатывается") {
    return {
      kind: "work",
      title: "Идёт разбор документа",
      text: "Сначала картинка улучшается и читается через Tesseract, затем GLM раскладывает данные по полям.",
      error: ""
    };
  }

  const aiEvent = document.events?.find((event) => event.type === "ai_finished" || event.type === "ai_fallback");
  if (!aiEvent) {
    return {
      kind: "idle",
      title: "GLM ещё не запускалась",
      text: source || "Документ пока не проходил разбор через OpenRouter.",
      error: ""
    };
  }

  const model = typeof aiEvent.meta?.model === "string" ? aiEvent.meta.model : "z-ai/glm-4.5-air:free";
  if (aiEvent.type === "ai_finished") {
    return {
      kind: "ok",
      title: "GLM OpenRouter сработала",
      text: `${source ? `${source} ` : ""}Поля разобраны моделью ${model}. Предупреждения ниже относятся к проверкам сумм, дат и полноты данных.`,
      error: ""
    };
  }

  return {
    kind: "warn",
    title: "GLM не разобрала документ",
    text: `${source ? `${source} ` : ""}Включён запасной разбор по простым правилам. Его результат нужно проверить вручную.`,
    error: typeof aiEvent.meta?.error === "string" ? aiEvent.meta.error : ""
  };
}

function LoginScreen({ onLogin }: { onLogin: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      await requestJson("/api/login", { method: "POST", body: JSON.stringify({ password }) });
      onLogin();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось войти.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="login-page">
      <form className="login-panel" onSubmit={submit}>
        <div className="login-mark">
          <ShieldCheck size={28} />
        </div>
        <h1>DocExtract</h1>
        <p>Локальный вход для разбора документов.</p>
        <label>
          Пароль
          <input value={password} onChange={(event) => setPassword(event.target.value)} type="password" autoFocus />
        </label>
        {error && <div className="inline-error">{error}</div>}
        <button className="primary-button" type="submit" disabled={loading}>
          {loading ? <Loader2 className="spin" size={18} /> : <Lock size={18} />}
          Войти
        </button>
      </form>
    </main>
  );
}

function UploadPanel({ onUploaded }: { onUploaded: () => void }) {
  const [drag, setDrag] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    const formData = new FormData();
    list.forEach((file) => formData.append("files", file));
    setLoading(true);
    setMessage("");
    try {
      await requestJson("/api/documents", { method: "POST", body: formData });
      setMessage(`Загружено файлов: ${list.length}`);
      onUploaded();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Файл не загружен.");
    } finally {
      setLoading(false);
      setDrag(false);
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    uploadFiles(event.dataTransfer.files);
  }

  function onPick(event: ChangeEvent<HTMLInputElement>) {
    if (event.target.files) uploadFiles(event.target.files);
    event.target.value = "";
  }

  return (
    <section
      className={`upload-panel ${drag ? "is-drag" : ""}`}
      onDragOver={(event) => {
        event.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={onDrop}
    >
      <div>
        <Upload size={24} />
        <h2>Загрузка документов</h2>
        <p>PDF, JPG, PNG, WEBP. Можно выбрать несколько файлов.</p>
      </div>
      <label className="file-button">
        {loading ? <Loader2 className="spin" size={18} /> : <Plus size={18} />}
        Выбрать файлы
        <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp" onChange={onPick} />
      </label>
      {message && <span className="upload-message">{message}</span>}
    </section>
  );
}

function FilterBar({ filters, setFilters, onRefresh }: { filters: Filters; setFilters: (filters: Filters) => void; onRefresh: () => void }) {
  return (
    <div className="filter-bar">
      <label className="search-box">
        <Search size={17} />
        <input
          value={filters.search}
          onChange={(event) => setFilters({ ...filters, search: event.target.value })}
          placeholder="Номер, поставщик, ИНН, сумма, файл"
        />
      </label>
      <label className="filter-input">
        <Building2 size={16} />
        <input
          value={filters.supplier}
          onChange={(event) => setFilters({ ...filters, supplier: event.target.value })}
          placeholder="Поставщик"
        />
      </label>
      <label className="filter-date">
        <CalendarDays size={16} />
        <input
          value={filters.dateFrom}
          onChange={(event) => setFilters({ ...filters, dateFrom: event.target.value })}
          type="date"
          aria-label="Дата документа от"
          title="Дата документа от"
        />
      </label>
      <label className="filter-date">
        <CalendarDays size={16} />
        <input
          value={filters.dateTo}
          onChange={(event) => setFilters({ ...filters, dateTo: event.target.value })}
          type="date"
          aria-label="Дата документа до"
          title="Дата документа до"
        />
      </label>
      <select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}>
        <option value="">Все статусы</option>
        {statuses.map((status) => (
          <option key={status}>{status}</option>
        ))}
      </select>
      <select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}>
        <option value="">Все типы</option>
        {documentTypes.map((type) => (
          <option key={type}>{type}</option>
        ))}
      </select>
      <button className={filters.onlyWarnings ? "toggle active" : "toggle"} onClick={() => setFilters({ ...filters, onlyWarnings: !filters.onlyWarnings })}>
        <AlertTriangle size={16} />
        Ошибки
      </button>
      <button className={filters.onlyDuplicates ? "toggle active" : "toggle"} onClick={() => setFilters({ ...filters, onlyDuplicates: !filters.onlyDuplicates })}>
        <CopyCheck size={16} />
        Дубли
      </button>
      <button className="icon-button" onClick={onRefresh} aria-label="Обновить">
        <RefreshCw size={17} />
      </button>
    </div>
  );
}

function DocumentsTable({
  documents,
  selectedId,
  onSelect,
  onDelete,
  exportUrl,
  exportPositionsUrl
}: {
  documents: DocumentItem[];
  selectedId?: string;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  exportUrl: string;
  exportPositionsUrl: string;
}) {
  return (
    <section className="list-plane">
      <div className="section-title">
        <div>
          <h2>Документы</h2>
          <p>{documents.length} в списке</p>
        </div>
        <div className="section-actions">
          <a className="secondary-button" href={exportUrl}>
            <Download size={17} />
            CSV
          </a>
          <a className="secondary-button" href={exportPositionsUrl}>
            <Download size={17} />
            Позиции
          </a>
        </div>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Файл</th>
              <th>Тип</th>
              <th>Номер</th>
              <th>Дата</th>
              <th>Поставщик</th>
              <th>Сумма</th>
              <th>Статус</th>
            </tr>
          </thead>
          <tbody>
            {documents.map((doc) => (
              <tr key={doc.id} className={selectedId === doc.id ? "selected" : ""} onClick={() => onSelect(doc.id)}>
                <td>
                  <div className="file-cell">
                    <FileText size={18} />
                    <div>
                      <strong>{doc.originalName}</strong>
                      <span>{formatDate(doc.createdAt)} · {formatBytes(doc.size)}</span>
                    </div>
                  </div>
                </td>
                <td>{doc.docType || "—"}</td>
                <td>{doc.docNumber || "—"}</td>
                <td>{doc.docDate || "—"}</td>
                <td>{doc.supplier || "—"}</td>
                <td>{doc.total || "—"}</td>
                <td>
                  <div className="status-cell">
                    <span className={statusClass(doc.status)}>{doc.status}</span>
                    {doc.warnings.length > 0 && <span className="warn-dot">{doc.warnings.length}</span>}
                    <button
                      className="row-delete-button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onDelete(doc.id);
                      }}
                      aria-label="Удалить документ"
                      title="Удалить документ"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Preview({ document }: { document: DocumentItem }) {
  const fileUrl = `/api/documents/${document.id}/file`;
  return (
    <div className="preview-box">
      <div className="preview-head">
        <span><Eye size={16} /> Просмотр</span>
        <a href={fileUrl} target="_blank" rel="noreferrer">Открыть</a>
      </div>
      {document.mimeType === "application/pdf" ? (
        <iframe className="pdf-frame" src={fileUrl} title={document.originalName} />
      ) : (
        <img src={fileUrl} alt={document.originalName} />
      )}
    </div>
  );
}

function FieldInput({
  field,
  label,
  value,
  confidence,
  onChange
}: {
  field: keyof DocumentItem;
  label: string;
  value: string;
  confidence?: Confidence;
  onChange: (field: keyof DocumentItem, value: string) => void;
}) {
  const isSelect = field === "docType";
  return (
    <label className="field">
      <span>
        <i className={confidenceClass(confidence)} />
        {label}
      </span>
      {isSelect ? (
        <select value={value} onChange={(event) => onChange(field, event.target.value)}>
          <option value="">Не определён</option>
          {documentTypes.map((type) => (
            <option key={type}>{type}</option>
          ))}
        </select>
      ) : (
        <input value={value} onChange={(event) => onChange(field, event.target.value)} />
      )}
    </label>
  );
}

function PositionsEditor({
  positions,
  setPositions
}: {
  positions: Position[];
  setPositions: (positions: Position[]) => void;
}) {
  function update(index: number, key: keyof Position, value: string) {
    setPositions(positions.map((item, itemIndex) => (itemIndex === index ? { ...item, [key]: value } : item)));
  }

  function add() {
    setPositions([
      ...positions,
      { id: crypto.randomUUID(), title: "", quantity: "", unit: "", price: "", amount: "", vat: "", article: "" }
    ]);
  }

  function remove(index: number) {
    setPositions(positions.filter((_, itemIndex) => itemIndex !== index));
  }

  return (
    <section className="positions">
      <div className="subhead">
        <h3>Позиции</h3>
        <button className="mini-button" onClick={add}>
          <Plus size={15} />
          Добавить
        </button>
      </div>
      {positions.length === 0 ? (
        <div className="empty-note">Позиции не найдены. Можно добавить вручную.</div>
      ) : (
        <div className="positions-list">
          {positions.map((item, index) => (
            <div className="position-row" key={item.id || index}>
              <input className="wide" placeholder="Название" value={item.title} onChange={(event) => update(index, "title", event.target.value)} />
              <input placeholder="Кол-во" value={item.quantity} onChange={(event) => update(index, "quantity", event.target.value)} />
              <input placeholder="Ед." value={item.unit} onChange={(event) => update(index, "unit", event.target.value)} />
              <input placeholder="Цена" value={item.price} onChange={(event) => update(index, "price", event.target.value)} />
              <input placeholder="Сумма" value={item.amount} onChange={(event) => update(index, "amount", event.target.value)} />
              <button className="icon-button danger" onClick={() => remove(index)} aria-label="Удалить позицию">
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function AiStatusPanel({
  document,
  saving,
  processing,
  onRetry
}: {
  document: DocumentItem;
  saving: string;
  processing: boolean;
  onRetry: () => void;
}) {
  const state = getAiState(document);
  const isGood = state.kind === "ok";
  const isWorking = state.kind === "work";

  return (
    <section className={`ai-status ai-status-${state.kind}`}>
      <div className="ai-status-main">
        <div className="ai-status-icon">
          {isGood ? <Check size={18} /> : isWorking ? <Loader2 className="spin" size={18} /> : <AlertTriangle size={18} />}
        </div>
        <div>
          <h3>{state.title}</h3>
          <p>{state.text}</p>
          {state.error && <small>Причина: {state.error}</small>}
        </div>
      </div>
      <button className="secondary-button" onClick={onRetry} disabled={!!saving || processing}>
        {saving === "reprocess" ? <Loader2 className="spin" size={17} /> : <RefreshCw size={17} />}
        Повторить разбор
      </button>
    </section>
  );
}

function DocumentDetail({
  document,
  onChanged
}: {
  document?: DocumentItem;
  onChanged: (document?: DocumentItem) => void;
}) {
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [positions, setPositions] = useState<Position[]>([]);
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!document) return;
    setDraft(cleanEditableDocument(document));
    setPositions(document.positions || []);
    setError("");
  }, [document]);

  async function refresh() {
    if (!document) return;
    const data = await requestJson<{ document: DocumentItem }>(`/api/documents/${document.id}`);
    onChanged(data.document);
  }

  async function runAction(action: string, callback: () => Promise<{ document?: DocumentItem } | { ok: boolean }>) {
    setSaving(action);
    setError("");
    try {
      const result = await callback();
      if ("document" in result) onChanged(result.document);
      else await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Действие не выполнено.");
    } finally {
      setSaving("");
    }
  }

  async function deleteCurrent() {
    if (!document) return;
    const approved = window.confirm("Удалить документ из списка и локального хранилища?");
    if (!approved) return;
    setSaving("delete");
    setError("");
    try {
      await requestJson(`/api/documents/${document.id}`, { method: "DELETE" });
      onChanged(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Документ не удалён.");
    } finally {
      setSaving("");
    }
  }

  async function saveCurrent() {
    if (!document) return;
    if (document.status === "проверен") {
      const approved = window.confirm("Документ уже подтверждён. Сохранить изменения?");
      if (!approved) return;
    }
    await runAction("save", () =>
      requestJson(`/api/documents/${document.id}`, {
        method: "PATCH",
        body: JSON.stringify({ document: draft, positions })
      })
    );
  }

  if (!document) {
    return (
      <aside className="review-plane empty-review">
        <Database size={40} />
        <h2>Выберите документ</h2>
        <p>Карточка проверки откроется здесь.</p>
      </aside>
    );
  }

  const processing = document.status === "обрабатывается";

  return (
    <aside className="review-plane">
      <div className="review-head">
        <div>
          <h2>{document.docNumber || document.originalName}</h2>
          <p>{document.originalName} · {formatBytes(document.size)}</p>
        </div>
        <span className={statusClass(document.status)}>{document.status}</span>
      </div>

      <Preview document={document} />

      <AiStatusPanel
        document={document}
        saving={saving}
        processing={processing}
        onRetry={() => runAction("reprocess", () => requestJson(`/api/documents/${document.id}/reprocess`, { method: "POST" }))}
      />

      {document.warnings.length > 0 && (
        <section className="warnings">
          {document.warnings.map((warning, index) => (
            <div key={`${warning}-${index}`}>
              <AlertTriangle size={16} />
              {warning}
            </div>
          ))}
        </section>
      )}

      {error && <div className="inline-error">{error}</div>}

      <section className="form-grid">
        {fieldLabels.map(([field, label]) => (
          <FieldInput
            key={field}
            field={field}
            label={label}
            value={draft[field] || ""}
            confidence={document.confidence?.[field]}
            onChange={(key, value) => setDraft({ ...draft, [key]: value })}
          />
        ))}
        <label className="field wide-field">
          <span>Комментарий</span>
          <textarea value={draft.comment || ""} onChange={(event) => setDraft({ ...draft, comment: event.target.value })} />
        </label>
        <label className="field">
          <span>Статус</span>
          <select value={draft.status || document.status} onChange={(event) => setDraft({ ...draft, status: event.target.value })}>
            {statuses.map((status) => (
              <option key={status}>{status}</option>
            ))}
          </select>
        </label>
      </section>

      <PositionsEditor positions={positions} setPositions={setPositions} />

      <div className="action-row">
        <button
          className="primary-button"
          onClick={saveCurrent}
          disabled={!!saving || processing}
        >
          {saving === "save" ? <Loader2 className="spin" size={17} /> : <Save size={17} />}
          Сохранить
        </button>
        <button
          className="success-button"
          onClick={() => runAction("confirm", () => requestJson(`/api/documents/${document.id}/confirm`, { method: "POST" }))}
          disabled={!!saving || processing}
        >
          {saving === "confirm" ? <Loader2 className="spin" size={17} /> : <Check size={17} />}
          Подтвердить
        </button>
        <button
          className="secondary-button"
          onClick={() => runAction("duplicate", () => requestJson(`/api/documents/${document.id}/mark-duplicate`, { method: "POST" }))}
          disabled={!!saving}
        >
          <CopyCheck size={17} />
          Дубль
        </button>
        <button
          className="secondary-button"
          onClick={() => runAction("sheets", () => requestJson(`/api/documents/${document.id}/send-sheets`, { method: "POST" }))}
          disabled={!!saving || processing}
        >
          {saving === "sheets" ? <Loader2 className="spin" size={17} /> : <Send size={17} />}
          В таблицу
        </button>
        <button
          className="secondary-button"
          onClick={() => runAction("reprocess", () => requestJson(`/api/documents/${document.id}/reprocess`, { method: "POST" }))}
          disabled={!!saving || processing}
        >
          {saving === "reprocess" ? <Loader2 className="spin" size={17} /> : <RefreshCw size={17} />}
          Повторить разбор
        </button>
        <button className="danger-button" onClick={deleteCurrent} disabled={!!saving}>
          {saving === "delete" ? <Loader2 className="spin" size={17} /> : <Trash2 size={17} />}
          Удалить
        </button>
      </div>

      <section className="raw-text">
        <details>
          <summary>Распознанный текст</summary>
          <pre>{document.rawText || "Текст пока не сохранён."}</pre>
        </details>
      </section>

      <section className="history">
        <div className="subhead">
          <h3>История</h3>
          <span>{document.sheetsStatus === "sent" ? "Google Sheets: отправлено" : `Google Sheets: ${document.sheetsStatus}`}</span>
        </div>
        {(document.events || []).map((event) => (
          <div className="event-row" key={event.id}>
            <span>{formatDate(event.createdAt)}</span>
            <p>{event.message}</p>
          </div>
        ))}
      </section>
    </aside>
  );
}

export function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [selected, setSelected] = useState<DocumentItem | undefined>();
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [loading, setLoading] = useState(false);

  async function loadDocuments(nextFilters = filters) {
    setLoading(true);
    const params = filtersToParams(nextFilters);
    try {
      const data = await requestJson<{ documents: DocumentItem[] }>(`/api/documents?${params.toString()}`);
      setDocuments(data.documents);
      if (selected) {
        const stillVisible = data.documents.find((doc) => doc.id === selected.id);
        if (stillVisible) {
          try {
            const detail = await requestJson<{ document: DocumentItem }>(`/api/documents/${selected.id}`);
            setSelected(detail.document);
          } catch {
            setSelected(undefined);
          }
        } else {
          setSelected(undefined);
        }
      }
    } finally {
      setLoading(false);
    }
  }

  async function selectDocument(id: string) {
    const data = await requestJson<{ document: DocumentItem }>(`/api/documents/${id}`);
    setSelected(data.document);
  }

  async function logout() {
    await requestJson("/api/logout", { method: "POST" });
    setAuthenticated(false);
    setDocuments([]);
    setSelected(undefined);
  }

  async function deleteDocument(id: string) {
    const approved = window.confirm("Удалить документ из списка и локального хранилища?");
    if (!approved) return;
    await requestJson(`/api/documents/${id}`, { method: "DELETE" });
    if (selected?.id === id) setSelected(undefined);
    await loadDocuments();
  }

  useEffect(() => {
    requestJson<{ authenticated: boolean }>("/api/session")
      .then((data) => setAuthenticated(data.authenticated))
      .catch(() => setAuthenticated(false));
  }, []);

  useEffect(() => {
    if (authenticated) loadDocuments();
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated) return;
    const handle = window.setTimeout(() => loadDocuments(filters), 250);
    return () => window.clearTimeout(handle);
  }, [filters]);

  useEffect(() => {
    if (!authenticated) return;
    const hasProcessing = documents.some((doc) => doc.status === "обрабатывается") || selected?.status === "обрабатывается";
    if (!hasProcessing) return;
    const handle = window.setInterval(() => loadDocuments(), 2500);
    return () => window.clearInterval(handle);
  }, [authenticated, documents, selected]);

  const stats = useMemo(() => {
    return {
      total: documents.length,
      ready: documents.filter((doc) => doc.status === "проверен").length,
      review: documents.filter((doc) => doc.status === "требует проверки" || doc.status === "ошибка").length,
      duplicates: documents.filter((doc) => doc.status === "дубль" || doc.warnings.some((warning) => warning.toLowerCase().includes("похож"))).length
    };
  }, [documents]);

  const exportUrl = useMemo(() => {
    const params = filtersToParams(filters);
    const query = params.toString();
    return query ? `/api/export.csv?${query}` : "/api/export.csv";
  }, [filters]);

  const exportPositionsUrl = useMemo(() => {
    const params = filtersToParams(filters);
    const query = params.toString();
    return query ? `/api/export-positions.csv?${query}` : "/api/export-positions.csv";
  }, [filters]);

  if (authenticated === null) {
    return (
      <main className="loading-page">
        <Loader2 className="spin" size={28} />
      </main>
    );
  }

  if (!authenticated) {
    return <LoginScreen onLogin={() => setAuthenticated(true)} />;
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <FileText size={24} />
          </div>
          <div>
            <h1>DocExtract</h1>
            <p>Разбор документов</p>
          </div>
        </div>
        <div className="top-actions">
          <span className="sync-state">{loading ? "Обновление..." : "Локальный режим"}</span>
          <button className="secondary-button" onClick={logout}>
            <LogOut size={17} />
            Выйти
          </button>
        </div>
      </header>

      <section className="stats-strip">
        <div><strong>{stats.total}</strong><span>Всего</span></div>
        <div><strong>{stats.ready}</strong><span>Проверено</span></div>
        <div><strong>{stats.review}</strong><span>Проверить</span></div>
        <div><strong>{stats.duplicates}</strong><span>Дубли</span></div>
      </section>

      <div className="workspace">
        <section className="main-plane">
          <UploadPanel onUploaded={() => loadDocuments()} />
          <div className="filter-title">
            <Filter size={18} />
            <span>Отбор и поиск</span>
          </div>
          <FilterBar filters={filters} setFilters={setFilters} onRefresh={() => loadDocuments()} />
          <DocumentsTable
            documents={documents}
            selectedId={selected?.id}
            onSelect={selectDocument}
            onDelete={deleteDocument}
            exportUrl={exportUrl}
            exportPositionsUrl={exportPositionsUrl}
          />
        </section>
        <DocumentDetail
          document={selected}
          onChanged={(document) => {
            setSelected(document);
            loadDocuments();
          }}
        />
      </div>
    </main>
  );
}
