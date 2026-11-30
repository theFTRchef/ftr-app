/**
 * Single-use gift QR codes (first batch: 125 packets of FTR Bisi Bele Bhath Pudi in the
 * Triveni 50th anniversary souvenir bag).
 *
 *   QR on each packet -> https://bot.franklintiffinroom.com/g/T50-017-K7Q2M9XW
 *
 * A code is "<batch>-<label number>-<check>". The check is an HMAC of the
 * batch and number with GIFT_CODE_SECRET (.env), so no list of codes lives
 * in the repo and nobody can make up a valid one.
 *
 * Up to 3 phones: the first 3 phones that open a code hold it (a cookie marks
 * that phone). The same phone can come back to the recipe and survey any
 * time; any other phone gets a polite "already used" page.
 *
 * Every scan is logged. Records are kept in data/ and mirrored to three
 * tabs in the Google Sheet:
 *   "BBB Gift Codes"  one row per code: status, who claimed it, survey done
 *   "BBB Gift Scans"  one row per scan (first, repeat, or blocked)
 *   "BBB Survey"      one row per survey answer
 */
const crypto = require("crypto");
const store = require("./jsonFile");
const tabSync = require("./tabSync");
const adminAuth = require("./adminAuth");

const BATCHES = {
  T50: { count: 130, firstGift: 4001, title: "Triveni 50th anniversary souvenir bag", product: "FTR Bisi Bele Bhath Pudi, 25 g", recipe: "bbb25" },
  // Shareable: any number of phones can open these (flyers, a table card, the counter).
  BBR: { count: 30, firstGift: 9001, title: "Bisi Bele Bhath recipe (shareable)", product: "FTR Bisi Bele Bhath Pudi", recipe: "bbb25", multi: true }
};

const CODES_FILE = "gift-codes.json";
const SCANS_FILE = "gift-scans.json";
const SURVEY_FILE = "gift-survey.json";
const COOKIE = "ftr_gift_dev";
const MAX_SCANS_LOGGED = 5000;

// ---------- codes ----------
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford: no I, L, O, U

function secret() {
  return process.env.GIFT_CODE_SECRET || "";
}

function check(batch, n) {
  const mac = crypto.createHmac("sha256", secret()).update(`${batch}-${n}`).digest();
  let out = "";
  for (let i = 0; i < 8; i++) out += B32[mac[i] % 32];
  return out;
}

/** The number printed on the label ("Gift No. 4001"); the code itself keeps 1..count. */
function giftNo(batchId, n) {
  const b = BATCHES[batchId];
  return (b && b.firstGift ? b.firstGift - 1 : 0) + Number(n);
}
function giftNoOf(code, n) {
  return giftNo(String(code).split("-")[0], n);
}

function makeCode(batch, n) {
  return `${batch}-${String(n).padStart(3, "0")}-${check(batch, n)}`;
}

// Chef's test code: shows the recipe on any phone, any number of times, claims
// nothing and stays out of the Sheet. Works even before GIFT_CODE_SECRET is set.
const TEST_CODE = "CHEF-TEST";

function parse(raw) {
  if (String(raw || "").toUpperCase().trim() === TEST_CODE) {
    return { code: TEST_CODE, batchId: "TEST", batch: { ...BATCHES.T50, title: "Chef's test code" }, n: 0, gift: 0, test: true };
  }
  const m = /^([A-Z0-9]{2,8})-(\d{1,4})-([0-9A-Z]{8})$/.exec(String(raw || "").toUpperCase().trim());
  if (!m || !secret()) return null;
  const batch = BATCHES[m[1]];
  const n = Number(m[2]);
  if (!batch || n < 1 || n > batch.count) return null;
  const expect = check(m[1], n);
  if (!crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(m[3]))) return null;
  return { code: makeCode(m[1], n), batchId: m[1], batch, n, gift: giftNo(m[1], n) };
}

function baseUrl() {
  return (process.env.GIFT_BASE_URL || "https://bot.franklintiffinroom.com").replace(/\/+$/, "");
}

function urlFor(code) {
  return `${baseUrl()}/g/${code}`;
}

// ---------- records ----------
function codes() {
  const c = store.read(CODES_FILE, {});
  return c && typeof c === "object" && !Array.isArray(c) ? c : {};
}
function scans() {
  const s = store.read(SCANS_FILE, []);
  return Array.isArray(s) ? s : [];
}
function surveys() {
  const s = store.read(SURVEY_FILE, []);
  return Array.isArray(s) ? s : [];
}

function stamp(iso) {
  return iso ? new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York" }) : "";
}

function deviceOf(ua) {
  ua = String(ua || "");
  if (/android/i.test(ua)) return "Android";
  if (/iphone|ipod/i.test(ua)) return "iPhone";
  if (/ipad/i.test(ua) || (/macintosh/i.test(ua) && /mobile/i.test(ua))) return "iPad";
  return "Other";
}

const SURVEY_FIELDS = [
  ["verdict", "Lip-smacking or just another BBB?"],
  ["taste", "Taste (1-5)"],
  ["spice", "Spice level"],
  ["masala", "Masala level"],
  ["consistency", "Consistency"],
  ["ease", "Ease of following the recipe (1-5)"],
  ["missed", "Steps missed or unclear"],
  ["emphasis", "What to emphasize more"],
  ["different", "What they would do differently"],
  ["better", "Better BBB experience"],
  ["notes", "Notes for FTR"],
  ["buyAgain", "Would buy FTR Bisi Bele Bhath Pudi"]
];

function syncSheets() {
  tabSync.schedule(process.env.GIFT_SHEET_CODES_TAB || "BBB Gift Codes", () => {
    const all = codes();
    const sv = {};
    surveys().forEach((x) => { sv[x.code] = (sv[x.code] || 0) + 1; });
    const join = (hs, f) => (hs.some(f) ? hs.map((h) => f(h) || "–").join(" / ") : "");
    const rows = [];
    for (const [id, b] of Object.entries(BATCHES)) {
      for (let n = 1; n <= b.count; n++) {
        const code = makeCode(id, n);
        const r = all[code] || {};
        if (b.multi) {
          rows.push([giftNo(id, n), code, r.claimedAt ? "Used" : "Not scanned yet", stamp(r.claimedAt), r.device || "", "", "", "", "", r.scans || 0, "", sv[code] || "", "Any number"]);
          continue;
        }
        const hs = holdersOf(r), max = maxPhones(b);
        rows.push([
          giftNo(id, n), code, hs.length ? (hs.length >= max ? `Full (${max} of ${max} phones)` : `Used (${hs.length} of ${max} phones)`) : "Not scanned yet",
          stamp(hs[0] && hs[0].at), join(hs, (h) => h.device),
          join(hs, (h) => h.name), join(hs, (h) => h.phone), join(hs, (h) => h.email), hs.length ? hs.map((h) => (h.contactOk ? "Yes" : "No")).join(" / ") : "",
          hs.reduce((t, h) => t + (h.scans || 0), 0), r.blocked || 0, sv[code] || "", hs.length
        ]);
      }
    }
    return {
      header: ["Gift #", "Code", "Status", "First scan", "Device(s)", "Name(s)", "Phone(s)", "Email(s)", "OK to contact", "Scans", "Blocked scans (code full)", "Surveys", "Phones"],
      rows
    };
  });
  tabSync.schedule(process.env.GIFT_SHEET_SCANS_TAB || "BBB Gift Scans", () => {
    const all = codes();
    return {
      header: ["Time", "Gift #", "Code", "Result", "Device", "Name", "Phone"],
      rows: scans().map((s) => {
        const hs = holdersOf(all[s.code]);
        const h = s.result !== "Blocked: already used" ? (s.holder ? hs.find((x) => x.id === s.holder) : hs[0]) : null;
        return [stamp(s.at), giftNoOf(s.code, s.n), s.code, s.result, s.device, (h && h.name) || "", (h && h.phone) || ""];
      })
    };
  });
  tabSync.schedule(process.env.GIFT_SHEET_SURVEY_TAB || "BBB Survey", () => ({
    header: ["Date", "Gift #", "Code", "Name", "Phone", ...SURVEY_FIELDS.map((f) => f[1])],
    rows: surveys().map((s) => [stamp(s.at), giftNoOf(s.code, s.n), s.code, s.name || "", s.phone || "", ...SURVEY_FIELDS.map((f) => s.answers[f[0]] || "")])
  }));
}

function logScan(info, result, device, holder) {
  const list = scans();
  if (list.length >= MAX_SCANS_LOGGED) return;
  list.push({ at: new Date().toISOString(), code: info.code, n: info.n, result, device, holder: holder || undefined });
  store.write(SCANS_FILE, list);
}

// ---------- cookies ----------
function readCookie(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{32})`).exec(req.headers.cookie || "");
  return m ? m[1] : null;
}
function deviceId(req, res) {
  let id = readCookie(req);
  if (!id) {
    id = crypto.randomBytes(16).toString("hex");
    res.append("Set-Cookie", `${COOKIE}=${id}; Path=/g; Max-Age=31536000; HttpOnly; SameSite=Lax${req.secure || req.get("x-forwarded-proto") === "https" ? "; Secure" : ""}`);
  }
  return id;
}

// Each gift code opens on up to this many phones (the first phones to scan it).
const PHONES_PER_CODE = 3;
function maxPhones(batch) { return batch.phones || PHONES_PER_CODE; }

/** The phones holding a code. Older records (one owner) read as a one-phone list. */
function holdersOf(r) {
  if (!r) return [];
  if (Array.isArray(r.holders)) return r.holders;
  if (!r.claimedAt || !r.device_id) return [];
  return [{ id: r.device_id, at: r.claimedAt, device: r.device || "", scans: r.scans || 1, name: r.name || "", phone: r.phone || "", email: r.email || "", contactOk: !!r.contactOk, skipped: !!r.skipped }];
}
/** A code record with this holder list; top-level claimedAt/device_id/device describe the first phone. */
function withHolders(r, hs) {
  const { name, phone, email, contactOk, skipped, ...rest } = r || {};
  const f = hs[0] || {};
  return { ...rest, holders: hs, claimedAt: f.at || rest.claimedAt, device_id: f.id, device: f.device || rest.device || "", scans: hs.reduce((n, h) => n + (h.scans || 0), 0) };
}
function holderOf(info, dev) {
  return dev ? holdersOf(codes()[info.code]).find((h) => h.id === dev) || null : null;
}

/** Who is this visitor for this code? "owner" (one of its phones), "new" (a free place) or "other" (full). */
function standing(info, dev) {
  if (info.test || info.chef || info.batch.multi) return "owner";
  const hs = holdersOf(codes()[info.code]);
  if (dev && hs.some((h) => h.id === dev)) return "owner";
  return hs.length < maxPhones(info.batch) ? "new" : "other";
}

/** Adds this phone to a code (when there is room) or counts a repeat scan. Returns the holder. */
function claim(info, dev, device, extra) {
  const all = codes();
  const r = all[info.code] || {};
  const hs = holdersOf(r).slice();
  let h = hs.find((x) => x.id === dev);
  if (h) {
    h = Object.assign(h, { scans: (h.scans || 0) + 1 });
  } else {
    h = { id: dev, at: new Date().toISOString(), device, scans: 1, name: "", phone: "", email: "", contactOk: false, skipped: false, ...(extra || {}) };
    hs.push(h);
  }
  all[info.code] = withHolders(r, hs);
  store.write(CODES_FILE, all);
  return { h, n: hs.indexOf(h) + 1, first: h.scans === 1 };
}

/** This phone's feedback for a code. Feedback saved before codes took 3 phones belongs to the first phone. */
function isMine(s, info, holderId) {
  if (s.code !== info.code) return false;
  if (s.holder) return s.holder === holderId;
  const first = holdersOf(codes()[info.code])[0];
  return !!first && first.id === holderId;
}
function mySurvey(info, holderId) {
  return holderId ? surveys().find((s) => isMine(s, info, holderId)) || null : null;
}

/** For Chef's preview: whether a customer has used this code yet. */
function chefNote(info) {
  if (info.test) return "";
  const r = codes()[info.code] || {};
  if (info.batch.multi) return `Chef preview: shareable QR no. ${info.gift} works on any number of phones. Scanned ${r.scans || 0} time${r.scans === 1 ? "" : "s"} so far; your scan doesn't count.`;
  const hs = holdersOf(r), max = maxPhones(info.batch);
  if (!hs.length) return `Chef preview: gift no. ${info.gift} is not used yet. It opens on up to ${max} phones; your scan doesn't count.`;
  const list = hs.map((h, k) => `phone ${k + 1}: ${stamp(h.at)}${h.name || h.phone ? ` by ${[h.name, h.phone].filter(Boolean).join(", ")}` : ""} on ${h.device || "a phone"}`).join("; ");
  return `Chef preview: gift no. ${info.gift} is on ${hs.length} of ${max} phones (${list}). Your scan doesn't count.`;
}

// ---------- pages ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Charcoal & Gold: Chef's standard customer recipe-card template (FTR Recipe Cards).
const CG = { charcoal: "#2E2A26", gold: "#D4A84A", sand: "#F3EAD8", strip: "#E6D3A8", card: "#FFFCF5", cardLine: "#DCCBA6", dots: "#CDBB92", noteLine: "#B9954A", stripInk: "#5A4A2E", cream: "#FBF6EC", creamSoft: "#E8DCC2" };
const CSS = `:root{color-scheme:light}
*{box-sizing:border-box}
body{margin:0;background:${CG.sand};color:${CG.charcoal};font:17px/1.55 Archivo,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:28px 18px 0}
main.bare{padding:0}
main{position:relative;z-index:1}
body::before{content:"";position:fixed;inset:0;background:url(/app/seal.png) center 55%/min(88vw,520px) no-repeat;opacity:.08;filter:grayscale(1);pointer-events:none;z-index:0}
.seal{display:block;width:120px;height:120px;margin:0 auto 10px}
h1{font:700 30px/1.12 Fraunces,Georgia,serif;text-align:center;margin:6px 0 4px}
h2{font:700 21px/1.2 Fraunces,Georgia,serif;margin:26px 0 10px;color:${CG.charcoal}}
.sub{text-align:center;color:${CG.stripInk};margin:0 0 18px}
.card{background:rgba(255,252,245,.72);border:1px solid ${CG.cardLine};border-radius:12px;padding:16px 18px;margin:14px 0}
.rc-head{background:#7A6248;color:${CG.cream};padding:22px 20px;display:flex;gap:16px;align-items:center;border-bottom:5px solid ${CG.gold}}
.rc-head img{width:84px;height:84px;flex-shrink:0}
.rc-kick{font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#F3E3BE}
.rc-special{font-size:13px;font-weight:700;letter-spacing:4px;color:#F7D58A;margin:2px 0}
.rc-head h1{color:${CG.cream};text-align:left;margin:2px 0;font-size:32px}
.rc-subt{font:italic 500 16px/1.3 Fraunces,Georgia,serif;color:#F6EEDC}
.rc-meta{display:flex;justify-content:space-around;gap:8px;background:${CG.strip};padding:12px 14px;text-align:center}
.rc-meta span{display:block;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${CG.stripInk}}
.rc-meta b{font:600 17px/1.2 Fraunces,Georgia,serif}
.rc-body{padding:4px 18px 8px}
ul.ing{list-style:none;padding:0;margin:0}
ul.ing li{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px dotted ${CG.dots}}
ul.ing li b{white-space:nowrap;font-weight:600}
.notes p{margin:0 0 8px;padding-left:12px;border-left:3px solid ${CG.noteLine};font-size:15.5px}
ol.steps{list-style:none;padding:0;margin:0;counter-reset:s}
ol.steps li{display:flex;gap:12px;margin:0 0 12px;counter-increment:s}
ol.steps li::before{content:counter(s);flex-shrink:0;width:28px;height:28px;border-radius:14px;background:${CG.charcoal};color:${CG.gold};font-weight:700;font-size:14px;display:flex;align-items:center;justify-content:center;margin-top:1px}
.rc-foot{background:${CG.charcoal};color:${CG.cream};padding:14px 20px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;align-items:center;font-size:14px;margin-top:30px}
.rc-foot a{color:${CG.gold};font:700 18px Fraunces,Georgia,serif;text-decoration:none}
.rc-foot .app{font:600 14px Archivo,sans-serif;color:${CG.cream};text-decoration:underline}
.pad{padding:0 18px}
label{display:block;font-weight:600;margin:14px 0 6px}
input[type=text],input[type=tel],input[type=email],textarea{width:100%;padding:12px;border:1px solid ${CG.cardLine};border-radius:10px;font:inherit;background:#fff;color:inherit}
textarea{min-height:84px}
fieldset{border:0;margin:14px 0 0;padding:0}
legend{font-weight:600;margin-bottom:6px}
.opts{display:flex;flex-wrap:wrap;gap:8px}
.opts label{font-weight:500;margin:0;display:flex;align-items:center;gap:8px;padding:10px 14px;border:1px solid ${CG.cardLine};border-radius:999px;background:#fff;min-height:44px}
.check{display:flex;gap:10px;align-items:flex-start;font-weight:500}
.check input{width:22px;height:22px;margin-top:2px}
.btn{display:block;width:100%;text-align:center;margin:18px 0 0;padding:15px 18px;border:0;border-radius:999px;background:${CG.charcoal};color:${CG.gold};text-decoration:none;font-family:inherit;font-size:17px;font-weight:700;line-height:1.2;cursor:pointer}
a{color:${CG.charcoal}}
.btn.alt{background:${CG.strip};color:${CG.charcoal}}
.btn:focus-visible,input:focus-visible,textarea:focus-visible,a:focus-visible{outline:3px solid ${CG.gold};outline-offset:2px}
.note{font-size:15px;color:${CG.stripInk}}
.foot{margin:30px 0 0;padding-bottom:36px;text-align:center;font-size:14px;color:${CG.stripInk}}
.hi{background:#FFF6E2;border-color:${CG.gold}}`;

const FONTS = `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:ital,opsz,wght@0,9..144,600;0,9..144,700;1,9..144,500&family=Archivo:wght@400;600;700&display=swap">`;

function shell(title, body, bare = false) {
  if (bare) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>${FONTS}<style>${CSS}</style></head><body><main class="bare">
${body}
<div class="rc-foot"><span>100% vegetarian · Somerset, NJ<br><a class="app" href="/app">Get the FTR-DOSE app</a></span><a href="tel:+12343873673">1-234-FTR-DOSE (387-3673)</a></div>
</main></body></html>`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>${FONTS}<style>${CSS}</style></head><body><main>
<img class="seal" src="/app/seal.png" alt="Franklin Tiffin Room seal">
${body}
<p class="foot">Franklin Tiffin Room · 100% vegetarian · Somerset, NJ<br>
<a href="tel:+12343873673">1-234-FTR-DOSE (387-3673)</a> · <a href="/app">Get the FTR-DOSE app</a></p>
</main></body></html>`;
}

const RECIPE = {
  bbb25: {
    title: "Bisi Bele Bhath",
    subtitle: "FTR Special · made with one 25 g packet of FTR Bisi Bele Bhath Pudi",
    meta: [["Prep", "≈ 15 min"], ["Cook", "≈ 40 min"], ["Serves", "3–4 · ≈ 2 qt"]],
    notes: [
      "Cut khol rabi and beans into 1\" pieces.",
      "Once the rice goes in, never leave it over 20 sec.",
      "Hing should come through a little, not too much.",
      "Final texture should flow, never cake up.",
      "Make the raitha separately; keep it ready."
    ],
    ingredients: [
      ["FTR Bisi Bele Bhath Pudi", "25 g (1 packet)"], ["Rice, uncooked", "150 g"], ["Toor dal (cook fully ahead)", "100 g"],
      ["Fresh coconut", "25 g"], ["Curry leaves", "4–5, plus a few for tadka"], ["Tamarind", "to taste"],
      ["Khol rabi, 1\" pieces", "50 g"], ["Green beans, 1\" pieces", "50 g"], ["Carrot", "50 g"],
      ["Seme badnekai, small pieces", "50 g"], ["Green peas", "50 g"], ["White pumpkin, medium pieces", "100 g"],
      ["Bell pepper, diced", "50 g"], ["Tomato, wedges", "½ medium"], ["Onion, chopped", "½ medium"],
      ["Oil", "1 tbsp"], ["Mustard seeds", "½ tsp + a pinch"], ["Ghee", "2 tbsp + more to serve"],
      ["Cashews, fried in ghee", "15 g"], ["Byadgi chillies (tadka)", "2"], ["Ghee or oil (tadka)", "2 tsp"],
      ["Salt, hing, extra chilly powder", "to taste"]
    ],
    steps: [
      ["Paste", "In a blender, add the 25 g FTR Bisi Bele Bhath Pudi, 25 g fresh coconut, tamarind to taste and 4–5 curry leaves with a little water. Blend to a thick paste. Keep it ready with the uncooked rice and cooked toor dal."],
      ["Tempering", "Heat 1 tbsp oil in a pot and add ½ tsp mustard seeds. Once they splutter, add the onion and sauté till translucent, then the khol rabi and fry 1 min."],
      ["Vegetables", "Add ¾ glass of water and cook 2 min. Then every 2 min add, in this order: beans, carrot, seme badnekai, peas, white pumpkin, bell pepper and tomato. Add a little more water if needed."],
      ["Simmer", "Cook 5 min. If the beans are cooked, the rest will be fine."],
      ["Masala", "Add the paste; rinse the blender with ¼ cup water into the pot. Mix well and cook 3 min."],
      ["Rice", "Add the washed rice and ⅔ cup water, flame above medium. From now on stir constantly so the rice does not stick and burn."],
      ["Cook", "About 10 min, adding water as it thickens. At 80% cooked, add the toor dal and ¾ glass of water, and adjust salt, tamarind, hing and extra chilly powder. Stir and cover, stirring every 20 sec. Cook about 5 min more."],
      ["Finish", "Stir in 2 tbsp ghee and the cashews; rest a few minutes."],
      ["Consistency", "It should flow. If it cakes up, add a little water."],
      ["Tadka", "Heat 2 tsp ghee or oil in a small pan; splutter mustard seeds, add 2 byadgi chillies and a few curry leaves. Pour over before serving."],
      ["Serve", "Serve hot with raitha (cucumber, tomato, onion and curds, made separately) and/or boondi. Top with another spoon of ghee: BBB is incomplete without it."]
    ]
  }
};

/** "FTR Special · …" becomes a ★ FTR SPECIAL ★ line with the rest underneath. */
function special(sub) {
  const pre = "FTR Special · ";
  if (!sub.startsWith(pre)) return `<div class="rc-subt">${esc(sub)}</div>`;
  const rest = sub.slice(pre.length);
  return `<div class="rc-special">★ FTR SPECIAL ★</div><div class="rc-subt">${esc(rest[0].toUpperCase() + rest.slice(1))}</div>`;
}

/** The recipe in Chef's Charcoal & Gold card: header, prep strip, ingredients, notes, method. */
function recipeHtml(key, kicker) {
  const r = RECIPE[key];
  return `<header class="rc-head"><img src="/app/seal.png" alt="Franklin Tiffin Room seal"><div>
<div class="rc-kick">${esc(kicker || "Franklin Tiffin Room · Recipe")}</div>
<h1>${esc(r.title)}</h1>${special(r.subtitle)}</div></header>
<div class="rc-meta">${r.meta.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("")}</div>
<div class="rc-body">
<div class="card"><h2 style="margin-top:0">Ingredients</h2><ul class="ing">${r.ingredients.map(([n, q]) => `<li><span>${esc(n)}</span><b>${esc(q)}</b></li>`).join("")}</ul></div>
<h2>Chef's notes</h2><div class="notes">${r.notes.map((t) => `<p>${esc(t)}</p>`).join("")}</div>
<h2>Method</h2><ol class="steps">${r.steps.map(([t, x]) => `<li><span><b>${esc(t)}.</b> ${esc(x)}</span></li>`).join("")}</ol>
</div>`;
}

function welcomeForm(info, r) {
  if (r.name || r.skipped) return "";
  return `<form class="card hi" method="post" action="/g/${esc(info.code)}/hello">
<b>Tell us who you are</b> <span class="note">(optional)</span>
<label for="name">Name</label><input id="name" name="name" type="text" autocomplete="name" maxlength="80">
<label for="phone">Phone</label><input id="phone" name="phone" type="tel" autocomplete="tel" maxlength="20">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" maxlength="120">
<label class="check"><input type="checkbox" name="contactOk" value="1"> FTR may contact me about new products and offers</label>
<button class="btn" type="submit">Save and show the recipe</button>
<button class="btn alt" type="submit" name="skip" value="1">Skip</button>
</form>`;
}

function giftPage(info, r) {
  const done = !info.batch.multi && !!r && !!r.id && !!mySurvey(info, r.id);
  const kicker = info.test ? "Chef's test code · reusable" : info.chef ? `Chef preview · Gift no. ${info.gift} · not counted` : info.batch.multi ? "Franklin Tiffin Room · Recipe card" : `Franklin Tiffin Room · Gift no. ${info.gift}`;
  const note = info.chef ? `<p class="card hi" style="margin:14px 0 0">${esc(chefNote(info))}</p>` : "";
  return shell("Your FTR Bisi Bele Bhath Pudi recipe", `
${recipeHtml(info.batch.recipe, kicker)}
<div class="pad">${note}
${welcomeForm(info, r)}
<h2>How was it?</h2>
<p>${done ? "Thank you for your feedback! You can update it any time." : "Once you've made it, tell us what was right and what was wrong. Every answer helps FTR get better."}</p>
<a class="btn" href="/g/${esc(info.code)}/survey">${done ? "Update my feedback" : "Share my feedback"}</a>
<a class="btn alt" href="/app">Get the FTR-DOSE app and comment there</a>
</div>`, true);
}

function radios(name, opts, cur) {
  return `<div class="opts">${opts.map((o) => `<label><input type="radio" name="${name}" value="${esc(o)}"${cur === o ? " checked" : ""}> ${esc(o)}</label>`).join("")}</div>`;
}

function surveyPage(info, r, prev) {
  r = r || {};
  const a = (prev && prev.answers) || {};
  const q = (name, legend, opts) => `<fieldset><legend>${legend}</legend>${radios(name, opts, a[name])}</fieldset>`;
  const t = (name, text) => `<label for="${name}">${text}</label><textarea id="${name}" name="${name}" maxlength="1500">${esc(a[name] || "")}</textarea>`;
  return shell("FTR Bisi Bele Bhath Pudi feedback", `
<h1>How was your BBB?</h1>
<p class="sub">Gift no. ${info.gift} · takes about 2 minutes</p>
<form class="card" method="post" action="/g/${esc(info.code)}/survey">
${q("verdict", "Was it lip-smacking or just another BBB?", ["Lip-smacking!", "Really good", "Just another BBB", "Not for me"])}
${q("taste", "Taste", ["1", "2", "3", "4", "5"])}<p class="note">1 = poor, 5 = excellent</p>
${q("spice", "Spice level", ["Too mild", "Just right", "Too spicy"])}
${q("masala", "Masala level", ["Too little", "Just right", "Too much"])}
${q("consistency", "Consistency", ["Too thick", "Just right", "Too runny"])}
${q("ease", "How easy was the recipe to follow?", ["1", "2", "3", "4", "5"])}<p class="note">1 = hard, 5 = very easy</p>
${t("missed", "Were any steps missing or unclear?")}
${t("emphasis", "Anything we should emphasize more in the recipe?")}
${t("different", "Anything you would do differently?")}
${t("better", "If you have had a better BBB, share your experience and help us improve.")}
${t("notes", "Any other notes for FTR")}
${q("buyAgain", "Would you buy FTR Bisi Bele Bhath Pudi?", ["Yes", "Maybe", "No"])}
<label for="sname">Name <span class="note">(optional)</span></label><input id="sname" name="name" type="text" maxlength="80" value="${esc((prev && prev.name) || r.name || "")}">
<label for="sphone">Phone <span class="note">(optional)</span></label><input id="sphone" name="phone" type="tel" maxlength="20" value="${esc((prev && prev.phone) || r.phone || "")}">
<button class="btn" type="submit">Send feedback</button>
</form>
<a class="btn alt" href="/g/${esc(info.code)}">Back to the recipe</a>`);
}

function usedPage() {
  return shell("Gift already used", `
<h1>This gift code has already been used</h1>
<p class="sub">Each FTR gift QR code opens on up to ${PHONES_PER_CODE} phones, and this one is on ${PHONES_PER_CODE} already.</p>
<div class="card">If this is your packet, open the code on a phone you scanned it with before. Otherwise, call or text us at <a href="tel:+12343873673">1-234-FTR-DOSE</a> and we'll send you the recipe.</div>
<a class="btn" href="/app">Get the FTR-DOSE app</a>`);
}

function invalidPage(setup) {
  return shell("FTR gift", `<h1>${setup ? "Not ready yet" : "We couldn't find this code"}</h1>
<p class="sub">${setup ? "This gift link isn't switched on yet. Please try again later." : "Please scan the QR code on your packet again."}</p>
<a class="btn" href="/app">Get the FTR-DOSE app</a>`);
}

// ---------- FTR-DOSE app ----------
// The app scans the same printed codes. A signed-in customer is the owner
// "user:<phone>"; otherwise the app's install id is ("app:<id>"). Same
// rule as the web page: the first 3 phones to open a code hold it.

const SURVEY_OPTIONS = {
  verdict: ["Lip-smacking!", "Really good", "Just another BBB", "Not for me"],
  taste: ["1", "2", "3", "4", "5"],
  spice: ["Too mild", "Just right", "Too spicy"],
  masala: ["Too little", "Just right", "Too much"],
  consistency: ["Too thick", "Just right", "Too runny"],
  ease: ["1", "2", "3", "4", "5"],
  buyAgain: ["Yes", "Maybe", "No"]
};

function appRecipe(key) {
  const r = RECIPE[key];
  return {
    title: r.title,
    subtitle: r.subtitle,
    powder: "FTR Bisi Bele Bhath Pudi · 25 g gift",
    meta: r.meta.map(([label, value]) => ({ label, value })),
    serves: "3–4 · ≈ 2 qt",
    ingredients: r.ingredients.map(([n]) => n),
    amounts: r.ingredients.map(([, q]) => q),
    notes: r.notes,
    steps: r.steps.map(([t, x]) => `${t}: ${x}`),
    template: "charcoal-gold"
  };
}

const APP_QUESTIONS = {
  verdict: "Was it lip-smacking or just another BBB?",
  taste: "Taste (1 = poor, 5 = excellent)",
  ease: "How easy was the recipe to follow? (1 = hard, 5 = very easy)",
  missed: "Were any steps missing or unclear?",
  emphasis: "Anything we should emphasize more in the recipe?",
  different: "Anything you would do differently?",
  better: "If you have had a better BBB, share your experience and help us improve.",
  notes: "Any other notes for FTR",
  buyAgain: "Would you buy FTR Bisi Bele Bhath Pudi?"
};

function appSurveyForm() {
  return SURVEY_FIELDS.map(([key, label]) => ({ key, label: APP_QUESTIONS[key] || label, options: SURVEY_OPTIONS[key] || null }));
}

class GiftError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

/** A scan from the app. Returns { gift, recipe, survey } or throws GiftError. */
function appScan(raw, who) {
  const info = parse(raw);
  if (!info) throw new GiftError(404, secret() ? "We couldn't find this code. Scan the QR code on your FTR packet again." : "Gift codes aren't switched on yet. Please try again later.", "gift_invalid");
  const device = who.device || "App";
  const chef = !!who.chef && !info.test;
  const base = { code: info.code, label: info.gift, title: info.batch.title, product: info.batch.product, test: !!info.test || chef, chef, note: chef ? chefNote(info) : "" };
  if (info.test || chef) {
    // Chef's test code, or Chef's own phone checking a real label: show it, claim nothing, log nothing.
    return { gift: base, recipe: appRecipe(info.batch.recipe), survey: { questions: appSurveyForm(), answers: {}, done: false } };
  }
  const all = codes();
  const r = all[info.code] || {};
  if (info.batch.multi) {
    // Shareable code: count the scan, never lock it to a phone.
    all[info.code] = { ...r, claimedAt: r.claimedAt || new Date().toISOString(), device: r.device || device, scans: (r.scans || 0) + 1 };
    store.write(CODES_FILE, all);
    logScan(info, "Scan (shareable, app)", device);
    syncSheets();
    const mine = who.phone ? surveys().find((s) => s.code === info.code && s.phone === who.phone) : null;
    return { gift: base, recipe: appRecipe(info.batch.recipe), survey: { questions: appSurveyForm(), answers: (mine && mine.answers) || {}, done: !!mine } };
  }
  const st = standing(info, who.owner);
  if (st === "other") {
    all[info.code] = { ...r, blocked: (r.blocked || 0) + 1 };
    store.write(CODES_FILE, all);
    logScan(info, "Blocked: already used", device);
    syncSheets();
    throw new GiftError(410, `This gift code has already been used on ${PHONES_PER_CODE} phones, the most each FTR gift QR code opens on. If this is your packet, call or text 1-234-FTR-DOSE and Chef will send you the recipe.`, "gift_used");
  }
  const c = claim(info, who.owner, device, { name: who.name || "", phone: who.phone || "", skipped: !who.phone });
  logScan(info, c.first ? `First scan (app, phone ${c.n})` : "Repeat (app)", device, who.owner);
  syncSheets();
  const prev = mySurvey(info, who.owner);
  return { gift: base, recipe: appRecipe(info.batch.recipe), survey: { questions: appSurveyForm(), answers: (prev && prev.answers) || {}, done: !!prev } };
}

/**
 * Saving a gift recipe to an account. owners = [user:<phone>, app:<install>?].
 * Allowed for the phone that holds the code (or Chef). A code first opened on this
 * phone before signing in moves to the account, so it keeps working after sign-in.
 */
function savable(raw, owners, chef) {
  const info = parse(raw);
  if (!info) throw new GiftError(404, "We couldn't find this code.", "gift_invalid");
  if (!(info.test || chef || info.batch.multi)) {
    const all = codes();
    const r = all[info.code];
    const hs = holdersOf(r).slice();
    if (!hs.length) throw new GiftError(403, "Scan this code first, then save the recipe.", "gift_not_scanned");
    const k = hs.findIndex((h) => owners.includes(h.id));
    if (k < 0) throw new GiftError(410, "This gift code belongs to other phones.", "gift_used");
    if (hs[k].id !== owners[0]) {
      // Opened on this phone before signing in: move its place to the account.
      const old = hs[k].id;
      const dup = hs.findIndex((h) => h.id === owners[0]);
      if (dup >= 0) hs.splice(k, 1);
      else hs[k] = { ...hs[k], id: owners[0], phone: hs[k].phone || owners[0].replace(/^user:/, "") };
      const wasFirst = k === 0;
      all[info.code] = withHolders(r, hs);
      store.write(CODES_FILE, all);
      const sv = surveys();
      let moved = false;
      for (const x of sv) if (x.code === info.code && (x.holder === old || (!x.holder && wasFirst))) { x.holder = owners[0]; moved = true; }
      if (moved) store.write(SURVEY_FILE, sv);
      logScan(info, "Saved to account", hs[0] ? hs[0].device || "App" : "App", owners[0]);
    }
  }
  const recipe = appRecipe(info.batch.recipe);
  return { code: info.code, title: recipe.title, subtitle: info.batch.product };
}

/** The recipe for a code someone saved (read fresh; nothing is counted). */
function savedRecipe(code, phone) {
  const info = parse(code);
  if (!info) return null;
  const prev = info.batch.multi
    ? surveys().find((x) => x.code === info.code && phone && x.phone === phone)
    : mySurvey(info, phone ? "user:" + phone : "");
  return {
    gift: { code: info.code, label: info.gift, title: info.batch.title, product: info.batch.product, test: !!info.test, chef: false, note: "" },
    recipe: appRecipe(info.batch.recipe),
    survey: { questions: appSurveyForm(), answers: (prev && prev.answers) || {}, done: !!prev },
  };
}

/** Feedback from the app for a code this owner holds. */
function appSurvey(raw, who, body) {
  const info = parse(raw);
  if (!info) throw new GiftError(404, "We couldn't find this code.", "gift_invalid");
  if (info.test || who.chef) return { ok: true, test: true };
  if (standing(info, who.owner) !== "owner") throw new GiftError(410, "This gift code belongs to another phone.", "gift_used");
  const a = (body && body.answers) || {};
  const answers = {};
  for (const [k] of SURVEY_FIELDS) {
    const v = clean(a[k], 1500);
    answers[k] = SURVEY_OPTIONS[k] && v && !SURVEY_OPTIONS[k].includes(v) ? "" : v;
  }
  const r = info.batch.multi ? {} : holderOf(info, who.owner) || {};
  const phone = who.phone || r.phone || "";
  const list = info.batch.multi
    ? surveys().filter((s) => s.code !== info.code || !phone || s.phone !== phone)
    : surveys().filter((s) => !isMine(s, info, who.owner));
  list.push({ at: new Date().toISOString(), code: info.code, n: info.n, batchId: info.batchId, holder: info.batch.multi ? undefined : who.owner, name: who.name || r.name || "", phone, answers, via: "app" });
  store.write(SURVEY_FILE, list);
  syncSheets();
  return { ok: true };
}

// ---------- routes ----------
function clean(v, max) {
  return String(v || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

function register(app, requireAdminAuth) {
  // Fill the three Sheet tabs at start-up, so all codes show as "Not scanned yet".
  if (secret()) setTimeout(syncSheets, 15000).unref?.();
  // Admin first, so "/g/admin..." is never treated as a code.
  app.get("/admin/api/gift", requireAdminAuth, (req, res) => {
    const all = codes();
    const out = {};
    for (const [id, b] of Object.entries(BATCHES)) {
      const used = Object.keys(all).filter((c) => c.startsWith(id + "-") && all[c].claimedAt).length;
      const scans = Object.keys(all).filter((c) => c.startsWith(id + "-")).reduce((t, c) => t + (all[c].scans || 0), 0);
      const surv = surveys().filter((x) => x.batchId === id);
      const days = {};
      const dayOf = (at) => new Date(at).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      const viaOf = (dev) => dev ? (/^(user|app):/.test(String(dev)) ? "FTR-DOSE app" : "Phone camera") : "";
      let recent, phones = 0;
      if (b.multi) {
        const mine = Object.entries(all).filter(([c, r]) => c.startsWith(id + "-") && r.claimedAt);
        const surveyed = new Set(surv.map((x) => x.code));
        mine.forEach(([, r]) => { const d = dayOf(r.claimedAt); days[d] = (days[d] || 0) + 1; });
        recent = mine.sort((x, y) => String(y[1].claimedAt).localeCompare(String(x[1].claimedAt))).slice(0, 8)
          .map(([c, r]) => ({ gift: giftNo(id, Number(c.split("-")[1])), at: r.claimedAt, device: r.device || "", via: "", scans: r.scans || 1, feedback: surveyed.has(c) }));
      } else {
        const list = [];
        for (const [c, r] of Object.entries(all)) {
          if (!c.startsWith(id + "-")) continue;
          const info = { code: c };
          holdersOf(r).forEach((h, k) => list.push({ c, h, k, fb: surv.some((x) => isMine(x, info, h.id)) }));
        }
        phones = list.length;
        list.forEach(({ h }) => { const d = dayOf(h.at); days[d] = (days[d] || 0) + 1; });
        recent = list.sort((x, y) => String(y.h.at).localeCompare(String(x.h.at))).slice(0, 8)
          .map(({ c, h, k, fb }) => ({ gift: giftNo(id, Number(c.split("-")[1])), at: h.at, device: h.device || "", via: viaOf(h.id), phone: k + 1, scans: h.scans || 1, feedback: fb }));
      }
      out[id] = { title: b.title, codes: b.count, scanned: used, scans, multi: !!b.multi, maxPhones: b.multi ? null : maxPhones(b), phones, surveys: surv.length, lastScanAt: recent[0] ? recent[0].at : null, days, recent };
    }
    res.json({ ready: !!secret(), batches: out });
  });
  // Recipe feedback for Chef's Kitchen > Reports, newest first.
  app.get("/admin/api/gift/feedback", requireAdminAuth, (req, res) => {
    const items = surveys()
      .slice()
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .map((x) => {
        const b = BATCHES[x.batchId] || {};
        return {
          at: x.at, gift: giftNoOf(x.code, x.n), batch: x.batchId || "", title: b.title || "", shareable: !!b.multi,
          name: x.name || "", phone: x.phone || "", via: x.via === "app" ? "FTR-DOSE app" : "Phone camera", answers: x.answers || {}
        };
      });
    res.json({ fields: SURVEY_FIELDS.map(([key, label]) => ({ key, label })), items });
  });

  app.get("/admin/api/gift/:batch/labels.csv", requireAdminAuth, (req, res) => {
    const id = String(req.params.batch).toUpperCase();
    const b = BATCHES[id];
    if (!b || !secret()) return res.status(404).send("Unknown batch or GIFT_CODE_SECRET not set");
    const lines = ["label,code,url"];
    for (let n = 1; n <= b.count; n++) lines.push(`${n},${makeCode(id, n)},${urlFor(makeCode(id, n))}`);
    res.type("text/csv").set("Content-Disposition", `attachment; filename="${id}-labels.csv"`).send(lines.join("\n") + "\n");
  });

  // Printable sheet of QR labels for a batch (Chef's Kitchen › Setup › Recipe QR labels).
  app.get("/admin/gift/:batch/labels", requireAdminAuth, async (req, res) => {
    const id = String(req.params.batch).toUpperCase();
    const b = BATCHES[id];
    if (!b || !secret()) return res.status(404).type("text").send("Unknown batch, or GIFT_CODE_SECRET is not set.");
    const QR = require("qrcode");
    const cells = [];
    for (let n = 1; n <= b.count; n++) {
      const code = makeCode(id, n);
      const svg = await QR.toString(urlFor(code), { type: "svg", errorCorrectionLevel: "M", margin: 1, color: { dark: "#2E2A26", light: "#FFFFFF" } });
      cells.push(`<figure class="lab">${svg}<figcaption><b>${b.multi ? "Scan for the recipe" : "Scan for your gift"}</b><span>${esc(b.product)}</span><small>${b.multi ? "Shareable QR" : "Gift no."} ${giftNo(id, n)} · ${esc(code)}</small></figcaption></figure>`);
    }
    res.set("Cache-Control", "no-store").type("html").send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(b.title)} · QR labels</title>
<style>
body{margin:0;background:#F7F1E8;color:#2E2A26;font:15px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}
header{padding:20px 16px 8px;max-width:900px;margin:0 auto}h1{font-size:1.3rem;margin:0 0 4px}header p{margin:0;color:#6E5D55}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px;padding:16px;max-width:900px;margin:0 auto}
.lab{margin:0;background:#fff;border:1px solid #E4D8C6;border-radius:14px;padding:14px;display:grid;gap:8px;justify-items:center;text-align:center;break-inside:avoid}
.lab svg{width:100%;max-width:170px;height:auto}figcaption{display:grid;gap:2px}figcaption b{font-size:1rem}figcaption span{color:#6E5D55;font-size:.85rem}figcaption small{color:#8A6A2E;font-size:.72rem;letter-spacing:.02em}
@media print{body{background:#fff}header p{display:none}.grid{gap:8px}.lab{border-color:#ccc}}
</style></head><body><header><h1>${esc(b.title)}</h1><p>${b.count} QR codes${b.multi ? " that work on any number of phones" : `, each opens on up to ${maxPhones(b)} phones`}. Each opens the recipe in the Charcoal &amp; Gold card. Print this page, or save it as a PDF, and cut out the labels.</p></header>
<main class="grid">${cells.join("")}</main></body></html>`);
  });

  function load(req, res) {
    res.set("Cache-Control", "no-store");
    const info = parse(req.params.code);
    // Chef's phone (signed in to Chef's Kitchen in this browser) can open any label without using it up.
    if (info && !info.test && adminAuth.validSession(req)) info.chef = true;
    if (!secret() && !(info && info.test)) {
      res.status(503).type("html").send(invalidPage(true));
      return null;
    }
    if (!info) {
      res.status(404).type("html").send(invalidPage(false));
      return null;
    }
    return info;
  }

  app.get("/g/:code", (req, res) => {
    const info = load(req, res);
    if (!info) return;
    const dev = deviceId(req, res);
    const device = deviceOf(req.get("user-agent"));
    if (info.test || info.chef) return res.type("html").send(giftPage(info, { skipped: true }));
    if (info.batch.multi) {
      const all = codes();
      const r = all[info.code] || {};
      all[info.code] = { ...r, claimedAt: r.claimedAt || new Date().toISOString(), device: r.device || device, scans: (r.scans || 0) + 1 };
      store.write(CODES_FILE, all);
      logScan(info, "Scan (shareable)", device);
      syncSheets();
      return res.type("html").send(giftPage(info, { skipped: true }));
    }
    const all = codes();
    const r = all[info.code] || {};
    const who = standing(info, dev);
    if (who === "other") {
      all[info.code] = { ...r, blocked: (r.blocked || 0) + 1 };
      store.write(CODES_FILE, all);
      logScan(info, "Blocked: already used", device);
      syncSheets();
      return res.status(410).type("html").send(usedPage());
    }
    const c = claim(info, dev, device);
    logScan(info, c.first ? `First scan (phone ${c.n})` : "Repeat (same phone)", device, dev);
    syncSheets();
    res.type("html").send(giftPage(info, c.h));
  });

  app.post("/g/:code/hello", (req, res) => {
    const info = load(req, res);
    if (!info) return;
    if (standing(info, readCookie(req)) !== "owner") return res.status(410).type("html").send(usedPage());
    if (info.test || info.chef) return res.redirect(303, `/g/${info.code}`);
    const b = req.body || {};
    const all = codes();
    const dev = readCookie(req);
    const hs = holdersOf(all[info.code]).slice();
    const r = hs.find((h) => h.id === dev);
    if (!r) return res.redirect(303, `/g/${info.code}`);
    if (b.skip) r.skipped = true;
    else {
      r.name = clean(b.name, 80);
      r.phone = clean(b.phone, 20);
      r.email = clean(b.email, 120);
      r.contactOk = b.contactOk === "1";
      if (!r.name && !r.phone && !r.email) r.skipped = true;
    }
    all[info.code] = withHolders(all[info.code], hs);
    store.write(CODES_FILE, all);
    syncSheets();
    res.redirect(303, `/g/${info.code}`);
  });

  app.get("/g/:code/survey", (req, res) => {
    const info = load(req, res);
    if (!info) return;
    if (standing(info, readCookie(req)) !== "owner") return res.status(410).type("html").send(usedPage());
    const dev = readCookie(req);
    const prev = info.batch.multi || info.test || info.chef ? null : mySurvey(info, dev);
    res.type("html").send(surveyPage(info, info.batch.multi ? {} : holderOf(info, dev), prev));
  });

  app.post("/g/:code/survey", (req, res) => {
    const info = load(req, res);
    if (!info) return;
    if (standing(info, readCookie(req)) !== "owner") return res.status(410).type("html").send(usedPage());
    const b = req.body || {};
    const answers = {};
    for (const [k] of SURVEY_FIELDS) answers[k] = clean(b[k], 1500);
    if (info.test || info.chef) return res.type("html").send(shell("Thank you!", `<h1>Test feedback received</h1><p class="sub">Chef's previews don't save answers.</p><a class="btn alt" href="/g/${esc(info.code)}">Back to the recipe</a>`));
    const dev = readCookie(req);
    const list = info.batch.multi ? surveys() : surveys().filter((s) => !isMine(s, info, dev));
    list.push({ at: new Date().toISOString(), code: info.code, n: info.n, batchId: info.batchId, holder: info.batch.multi ? undefined : dev, name: clean(b.name, 80), phone: clean(b.phone, 20), answers });
    store.write(SURVEY_FILE, list);
    syncSheets();
    res.type("html").send(shell("Thank you!", `<h1>Thank you!</h1>
<p class="sub">Your feedback goes straight to Chef. We read every answer.</p>
<a class="btn" href="/app">Get the FTR-DOSE app</a>
<a class="btn alt" href="/g/${esc(info.code)}">Back to the recipe</a>`));
  });
}

module.exports = { register, giftNo, makeCode, parse, urlFor, syncSheets, appScan, appSurvey, savable, savedRecipe, GiftError, BATCHES, TEST_CODE };
