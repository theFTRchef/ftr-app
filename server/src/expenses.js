/**
 * Business expenses with receipt photos, for Chef's tax records.
 *
 * Chef's Kitchen > Expenses: take a photo of a receipt (or pick one), type
 * the store, date, amount and category, save. Chef only (admin sign-in).
 *
 * Where things live:
 *   data/expenses.json                    the records (the real copy)
 *   data/receipts/<YYYY-MM>/<id>.jpg      the photos (never served publicly)
 *   Google Sheet tab "Expenses"           mirror of the records (rewritten on change)
 *   Google Drive folder RECEIPTS_DRIVE_FOLDER_ID / <YYYY-MM>/   copy of each photo
 *
 * Drive is optional: with RECEIPTS_DRIVE_FOLDER_ID unset, or if an upload
 * fails, the photo stays on the server and Chef's Kitchen shows "Not in
 * Drive yet" with a Retry button.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const store = require("./jsonFile");
const tabSync = require("./tabSync");

const FILE = "expenses.json";
const DATA_DIR = process.env.FTR_DATA_DIR || path.join(__dirname, "..", "data");
const PHOTO_DIR = path.join(DATA_DIR, "receipts");
const MAX_PHOTO = 6 * 1024 * 1024;

/**
 * Categories, grouped roughly the way an IRS Schedule C reads. This grouping
 * is FTR's own working list, not official tax advice: Chef's accountant can
 * map them to the return. The id is stored; the label can change.
 */
const CATEGORIES = [
  ["ingredients", "Food ingredients & groceries"],
  ["packaging", "Packaging & disposables"],
  ["supplies", "Kitchen supplies"],
  ["equipment", "Kitchen equipment & tools"],
  ["vehicle", "Fuel, parking & tolls"],
  ["advertising", "Advertising & printing"],
  ["software", "Software, apps & subscriptions"],
  ["phone", "Phone & internet"],
  ["licenses", "Licenses, permits & insurance"],
  ["fees", "Bank & payment fees"],
  ["professional", "Professional services (accountant, legal)"],
  ["rent", "Rent & utilities"],
  ["meals", "Business meals"],
  ["other", "Other"]
];
const CAT_IDS = new Set(CATEGORIES.map(([id]) => id));
const PAID_WITH = ["Card", "Cash", "Zelle", "Check", "Other"];

function all() {
  return store.read(FILE, []) || [];
}
function save(list) {
  store.write(FILE, list);
  syncSheet();
}

function cents(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}
function clean(s, n) {
  return String(s == null ? "" : s).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
}
function money(v, field) {
  if (v === "" || v == null) return null;
  const str = String(v).replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(str) || Number(str) > 100000) throw new Error(`Enter the ${field} as a number, e.g. 42.50.`);
  return cents(str);
}

/** Validate what Chef typed. */
function fields(b, prev = {}) {
  const date = b.date !== undefined ? String(b.date) : prev.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) throw new Error("Pick the receipt date.");
  const vendor = b.vendor !== undefined ? clean(b.vendor, 120) : prev.vendor;
  if (!vendor) throw new Error("Enter the store or vendor.");
  const amount = b.amount !== undefined ? money(b.amount, "total") : prev.amount;
  if (amount == null || amount <= 0) throw new Error("Enter the receipt total.");
  const tax = b.tax !== undefined ? money(b.tax, "sales tax") : prev.tax;
  if (tax != null && tax > amount) throw new Error("The sales tax can't be more than the total.");
  const category = b.category !== undefined ? String(b.category) : prev.category;
  if (!CAT_IDS.has(category)) throw new Error("Pick a category.");
  const paidWith = b.paidWith !== undefined ? (PAID_WITH.includes(b.paidWith) ? b.paidWith : "Other") : prev.paidWith || "Card";
  const note = b.note !== undefined ? clean(b.note, 500) : prev.note || "";
  return { date, vendor, amount, tax: tax == null ? null : tax, category, paidWith, note };
}

/** A photo sent as a data: URL (the page shrinks it to a JPEG first). JPEG or PNG only. */
function decodePhoto(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m) throw new Error("Add a photo of the receipt (JPEG or PNG).");
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > MAX_PHOTO) throw new Error("That photo is too large. Try again; it's shrunk before upload.");
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (!(isJpeg || isPng)) throw new Error("That file isn't a JPEG or PNG photo.");
  return { buf, type: isJpeg ? "image/jpeg" : "image/png", ext: isJpeg ? "jpg" : "png" };
}

function photoPath(e) {
  // Only ids and months made here end up in a path (no user text).
  if (!/^[a-f0-9]{16}$/.test(e.id) || !/^\d{4}-\d{2}$/.test(e.photo.month) || !/^(jpg|png)$/.test(e.photo.ext)) throw new Error("Bad receipt record.");
  return path.join(PHOTO_DIR, e.photo.month, `${e.id}.${e.photo.ext}`);
}

function add(b) {
  const f = fields(b);
  const p = decodePhoto(b.photo);
  const id = crypto.randomBytes(8).toString("hex");
  const e = { id, ...f, photo: { month: f.date.slice(0, 7), ext: p.ext, type: p.type, bytes: p.buf.length }, createdAt: new Date().toISOString(), drive: null };
  const file = photoPath(e);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, p.buf, { mode: 0o600 });
  const list = all();
  list.push(e);
  save(list);
  copyToDrive(id);
  return e;
}

function update(id, b) {
  const list = all();
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) throw new Error("That receipt isn't there any more.");
  list[i] = { ...list[i], ...fields(b, list[i]), updatedAt: new Date().toISOString() };
  save(list);
  return list[i];
}

function remove(id) {
  const list = all();
  const e = list.find((x) => x.id === id);
  if (!e) return false;
  try { fs.unlinkSync(photoPath(e)); } catch (err) { /* already gone */ }
  save(list.filter((x) => x.id !== id));
  return true; // The Drive copy is left in place: Chef deletes it in Drive if wanted.
}

function photo(id) {
  const e = all().find((x) => x.id === id);
  if (!e) return null;
  try {
    return { buf: fs.readFileSync(photoPath(e)), type: e.photo.type };
  } catch (err) {
    return null;
  }
}

/** Totals for one year, by category and by month (for the summary and tax time). */
function summary(year) {
  const list = all().filter((e) => !year || e.date.startsWith(String(year)));
  const byCat = {};
  const byMonth = {};
  let total = 0, tax = 0;
  for (const e of list) {
    byCat[e.category] = cents((byCat[e.category] || 0) + e.amount);
    const m = e.date.slice(0, 7);
    byMonth[m] = cents((byMonth[m] || 0) + e.amount);
    total += e.amount;
    tax += e.tax || 0;
  }
  return { count: list.length, total: cents(total), salesTaxPaid: cents(tax), byCategory: byCat, byMonth };
}

const label = (id) => (CATEGORIES.find(([c]) => c === id) || [id, id])[1];

// ---------------------------------------------------------------- Google Sheet "Expenses" tab

function syncSheet() {
  tabSync.schedule("Expenses", () => ({
    header: ["Date", "Store / vendor", "Category", "Total", "Sales tax paid", "Paid with", "Note", "Receipt in Drive", "Added"],
    rows: all()
      .slice()
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((e) => [e.date, e.vendor, label(e.category), e.amount, e.tax == null ? "" : e.tax, e.paidWith, e.note, (e.drive && e.drive.link) || "", e.createdAt.slice(0, 10)])
  }));
}

// ---------------------------------------------------------------- Google Drive copy

let driveAuth = null;
async function driveToken() {
  if (!driveAuth) {
    const { google } = require("googleapis");
    const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH;
    driveAuth = new google.auth.GoogleAuth({
      ...(keyFile && fs.existsSync(keyFile) ? { keyFile } : {}),
      // The service account only sees folders Chef shares with it.
      scopes: ["https://www.googleapis.com/auth/drive"]
    });
  }
  const t = await driveAuth.getAccessToken();
  return typeof t === "string" ? t : t && t.token;
}

async function driveCall(method, url, body, headers = {}) {
  const res = await fetch(url, { method, headers: { Authorization: `Bearer ${await driveToken()}`, ...headers }, body });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error.message; } catch (e) { /* plain text */ }
    throw new Error(`Drive ${res.status}: ${String(msg).slice(0, 160)}`);
  }
  return text ? JSON.parse(text) : {};
}

/** The month folder ("2026-12") inside the receipts folder, made if missing. */
async function monthFolder(root, month) {
  const q = encodeURIComponent(`'${root}' in parents and name = '${month}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const found = await driveCall("GET", `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`);
  if (found.files && found.files[0]) return found.files[0].id;
  const made = await driveCall(
    "POST",
    "https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id",
    JSON.stringify({ name: month, mimeType: "application/vnd.google-apps.folder", parents: [root] }),
    { "Content-Type": "application/json" }
  );
  return made.id;
}

/** Copy one receipt photo to Drive; records the link or the reason it failed. */
async function copyToDrive(id) {
  const root = (process.env.RECEIPTS_DRIVE_FOLDER_ID || "").trim();
  const setDrive = (drive) => {
    const list = all();
    const e = list.find((x) => x.id === id);
    if (!e) return;
    e.drive = drive;
    save(list);
  };
  if (!/^[A-Za-z0-9_-]{10,}$/.test(root)) return setDrive({ error: "Drive folder not set up yet", at: new Date().toISOString() });
  const e = all().find((x) => x.id === id);
  if (!e) return;
  try {
    const p = photo(id);
    if (!p) throw new Error("Photo missing on the server");
    const folder = await monthFolder(root, e.photo.month);
    const safeVendor = e.vendor.replace(/[^A-Za-z0-9 &._-]/g, "").trim().slice(0, 40) || "receipt";
    const name = `${e.date} ${safeVendor} $${e.amount.toFixed(2)}.${e.photo.ext}`;
    const boundary = "ftr" + crypto.randomBytes(8).toString("hex");
    const meta = JSON.stringify({ name, parents: [folder], description: `FTR expense ${e.id}` });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${p.type}\r\n\r\n`),
      p.buf,
      Buffer.from(`\r\n--${boundary}--`)
    ]);
    const made = await driveCall("POST", "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink", body, {
      "Content-Type": `multipart/related; boundary=${boundary}`
    });
    setDrive({ id: made.id, link: made.webViewLink || `https://drive.google.com/file/d/${made.id}/view`, at: new Date().toISOString() });
  } catch (err) {
    console.error(`Receipt ${id} not copied to Drive:`, err.message);
    setDrive({ error: err.message.slice(0, 200), at: new Date().toISOString() });
  }
}

// ---------------------------------------------------------------- routes (Chef only)

function register(app, requireAdminAuth, express) {
  const big = express.json({ limit: "9mb" });
  const fail = (res, err) => res.status(400).json({ error: err.message });

  app.get("/admin/api/expenses", requireAdminAuth, (req, res) => {
    const year = /^\d{4}$/.test(req.query.year || "") ? req.query.year : String(new Date().getFullYear());
    const list = all().filter((e) => e.date.startsWith(year)).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
    const years = [...new Set(all().map((e) => e.date.slice(0, 4)).concat(String(new Date().getFullYear())))].sort().reverse();
    res.json({ year, years, categories: CATEGORIES.map(([id, label]) => ({ id, label })), paidWith: PAID_WITH, list, summary: summary(year), driveReady: !!(process.env.RECEIPTS_DRIVE_FOLDER_ID || "").trim() });
  });
  app.post("/admin/api/expenses", requireAdminAuth, big, (req, res) => {
    try { res.json(add(req.body || {})); } catch (err) { fail(res, err); }
  });
  app.put("/admin/api/expenses/:id", requireAdminAuth, (req, res) => {
    try { res.json(update(req.params.id, req.body || {})); } catch (err) { fail(res, err); }
  });
  app.delete("/admin/api/expenses/:id", requireAdminAuth, (req, res) => {
    res.json({ ok: remove(req.params.id) });
  });
  app.post("/admin/api/expenses/:id/drive", requireAdminAuth, async (req, res) => {
    await copyToDrive(req.params.id);
    res.json(all().find((x) => x.id === req.params.id) || {});
  });
  app.get("/admin/expenses/:id/photo", requireAdminAuth, (req, res) => {
    const p = photo(req.params.id);
    if (!p) return res.status(404).send("Not found");
    res.set("Cache-Control", "private, max-age=3600").type(p.type).send(p.buf);
  });
  app.get("/admin/api/expenses.csv", requireAdminAuth, (req, res) => {
    const year = /^\d{4}$/.test(req.query.year || "") ? req.query.year : null;
    const q = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
    const rows = all()
      .filter((e) => !year || e.date.startsWith(year))
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((e) => [e.date, e.vendor, label(e.category), e.amount.toFixed(2), e.tax == null ? "" : e.tax.toFixed(2), e.paidWith, e.note, (e.drive && e.drive.link) || ""].map(q).join(","));
    res.set("Content-Disposition", `attachment; filename="ftr-expenses${year ? "-" + year : ""}.csv"`);
    res.type("text/csv").send(["Date,Store / vendor,Category,Total,Sales tax paid,Paid with,Note,Receipt in Drive", ...rows].join("\r\n"));
  });
}

module.exports = { register, CATEGORIES, all, add, update, remove, summary, copyToDrive };
