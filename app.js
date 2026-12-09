// app.js
require("dotenv").config();

const express = require("express");
const axios = require("axios");
const path = require("path");
const session = require("express-session");
const PDFDocument = require("pdfkit");
const fs = require("fs");
const crypto = require("crypto");
const { addLoginAudit, PDF_DIR } = require("./utils/adminStore");
const storage = require("./storage");


// Optional require for nodemailer
let nodemailer = null;
try {
  nodemailer = require("nodemailer");
} catch (e) {
  console.warn(
    "'nodemailer' is not installed. Emails will be skipped. Run `npm i nodemailer` to enable emailing."
  );
}

const app = express();
const PORT = process.env.PORT || 5000;

// Base URLs and credentials
const LOGIN_URL = process.env.LOGIN_BASE_URL; // e.g. http://37.60.229.241:8085/service-uma
const DATA_URL = process.env.DATA_BASE_URL;   // e.g. http://37.60.229.241:8085/service-uma/grupoa
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASS = process.env.ADMIN_PASS;
const AI_BASE_URL = process.env.AI_BASE_URL || "http://127.0.0.1:5055";
// ✅ Current period (latest)
const CURRENT_PERIOD_ID = String(process.env.CURRENT_PERIOD_ID || "20262").replace(/[^0-9]/g, "");
// Upcoming admission semesters the simulator may also pick (comma-separated, e.g. "20271,20272").
const ADMISSION_PERIODS = String(process.env.ADMISSION_PERIODS || "20271")
  .split(",").map((p) => p.replace(/[^0-9]/g, "")).filter((p) => /^\d{5}$/.test(p));


// Logo path (for PDF)
const LOGO_PATH = path.join(__dirname, "public", "images", "logo.png");

// Boleta verification endpoint (rectification payments)
const BOLETA_URL =
  process.env.BOLETA_API_URL || (DATA_URL + "/rectification_payments");

// DEMO MODE: local presentation only. Off unless DEMO_MODE=true. Never touches real APIs/storage/mail.
const DEMO_MODE = String(process.env.DEMO_MODE || "").toLowerCase() === "true";
const demo = DEMO_MODE ? require("./demo") : null;
if (DEMO_MODE) console.warn("⚠️  DEMO_MODE is ON — login with code 'DEMO' uses fake data.");

// SIMULATOR MODE: for faculty. Login with the student code only (no DNI); read-only —
// no boleta check, nothing saved, no PDF, no email. Intended for the internal network only.
const SIMULATOR_MODE = String(process.env.SIMULATOR_MODE || "").toLowerCase() === "true";
if (SIMULATOR_MODE) console.warn("ℹ️  SIMULATOR_MODE is ON — faculty login by student code only; confirm is disabled.");

// Express setup
app.disable("x-powered-by");
app.set("views", path.join(__dirname, "views"));
app.set("view engine", "ejs");
app.set("trust proxy", 1);
// ✅ Global defaults for EJS variables (prevents "done is not defined")
app.use((req, res, next) => {
  res.locals.simulator = SIMULATOR_MODE;
  res.locals.currentPeriod = CURRENT_PERIOD_ID;
  res.locals.admissionPeriods = ADMISSION_PERIODS;
  res.locals.done = false;
  res.locals.doneMessage = null;
  res.locals.doneData = null;
  next();
});


app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.use(
  session({
    secret: process.env.SESSION_SECRET || "uma-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    },
  })
);
if (!process.env.SESSION_SECRET) {
  console.warn("⚠️  SESSION_SECRET is not set — using an insecure built-in default. Set it before going live.");
}
const adminRoutes = require("./routes/admin");
app.use("/admin", adminRoutes);


// Mail transport (no-reply)
const FROM_EMAIL =
  process.env.FROM_EMAIL || process.env.SMTP_USER || "noreply@uma.edu.pe";

// ✅ Normalize env vars properly + give a safe default host for Microsoft 365
const SMTP_HOST = process.env.SMTP_HOST || "smtp.office365.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";

// Build transporter only if nodemailer + creds exist
const mailer =
  nodemailer &&
  process.env.SMTP_USER &&
  process.env.SMTP_PASS &&
  nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,     // ✅ boolean
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },

    // ✅ Office365 on 587 uses STARTTLS
    requireTLS: true,
    tls: { minVersion: "TLSv1.2" },

    // ✅ prevent long hangs
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 20000,
  });

console.log("mailer configured:", mailer ? "yes" : "no");
console.log("ADMIN_PDF_TO exists:", process.env.ADMIN_PDF_TO ? "yes" : "no");
if (mailer) {
  console.log(
    "SMTP settings",
    JSON.stringify({
      host: process.env.SMTP_HOST,
      port: process.env.SMTP_PORT,
      secure: String(process.env.SMTP_SECURE),
      from: FROM_EMAIL,
    })
  );

  const shouldVerify = process.env.SMTP_VERIFY_ON_BOOT === "true";
  if (shouldVerify) {
    mailer.verify((err) => {
      if (err) console.error("SMTP verify failed:", err.message);
      else console.log("SMTP verify OK. From:", FROM_EMAIL);
    });
  } else {
    console.log("SMTP verify skipped (set SMTP_VERIFY_ON_BOOT=true to enable)");
  }
}


// Helpers
function jsonHeaders(token) {
  const h = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) h.Authorization = "Bearer " + token;
  return { headers: h };
}

async function upsertPortalState({ period_id, student_code, boleta_number, dni_last4 }) {
  await storage.upsertPortalState({ period_id, student_code, boleta_number: boleta_number || null, dni_last4: dni_last4 || null });
}

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return (
    req.ip ||
    req.connection?.remoteAddress ||
    req.socket?.remoteAddress ||
    req.connection?.socket?.remoteAddress ||
    null
  );
}


async function getPortalState(period_id, student_code) {
  return storage.getPortalState(period_id, student_code);
}

async function markPortalDone({ period_id, student_code, message, final_data }) {
  await storage.markPortalDone({ period_id, student_code, message, final_data });
}

async function upsertRectificationRequest(row) {
  await storage.upsertRectificationRequest(row);
}



function log(label, url, body) {
  console.log(`\n${label}\nURL: ${url}\nBODY: ${JSON.stringify(body)}`);
}

function fmtPeriod(p) {
  const s = String(p || "");
  return s.length === 5 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

function dayNameFromNumber(n) {
  const map = {
    1: "Lunes",
    2: "Martes",
    3: "Miércoles",
    4: "Jueves",
    5: "Viernes",
    6: "Sábado",
    7: "Domingo",
  };
  return map[n] || "";
}

function norm(s) {
  return String(s || "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
}

function stripAcc(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function normMod(m) {
  const t = stripAcc(String(m || "").toUpperCase().trim());
  if (t.includes("LAB") || t === "LBP" || t === "L") return "LABORATORIO PRESENCIAL";
  if (t.includes("VIRT") || t.includes("TEV")) return "TEORÍA VIRTUAL";
  if (
    t.includes("PRE") ||
    t.includes("TEP") ||
    t.includes("TEORIA PRESENCIAL") ||
    t.includes("TEORÍA PRESENCIAL")
  )
    return "TEORÍA PRESENCIAL";
  return t || "—";
}

function dayToNumber(d) {
  const k = stripAcc(String(d || "").toLowerCase());
  const map = {
    lunes: 1,
    martes: 2,
    miercoles: 3,
    miércoles: 3,
    jueves: 4,
    viernes: 5,
    viérnes: 5,
    sabado: 6,
    sábado: 6,
    domingo: 7,
  };
  return map[k] || 0;
}

function numberToDay(n) {
  const map = {
    1: "Lunes",
    2: "Martes",
    3: "Miércoles",
    4: "Jueves",
    5: "Viernes",
    6: "Sábado",
    7: "Domingo",
  };
  return map[n] || "—";
}

// Canonical day + time helpers
// The university sends hours as "17:10  18:50" (no dash). Show them as "17:10–18:50".
function formatHourRange(h) {
  const str = String(h || "").trim();
  const m = str.match(/(\d{1,2}):(\d{2})\D+(\d{1,2}):(\d{2})/);
  if (!m) return str.replace(/\s*-\s*/g, "–");
  const p = (n) => String(n).padStart(2, "0");
  return `${p(m[1])}:${m[2]}–${p(m[3])}:${m[4]}`;
}

function canonicalDayName(s) {
  const k = stripAcc(String(s || "")).toLowerCase();
  const map = {
    lunes: "Lunes",
    martes: "Martes",
    miercoles: "Miércoles",
    miércoles: "Miércoles",
    jueves: "Jueves",
    viernes: "Viernes",
    viérnes: "Viernes",
    sabado: "Sábado",
    sábado: "Sábado",
    domingo: "Domingo",
  };
  return map[k] || (s || "—");
}

function parseTimeRange(range) {
  const m = String(range || "").match(
    /(\d{1,2}):(\d{2}).*?(\d{1,2}):(\d{2})/
  );
  if (!m) return null;
  const a = +m[1] * 60 + +m[2];
  const b = +m[3] * 60 + +m[4];
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

function rangesOverlap(a, b) {
  return a && b && a.start < b.end && b.start < a.end;
}

function sameDayKey(d) {
  return stripAcc(String(d || "")).toLowerCase();
}

function normalizePeriodDigits(p) {
  return String(p || "").replace(/[^0-9]/g, "");
}

function asPeriodNumber(p) {
  const digits = normalizePeriodDigits(p);
  const n = Number(digits);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractArrayFromApi(payload) {
  if (!payload) return [];

  // ✅ MOST IMPORTANT: if API already returns an array
  if (Array.isArray(payload)) return payload;

  // common wrappers
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.rows)) return payload.rows;
  if (Array.isArray(payload.result)) return payload.result;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.items)) return payload.items;

  // sometimes nested: { data: { data: [...] } }
  if (payload.data && typeof payload.data === "object") {
    const nested = extractArrayFromApi(payload.data);
    if (nested.length) return nested;
  }

  return [];
}




function periodCandidates(rawPeriod) {
  const digits = normalizePeriodDigits(rawPeriod);
  const asNum = digits ? Number(digits) : null;
  const dashed = digits && digits.length === 5 ? `${digits.slice(0, 4)}-${digits.slice(4)}` : null;

  // try: number, digits-string, dashed-string
  const out = [];
  if (Number.isFinite(asNum) && asNum > 0) out.push(asNum);
  if (digits) out.push(digits);
  if (dashed) out.push(dashed);

  // also include rawPeriod if it's something else
  if (rawPeriod && !out.includes(rawPeriod)) out.push(rawPeriod);

  // remove duplicates (but keep type differences)
  return out.filter((v, i, arr) => arr.findIndex(x => x === v) === i);
}

async function postAdmin(req, url, body) {
  let tok = await ensureAdminToken(req);
  try {
    return await axios.post(url, body, jsonHeaders(tok));
  } catch (e) {
    const st = e?.response?.status;
    if (st === 401 || st === 403) {
      req.session.adminToken = null;
      tok = await ensureAdminToken(req);
      return await axios.post(url, body, jsonHeaders(tok));
    }
    throw e;
  }
}

async function postAdminWithPeriodFallback(req, url, baseBody, rawPeriod, label = "POST") {
  const candidates = periodCandidates(rawPeriod);
  let lastErr = null;

  for (const p of candidates) {
    const body = { ...baseBody, period: p };
    log(`${label} (period=${String(p)})`, url, body);

    try {
      return await postAdmin(req, url, body);
    } catch (e) {
      lastErr = e;

      const st = e?.response?.status;
      const errors =
        e?.response?.data?.data?.errors ||
        e?.response?.data?.errors ||
        null;

      // Only retry another format if the API specifically complains about "period"
      if (st === 422 && errors && errors.period) {
        continue;
      }

      // Otherwise don't hide the real error
      throw e;
    }
  }

  throw lastErr || new Error("All period formats failed");
}


/**
 * ✅ Ensure admin token exists (and re-login if needed)
 */
async function ensureAdminToken(req) {
  let adminToken = req.session && req.session.adminToken;
  if (adminToken) return String(adminToken);

  const adminLoginUrl = LOGIN_URL + "/login";
  log("Admin login (ensureAdminToken)", adminLoginUrl, {
    email: ADMIN_EMAIL,
    password: "***",
  });

  const admin = await axios.post(
    adminLoginUrl,
    { email: ADMIN_EMAIL, password: ADMIN_PASS },
    jsonHeaders()
  );

  adminToken = admin.data && admin.data.access_token;
  if (!adminToken) throw new Error("Admin login failed (no token).");

  req.session.adminToken = String(adminToken);
  return String(adminToken);
}

async function autoVerifyBoletaForStudent(req) {
  const student = req.session.student;
  const profile = req.session.profile;

  if (!student || !profile) return { ok: false, ticket: null };

  const normalizeTicketKey = (s) =>
    String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

  const normalizeIdKey = (s) =>
    String(s || "").replace(/[^0-9]/g, "");

  const normalizePeriodDigits = (s) =>
    String(s || "").replace(/[^0-9]/g, "");

  // ensure admin token
  await ensureAdminToken(req);

  const rawPeriod = CURRENT_PERIOD_ID; // ✅ always verify against latest period

  const periodDigits = normalizePeriodDigits(rawPeriod);
  if (!periodDigits) return { ok: false, ticket: null };

  // call API (same as verify-boleta but without ticket)
  const resp = await postAdminWithPeriodFallback(
    req,
    BOLETA_URL,
    {},
    rawPeriod,
    "Auto boleta verification"
  );

  const rows = extractArrayFromApi(resp.data || {});
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, ticket: null };

  const myPeriod = normalizeIdKey(CURRENT_PERIOD_ID);

  const myCode = normalizeIdKey(student.codigo);
  const myDni = normalizeIdKey(profile.dni || student.dni || "");

  const match = rows.find((r) => {
    const rPeriod = normalizeIdKey(r.period);
    const rCode = normalizeIdKey(r.codAlu || r.codigo || r.code || r.c_codalu);
    const rDni = normalizeIdKey(r.dni || "");

    const sameStudent =
      (myCode && rCode && rCode === myCode) ||
      (myDni && rDni && rDni === myDni);

    return rPeriod === myPeriod && sameStudent;
  });

  if (!match) return { ok: false, ticket: null };

  const ticketRaw =
    match.number_ticket ||
    match.numberTicket ||
    match.boleta ||
    match.numBoleta ||
    match.nroBoleta ||
    "";

  const ticket = normalizeTicketKey(ticketRaw);

  return { ok: true, ticket: ticket || null };
}

function normalizeCourseNumberRows(rows) {
  const arr = Array.isArray(rows) ? rows : [];

  return arr.map((r) => {
    const groupCode =
      r.courseGroup ||
      r.course_group ||
      r.group ||
      r.section ||
      r.courseGroupCode ||
      r.course_group_code ||
      "";

    const numberEnrolledRaw =
      r.number_enrolled ?? r.numberEnrolled ?? r.enrolled ?? r.matriculados ?? 0;
    const totalVacationsRaw =
      r.total_vacations ??
      r.totalVacations ??
      r.total_vacantes ??
      r.totalVacantes ??
      r.vacantes ??
      0;

    const number_enrolled = Number(numberEnrolledRaw);
    const total_vacations = Number(totalVacationsRaw);

    const enrolledOk = Number.isFinite(number_enrolled) ? number_enrolled : 0;
    const vacOk = Number.isFinite(total_vacations) ? total_vacations : 0;

    // ✅ AVAILABLE = vacantes - matriculados
    const vacancies_left = Math.max(0, vacOk - enrolledOk);

    return {
      period: r.period,
      facultyCode: r.facultyCode,
      specialtyCode: r.specialtyCode,
      plan: r.plan,
      modalityCode: r.modalityCode,
      courseCode: r.courseCode,
      groupCode,

      number_enrolled: enrolledOk,
      total_vacations: vacOk,
      vacancies_left,
      is_full: vacancies_left <= 0,

      raw: r,
    };
  });
}


/**
 * The university system returns ONE ROW PER SPECIALTY for each group (the same group "M1" can
 * appear for S1, S2, S6 ...). Add them up so every group has a single, correct line.
 * Capacity 0 means "no capacity registered" (not "zero seats"), so it is reported as unknown
 * (capacity_known=false) instead of being treated as full.
 */
function aggregateVacancyRows(rows) {
  const normalized = normalizeCourseNumberRows(rows);
  const byGroup = new Map();
  normalized.forEach((r) => {
    const k = norm(r.groupCode);
    if (!k) return;
    let a = byGroup.get(k);
    if (!a) {
      a = {
        period: r.period,
        courseCode: r.courseCode,
        groupCode: r.groupCode,
        number_enrolled: 0,
        total_vacations: 0,
        programs: 0,
      };
      byGroup.set(k, a);
    }
    a.number_enrolled += r.number_enrolled;
    a.total_vacations += r.total_vacations;
    a.programs += 1;
  });
  return Array.from(byGroup.values()).map((a) => {
    const capacity_known = a.total_vacations > 0;
    const vacancies_left = capacity_known
      ? Math.max(0, a.total_vacations - a.number_enrolled)
      : null;
    return {
      ...a,
      capacity_known,
      vacancies_left,
      is_full: capacity_known && vacancies_left <= 0,
    };
  });
}

/**
 * ✅ Build a quick map by group for merging into /available results
 */
async function getVacancyMapForCourse(req, period, courseCode) {
  const url = DATA_URL + "/course-number-enrolled";
  const rawPeriod = String(period || "");
  const courseCodeClean = String(courseCode || "").trim();

  const resp = await postAdminWithPeriodFallback(
    req,
    url,
    { courseCode: courseCodeClean },
    rawPeriod,
    "Fetch vacancies (admin)"
  );

  const payload = resp.data || {};
  const rows = extractArrayFromApi(payload);

  const normalized = aggregateVacancyRows(rows);

  const map = {};
  normalized.forEach((x) => {
    const k = norm(x.groupCode);
    if (!k) return;
    map[k] = x;
  });

  return { normalized, map };
}


// Student's academic ciclo (e.g. 5 -> "V"). The profile API's field name is not documented,
// so try the usual names; otherwise use the most common ciclo among the enrolled courses.
const CYCLE_KEYS = ["cycle","ciclo","studentCycle","currentCycle","academicCycle","cicloActual","ciclo_actual",
  "c_ciclo","n_ciclo","nciclo","cycleNumber","cycle_number","level","nivel","semesterNumber"];
function cleanCycle(v) {
  if (v === undefined || v === null) return "";
  const t = String(v).trim();
  if (!t || /^\d{5,}$/.test(t)) return ""; // ignore period codes like 20261
  return t;
}
function pickStudentCycle(info) {
  if (!info || typeof info !== "object") return "";
  for (const k of CYCLE_KEYS) { const c = cleanCycle(info[k]); if (c) return c; }
  return "";
}
function cycleFromCourses(list) {
  const counts = {};
  (list || []).forEach((s) => {
    const c = cleanCycle(s && (s.courseCycle ?? s.cycle ?? s.ciclo ?? s.c_ciclo));
    if (c) counts[c] = (counts[c] || 0) + 1;
  });
  const keys = Object.keys(counts);
  if (!keys.length) return "";
  keys.sort((a, b) => counts[b] - counts[a] || (Number(b) || 0) - (Number(a) || 0));
  return keys[0];
}
function fmtCycle(c) {
  const t = cleanCycle(c);
  const n = Number(t);
  if (!Number.isInteger(n) || n < 1 || n > 20) return t;
  const R = ["","I","II","III","IV","V","VI","VII","VIII","IX","X","XI","XII","XIII","XIV","XV","XVI","XVII","XVIII","XIX","XX"];
  return R[n];
}

// ===== Earlier rectifications (display only: never blocks or changes payment) =====
// Semesters before `current` for the last `years` years, newest first, e.g. 20261 -> 20252, 20251, ...
function earlierPeriods(current, years = 3) {
  const cur = String(current || "").replace(/[^0-9]/g, "");
  if (!/^\d{5}$/.test(cur)) return [];
  const y0 = Number(cur.slice(0, 4));
  const out = [];
  for (let y = y0; y >= y0 - years; y--) {
    for (const t of [2, 1]) { const v = `${y}${t}`; if (v < cur) out.push(v); }
  }
  return out;
}

// Looks in (a) the portal's own saved requests and (b) the university's rectification
// payments (boletas) for each earlier semester. Returns { periods: ["20252", ...], failed: [...] }.
async function findPastRectifications(req, { code, dni, currentPeriod }) {
  const digits = (s) => String(s || "").replace(/[^0-9]/g, "");
  const cur = digits(currentPeriod);
  const myCode = digits(code);
  const myDni = digits(dni);
  const found = new Set();
  const failed = [];

  const fromPortal = (async () => {
    try {
      if (typeof storage.listStudentRectifications !== "function") return;
      const rows = await storage.listStudentRectifications(String(code));
      rows.forEach((r) => { const p = digits(r.period_id); if (p.length === 5 && p < cur) found.add(p); });
    } catch (e) {
      console.warn("Past rectifications (portal) failed:", e?.message || e);
      failed.push("portal");
    }
  })();

  const fromPayments = earlierPeriods(cur).map(async (p) => {
    try {
      const resp = await postAdminWithPeriodFallback(req, BOLETA_URL, {}, p, `Past boleta check ${p}`);
      const rows = extractArrayFromApi(resp.data || {});
      const hit = (Array.isArray(rows) ? rows : []).some((r) => {
        const rCode = digits(r.codAlu || r.codigo || r.code || r.c_codalu);
        const rDni = digits(r.dni);
        const same = (myCode && rCode === myCode) || (myDni && rDni === myDni);
        const rPeriod = digits(r.period);
        return same && (!rPeriod || rPeriod === p);
      });
      if (hit) found.add(p);
    } catch (e) {
      console.warn(`Past rectifications (payments ${p}) failed:`, e?.message || e);
      failed.push(p);
    }
  });

  const all = Promise.all([fromPortal, ...fromPayments]).then(() => "done");
  const timeout = new Promise((r) => setTimeout(() => r("timeout"), 12000));
  if ((await Promise.race([all, timeout])) === "timeout") failed.push("timeout");

  return { periods: [...found].sort().reverse(), failed };
}

// Text for the student card.
function fmtPastRectifications(h) {
  if (!h) return "";
  if (h.periods.length) return "Sí · " + h.periods.map(fmtPeriod).join(", ");
  if (h.failed.length) return "No se pudo verificar";
  return "No";
}

// Extract the courses map from API payload
function extractCoursesMap(root) {
  if (!root || typeof root !== "object") return {};
  if (root.courseList && typeof root.courseList === "object")
    return root.courseList;

  const wrappers = [
    "data",
    "result",
    "payload",
    "available",
    "availableCourses",
    "items",
    "courses",
  ];
  for (const w of wrappers) {
    const obj = root[w];
    if (
      obj &&
      typeof obj === "object" &&
      obj.courseList &&
      typeof obj.courseList === "object"
    ) {
      return obj.courseList;
    }
  }

  const metaKey =
    /^(period|student|specialty|status|message|code|.*_code|.*_id)$/i;
  const keys = Object.keys(root);
  const plausible = keys.filter((k) => !metaKey.test(k));
  if (plausible.length) {
    const sample = root[plausible[0]];
    if (
      sample &&
      typeof sample === "object" &&
      ("groups" in sample || "courseName" in sample)
    ) {
      return plausible.reduce((acc, k) => {
        acc[k] = root[k];
        return acc;
      }, {});
    }
  }
  return {};
}

// Flatten available for UI
function flattenAvailable(coursesMap) {
  const out = [];
  const codes = Object.keys(coursesMap || {});

  for (const code of codes) {
    const courseObj = coursesMap[code] || {};
    const name = courseObj.courseName || "";
    const theCycle = courseObj.courseCycle || null;
    const groups = courseObj.groups || {};

    const groupEntries = Array.isArray(groups)
      ? groups.map((g) => [g.courseGroup || g.group || g.section || "", g])
      : Object.entries(groups);

    const groupMap = {};
    let courseHasTheory = false;
    let courseHasLab = false;

    for (const [gKey, gRaw] of groupEntries) {
      const g = gRaw || {};
      const groupCode = g.courseGroup || g.group || g.section || gKey;
      if (!groupCode) continue;

      const mapKey = norm(groupCode);
      if (!groupMap[mapKey]) {
        groupMap[mapKey] = {
          groupCode,
          sessions: [],
        };
      }

      const sessions = Array.isArray(g.sessions)
        ? g.sessions
        : Array.isArray(g)
          ? g
          : [];

      sessions.forEach((s) => {
        const day = s.dayName || dayNameFromNumber(s.day);
        const start = s.start || s.hourStart || s.hourIni || "";
        const end = s.end || s.hourEnd || s.hourFin || "";
        const modalityRaw = s.modality || g.modality || courseObj.modality || "";
        const modalityNorm = normMod(modalityRaw);

        let type = "O";
        if (modalityNorm.includes("LABORATORIO")) type = "L";
        else if (
          modalityNorm.includes("TEORÍA") ||
          modalityNorm.includes("TEORIA") ||
          modalityNorm.includes("VIRTUAL")
        )
          type = "T";

        if (type === "T") courseHasTheory = true;
        if (type === "L") courseHasLab = true;

        groupMap[mapKey].sessions.push({
          day,
          start,
          end,
          modality: modalityRaw,
          modalityNorm,
          type,
        });
      });
    }

    const requirePair = courseHasTheory && courseHasLab;

    Object.values(groupMap).forEach((gInfo) => {
      const hasT = gInfo.sessions.some((s) => s.type === "T");
      const hasL = gInfo.sessions.some((s) => s.type === "L");

      if (requirePair && !(hasT && hasL)) {
        return;
      }

      const pieces = gInfo.sessions.map((s) => {
        const t = [s.start, s.end].filter(Boolean).join("–");
        const modSuffix = s.modality ? ` (${s.modality})` : "";
        return `${s.day} ${t}${modSuffix}`;
      });

      const first = gInfo.sessions[0] || {};
      out.push({
        courseCode: code,
        courseName: name,
        courseCycle: theCycle,
        groupCode: gInfo.groupCode,
        scheduleText: pieces.join(" • "),
        modality: first.modality || "",
        teacherName: "—",
        day: "",
        hour: "",
        sessions: gInfo.sessions,

        // ✅ new fields (merged later in /available)
        number_enrolled: null,
        total_vacations: null,
        capacity_known: false,
        vacancies_left: null,
        is_full: false,
      });
    });
  }

  out.sort((a, b) => String(a.groupCode).localeCompare(String(b.groupCode)));
  return out;
}

// Flatten available for AI
function flattenAvailableForAI(coursesMap) {
  const out = {};
  Object.keys(coursesMap || {}).forEach((code) => {
    const courseObj = coursesMap[code] || {};
    const groups = courseObj.groups || {};
    const groupEntries = Array.isArray(groups)
      ? groups.map((g) => [g.courseGroup || g.group || g.section || "", g])
      : Object.entries(groups);

    const rows = [];
    groupEntries.forEach(([gKey, gRaw]) => {
      const g = gRaw || {};
      const group = g.courseGroup || g.group || g.section || gKey;
      const sessions = Array.isArray(g.sessions) ? g.sessions : [];

      if (!sessions.length) {
        rows.push({
          courseCode: code,
          courseName: courseObj.courseName || "",
          group,
          day: "",
          time: "",
          teacherName: g.teacherName || "",
          modality: g.modality || "",
        });
      } else {
        sessions.forEach((s) => {
          const day = s.dayName || dayNameFromNumber(s.day);
          const time = (s.hour ||
            s.time ||
            s.schedule ||
            `${s.start || ""}-${s.end || ""}`
          ).replace(/\s+–\s+|\s+-\s+| – | - /g, "-");
          rows.push({
            courseCode: code,
            courseName: courseObj.courseName || "",
            group,
            day,
            time,
            teacherName: s.teacherName || g.teacherName || "",
            modality: s.modality || g.modality || courseObj.modality || "",
          });
        });
      }
    });

    out[code] = rows;
  });
  return out;
}

function pickBestKey(requestedCode, keys) {
  const nReq = norm(requestedCode);
  if (!nReq) return null;
  for (const k of keys) if (norm(k) === nReq) return k;
  for (const k of keys)
    if (norm(k).startsWith(nReq) || nReq.startsWith(norm(k))) return k;
  for (const k of keys)
    if (norm(k).includes(nReq) || nReq.includes(norm(k))) return k;
  return null;
}

// Collect PDFDocument into Buffer
function pdfToBuffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on("data", (d) => chunks.push(d));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.end();
  });
}

async function requireVerifiedStudent(req, res, next) {
  const s = req.session?.student;
  const profile = req.session?.profile;

  // Not logged in
  if (!s || !profile) {
    if (req.accepts("html")) return res.redirect("/");
    return res.status(401).json({ error: "not_logged_in" });
  }

  // Already verified
  if (req.session.boletaVerified) return next();

  // If session lost the flag, auto-verify again
  try {
    const { ok, ticket } = await autoVerifyBoletaForStudent(req);
    req.session.boletaVerified = ok;
    req.session.boletaNumber = ticket || null;

    if (ok) return next();
  } catch (e) {
    console.error("autoVerifyBoletaForStudent failed:", e?.message || e);
  }

  // Still not verified => block access and force login again
  if (req.accepts("html")) return res.redirect("/?err=boleta");
  return res.status(403).json({ error: "boleta_not_verified" });
}



// Health check
app.get("/healthz", (_, res) => res.status(200).send("ok"));

// Refreshing the page after login lands on GET /login (the form posts there): send people to the form
app.get("/login", (_, res) => res.redirect("/"));

// Root: login form or main portal (rendered by EJS)
app.get("/", (_, res) => {
  res.render("index", {
    firstName: null,
    lastName: null,
    studentId: null,
    semester: null,
    department: null,
    schedules: [],
    available: [],
    dni: null,
    email_institucional: null,
    phone: null,
    facultyName: null,
    specialtyName: null,
    facultyCode: null,
    specialtyCode: null,
    gender: null,
    age: null,
    mode: null,
    period: null,
    periodCode: null,
    error: null,
  });
});

// Rate limit on login: stops anyone from walking through student codes (simulator) or guessing.
const { rateLimit } = require("./utils/rateLimit");
const loginLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: Number(process.env.LOGIN_RATE_MAX || 60),
  onLimit: (req, res, wait) =>
    res.status(429).render("index", {
      firstName: null, lastName: null, studentId: null, semester: null, department: null,
      schedules: [], available: [], dni: null, email_institucional: null, phone: null,
      facultyName: null, specialtyName: null, facultyCode: null, specialtyCode: null,
      gender: null, age: null, mode: null, period: null, periodCode: null,
      error: `Demasiados intentos. Vuelve a intentarlo en ${Math.ceil(wait / 60)} minuto(s).`,
    }),
});

// Login: student + admin + profile + schedules, then show boleta screen
app.post("/login", loginLimiter, async (req, res) => {
  const codigo = req.body.codigo;
  let dni = req.body.dni;

  // Demo login (fake student, no external calls)
  if (DEMO_MODE && String(codigo || "").trim().toUpperCase() === demo.DEMO_CODE) {
    const p = { ...demo.profile, period: CURRENT_PERIOD_ID, profilePeriod: CURRENT_PERIOD_ID };
    req.session.demo = true;
    req.session.simulator = SIMULATOR_MODE;
    req.session.student = {
      token: "demo-token", codigo: demo.DEMO_CODE, dni: p.dni,
      defaultPeriod: CURRENT_PERIOD_ID, name: "Estudiante Demo",
    };
    req.session.profile = p;
    req.session.enrolled = demo.enrolled;
    req.session.firstName = "Estudiante";
    req.session.lastName = "Demo";
    req.session.boletaVerified = true;
    req.session.boletaNumber = "DEMO-0001";
    return res.render("index", {
      firstName: "Estudiante", lastName: "Demo", studentId: demo.DEMO_CODE,
      semester: fmtPeriod(CURRENT_PERIOD_ID), department: p.specialtyName,
      cycle: fmtCycle(p.cycle),
      pastRectifications: "No",
      schedules: demo.enrolled, available: [],
      dni: SIMULATOR_MODE ? "" : p.dni,
      email_institucional: SIMULATOR_MODE ? "" : p.email_institucional,
      phone: SIMULATOR_MODE ? "" : p.phone,
      facultyName: p.facultyName, specialtyName: p.specialtyName,
      facultyCode: p.facultyCode, specialtyCode: p.specialtyCode,
      gender: p.gender, age: p.age, mode: p.mode,
      period: p.period, periodCode: p.periodCode, error: null,
    });
  }

  try {
    // 0) Simulator: faculty only type the student code. Look up the DNI server-side
    //    (admin token) so the normal student login below still works. The DNI is never shown.
    if (SIMULATOR_MODE) {
      const lookupCode = String(codigo || "").trim();
      if (!/^[0-9A-Za-z-]{3,20}$/.test(lookupCode)) throw new Error("Invalid student code.");
      const pre = await postAdmin(req, DATA_URL + "/student", { code: lookupCode });
      const preInfo = pre.data && pre.data.data;
      if (!preInfo || !preInfo.dni) throw new Error("Student not found or has no DNI on file.");
      dni = String(preInfo.dni);
    }

    // 1) Student login
    const loginAlumnoUrl = LOGIN_URL + "/login-alumno";
    log("Student login", loginAlumnoUrl, { codigo, dni });
    const stud = await axios.post(
      loginAlumnoUrl,
      { codigo, dni },
      jsonHeaders()
    );
    const studentToken = stud.data && stud.data.access_token;
    const periodCode = stud.data && stud.data.periodCode;
    const studentCode =
      (stud.data && stud.data.user && stud.data.user.c_codalu) ||
      String(codigo);
    if (!studentToken) throw new Error("Student login failed (no token).");

    const code = String(studentCode);

    try {
      await addLoginAudit({
        at: new Date().toISOString(),
        student_code: String(code),
        status: SIMULATOR_MODE ? "SIMULATION" : "SUCCESS",
        ip: getClientIp(req),
        ua: req.headers["user-agent"] || "",
      });
    } catch (e) {
      console.warn("addLoginAudit failed:", e?.message || e);
    }

    const periodFromLogin = String(periodCode || "");

    // 2) Admin login for grupoa endpoints
    // (store in session, also used later)
    req.session.adminToken = null;
    const adminToken = await ensureAdminToken(req);

    // 3) Profile
    const profileUrl = DATA_URL + "/student";
    const profileBody = { code, period: periodFromLogin || undefined };
    log("Profile fetch", profileUrl, profileBody);
    const prof = await axios.post(
      profileUrl,
      profileBody,
      jsonHeaders(adminToken)
    );
    const info = prof.data && prof.data.data;
    if (!info) throw new Error("Profile endpoint returned no data.");
    // Field names only (no values) — shows which key carries the student's ciclo.
    console.log("Profile fields:", Object.keys(info).join(", "));

    const firstName = info.name || info.c_nomalu || "";
    const lastName = info.lastname || info.c_apealu || "";
    const fullName = `${firstName} ${lastName}`.trim();

    const profileOut = {
      dni: info.dni || "",
      email_institucional: info.email_institucional || "",
      phone: info.phone || "",
      facultyName: info.facultyName || "",
      specialtyName: info.specialtyName || "",
      facultyCode: info.facultyCode || "",
      specialtyCode: info.specialtyCode || "",
      gender: info.gender || "",
      age: info.age !== undefined && info.age !== null ? String(info.age) : "",
      mode: info.mode || "",
      period: String(info.period || periodFromLogin || ""),
      periodCode: info.periodCode || "",

      // ✅ NEW (these are likely required by course-number-enrolled)
      plan: info.plan ?? info.planCode ?? info.plan_code ?? null,
      modalityCode: info.modalityCode ?? info.modality_code ?? info.modeCode ?? info.mode_code ?? null,
      cycle: pickStudentCycle(info),
    };
    // ✅ Rectification period controlled by portal, not by profile API
// Profile API may return the previous academic period, but rectification is checked by CURRENT_PERIOD_ID.
// Simulator only: faculty may pick another cycle (5 digits, e.g. 20261). Students always get the current one.
const pickedPeriod = SIMULATOR_MODE ? String((req.body && req.body.periodo) || "").replace(/[^0-9]/g, "") : "";
const portalPeriod = /^\d{5}$/.test(pickedPeriod) ? pickedPeriod : CURRENT_PERIOD_ID;
const profilePeriodDigits = String(profileOut.period || "").replace(/[^0-9]/g, "");

console.log(
  "Profile period:",
  profilePeriodDigits || "(empty)",
  "| Portal rectification period:",
  portalPeriod
);

// Keep original profile period for reference, but use portal period for this rectification flow
profileOut.profilePeriod = profileOut.period;
profileOut.period = portalPeriod;

    // 4) Enrolled schedules
    const schedulesUrl = DATA_URL + "/course-schedules";
    const schBody = { code, period: portalPeriod };
    log("Course schedules", schedulesUrl, schBody);
    const sch = await axios.post(
      schedulesUrl,
      schBody,
      jsonHeaders(adminToken)
    );
    const list = sch?.data && Array.isArray(sch.data.data) ? sch.data.data : [];

    const schedules = (list || []).map((s) => {
  // Try to detect nested sessions (some APIs return sessions instead of day/hour)
  const sessionsRaw =
    (Array.isArray(s.sessions) && s.sessions) ||
    (Array.isArray(s.schedules) && s.schedules) ||
    (Array.isArray(s.details) && s.details) ||
    (Array.isArray(s.detalle) && s.detalle) ||
    [];

  const sessions = sessionsRaw
    .map((x) => {
      const dayRaw =
        x.dayName ||
        x.day_name ||
        x.dia ||
        x.day ||
        (Number.isFinite(Number(x.dayNumber)) ? dayNameFromNumber(Number(x.dayNumber)) : null) ||
        (Number.isFinite(Number(x.day)) ? dayNameFromNumber(Number(x.day)) : null);

      const start = x.start || x.hourStart || x.hourIni || x.horaInicio || x.horaIni;
      const end = x.end || x.hourEnd || x.hourFin || x.horaFin;

      const hourRaw =
        x.hour ||
        x.time ||
        x.schedule ||
        x.horario ||
        (start && end ? `${start}-${end}` : null);

      if (!dayRaw || !hourRaw) return null;

      return {
        day: canonicalDayName(dayRaw),
        hour: formatHourRange(hourRaw),
        modality: x.modality || s.modality || s.modalityDescription || "—",
        teacherName: x.teacherName || s.teacherName || "—",
      };
    })
    .filter(Boolean);

  // Top-level day/hour fallback (if API gives them directly)
const topDayRaw =
    s.DAY ||
    s.dayName ||
    s.day_name ||
    s.dia ||
    s.day ||
    (Number.isFinite(Number(s.dayNumber)) ? dayNameFromNumber(Number(s.dayNumber)) : null) ||
    (Number.isFinite(Number(s.day)) ? dayNameFromNumber(Number(s.day)) : null);

  const topStart = s.start || s.hourStart || s.hourIni || s.horaInicio || s.horaIni;
  const topEnd = s.end || s.hourEnd || s.hourFin || s.horaFin;

const topHourRaw =
    s.HOUR ||
    s.hour ||
    s.time ||
    s.schedule ||
    s.horario ||
    (topStart && topEnd ? `${topStart}-${topEnd}` : null);

  // Use top-level if present, else use first session
  const day = canonicalDayName(topDayRaw || sessions[0]?.day || "—");
  const hour = formatHourRange(topHourRaw || sessions[0]?.hour || "—");

  return {
    courseCode: s.courseCode || s.c_codcur || "—",
    courseName: s.courseName || s.c_descur || "—",
    groupCode: s.groupCode || s.courseGroup || s.group || s.section || "—",
    modality: s.modality || s.modalityDescription || "—",
    day,
    hour,
    teacherName: s.teacherName || "—",
    credits: Number(s.credits || s.credit || 0),
    period: String(s.periodCode || s.period || profileOut.period || ""),
    sessions, // ✅ keep this for the timetable renderer
  };
});

    // Save session
    req.session.student = {
      token: String(studentToken),
      codigo: code,
      dni: String(dni || ""),
      defaultPeriod: String(profileOut.period || periodFromLogin || ""),
      name: fullName,
    };
    if (!profileOut.cycle) profileOut.cycle = cycleFromCourses(list);
    console.log("Student ciclo:", profileOut.cycle || "(not found)");
    req.session.profile = profileOut;
    req.session.simulator = SIMULATOR_MODE;
    req.session.enrolled = schedules;
    req.session.firstName = firstName;
    req.session.lastName = lastName;

    // ✅ Auto verify boleta during login (no user input)
    // Simulator: no payment check (first rectification is free; simulation never needs a boleta)
    const { ok, ticket } = SIMULATOR_MODE
      ? { ok: true, ticket: "SIMULACION" }
      : await autoVerifyBoletaForStudent(req);
    req.session.boletaVerified = ok;
    req.session.boletaNumber = ticket || null;

    // =========================
    // ✅ Supabase portal_state check (after boleta verification)
    // =========================
    const period_id = CURRENT_PERIOD_ID;
    const student_code = String(code);
    const dni_last4 = String(profileOut.dni || dni || "").slice(-4) || null;

    // If no boleta => don't create portal_state; just block as you already do
    if (ok && !SIMULATOR_MODE) {
      await upsertPortalState({
        period_id,
        student_code,
        boleta_number: ticket || "—",
        dni_last4,
      });

      const ps = await getPortalState(period_id, student_code);

      // ✅ If DONE => block login and show details/message
      if (ps && ps.status === "DONE") {
        req.session.destroy(() => { });
        return res.render("index", {
          firstName: null,
          lastName: null,
          studentId: null,
          semester: null,
          department: null,
          schedules: [],
          available: [],
          dni: null,
          email_institucional: null,
          phone: null,
          facultyName: null,
          specialtyName: null,
          facultyCode: null,
          specialtyCode: null,
          gender: null,
          age: null,
          mode: null,
          period: null,
          periodCode: null,
          error: null,
          done: true,
          doneMessage:
            ps.message ||
            "Tu solicitud ya fue enviada. No puedes ingresar nuevamente.",
          doneData: ps.final_data || {},
        });
      }
    }


    // ❌ If no boleta exists for this student+period, block access (NO boleta page)
    if (!ok) {
      req.session.destroy(() => { });
      return res.render("index", {
        firstName: null,
        lastName: null,
        studentId: null,
        semester: null,
        department: null,
        schedules: [],
        available: [],
        dni: null,
        email_institucional: null,
        phone: null,
        facultyName: null,
        specialtyName: null,
        facultyCode: null,
        specialtyCode: null,
        gender: null,
        age: null,
        mode: null,
        period: null,
        periodCode: null,
        error:
          "No se encontró una boleta válida para este periodo y código. Contacta con soporte.",
      });
    }

    // Earlier semesters: has this student rectified before? (display only)
    const past = await findPastRectifications(req, {
      code, dni: profileOut.dni || dni, currentPeriod: portalPeriod,
    });
    console.log("Past rectifications:", past.periods.join(", ") || "none",
      past.failed.length ? `| not checked: ${past.failed.join(", ")}` : "");
    req.session.pastRectifications = past;

    // ✅ If ok, go directly to portal (index)
    return res.render("index", {
      firstName,
      lastName,
      studentId: code,
      semester: fmtPeriod(profileOut.period),
      department: profileOut.specialtyName,
      cycle: fmtCycle(profileOut.cycle),
      pastRectifications: fmtPastRectifications(past),
      schedules,
      available: [],
      dni: SIMULATOR_MODE ? "" : profileOut.dni,
      // Simulator: faculty only need the academic data — no contact details.
      email_institucional: SIMULATOR_MODE ? "" : profileOut.email_institucional,
      phone: SIMULATOR_MODE ? "" : profileOut.phone,
      facultyName: profileOut.facultyName,
      specialtyName: profileOut.specialtyName,
      facultyCode: profileOut.facultyCode,
      specialtyCode: profileOut.specialtyCode,
      gender: profileOut.gender,
      age: profileOut.age,
      mode: profileOut.mode,
      period: profileOut.period,
      periodCode: profileOut.periodCode,
      error: null,
    });

  } catch (err) {
    try {
      await addLoginAudit({
        at: new Date().toISOString(),
        student_code: String(req.body?.codigo || ""),
        status: "FAIL",
        ip: getClientIp(req),
        ua: req.headers["user-agent"] || "",
      });
    } catch (e) {
      console.warn("addLoginAudit failed:", e?.message || e);
    }

    console.error(
      "Login error:",
      err.response && err.response.status,
      err.response ? err.response.data : err.message

    );
    return res.render("index", {
      firstName: null,
      lastName: null,
      studentId: SIMULATOR_MODE ? String((req.body && req.body.codigo) || "").replace(/[^0-9A-Za-z-]/g, "").slice(0, 20) : null,
      semester: null,
      department: null,
      schedules: [],
      available: [],
      dni: null,
      email_institucional: null,
      phone: null,
      facultyName: null,
      specialtyName: null,
      facultyCode: null,
      specialtyCode: null,
      gender: null,
      age: null,
      mode: null,
      period: SIMULATOR_MODE ? String((req.body && req.body.periodo) || "").replace(/[^0-9]/g, "") || null : null,
      periodCode: null,
      error: SIMULATOR_MODE
        ? ((err.response && err.response.status >= 500) || !err.response
            ? "El sistema de la universidad no está respondiendo (error de su servidor). El código puede estar bien: intenta de nuevo más tarde."
            : "No se pudo cargar al estudiante. Revisa que el código sea correcto.")
        : "Error al iniciar sesión u obtener datos. Revisa tus credenciales.",
    });
  }
});

/* ------------ verify boleta after login ------------ */
app.post("/verify-boleta", (req, res) => {
  return res.redirect("/"); // not used anymore
});


// AJAX: available groups for one course (+ vacancies merge)
app.post("/available", requireVerifiedStudent, async (req, res) => {
  try {
    const s = req.session.student;
    if (!s || !s.token) return res.status(401).json({ error: "not_logged_in" });

    const period = String((req.body && req.body.period) || s.defaultPeriod || "");
    const courseCode = (req.body && req.body.courseCode) || "";

    if (req.session.demo) {
      const filtered = flattenAvailable(
        demo.coursesMap[courseCode] ? { [courseCode]: demo.coursesMap[courseCode] } : {}
      ).map((g) => {
        const rec = aggregateVacancyRows(demo.vacancyRows(courseCode)).find(
          (x) => norm(x.groupCode) === norm(g.groupCode)
        );
        return rec
          ? { ...g, number_enrolled: rec.number_enrolled, total_vacations: rec.total_vacations,
              capacity_known: rec.capacity_known, vacancies_left: rec.vacancies_left, is_full: rec.is_full }
          : g;
      });
      return res.json({ data: filtered, courseKeys: Object.keys(demo.coursesMap),
        bestKey: courseCode, requestedCode: courseCode, usedCourseCode: courseCode });
    }

    const body = { codigo: s.codigo, period };
    if (s.dni) body.dni = s.dni;

    const saUrl = LOGIN_URL + "/student/schedule-available";
    log("Schedule available (student token, RAW JSON)", saUrl, body);

    const sa = await axios.post(saUrl, body, jsonHeaders(s.token));

    const root = (sa.data && sa.data.data) || sa.data;
    const coursesMap = extractCoursesMap(root);
    const theKeys = Object.keys(coursesMap || {});
    const bestKey = pickBestKey(courseCode, theKeys);

    let filtered = [];
    const usedCourseCode = bestKey || courseCode;

    if (bestKey && coursesMap[bestKey]) {
      filtered = flattenAvailable({ [bestKey]: coursesMap[bestKey] });
    } else if (coursesMap[courseCode]) {
      filtered = flattenAvailable({ [courseCode]: coursesMap[courseCode] });
    }

    // ✅ NEW: merge vacancies info into each turno row
    if (filtered.length && usedCourseCode) {
      try {
        const { map } = await getVacancyMapForCourse(req, period, usedCourseCode);
        filtered = filtered.map((g) => {
          const rec = map[norm(g.groupCode)];
          if (!rec) return g;
          return {
            ...g,
            number_enrolled: rec.number_enrolled,
            total_vacations: rec.total_vacations,
            capacity_known: rec.capacity_known,
            vacancies_left: rec.vacancies_left,
            is_full: rec.is_full,
          };
        });
      } catch (e) {
        console.warn("Vacancy merge failed (available):", e?.response?.data || e.message);
      }
    }

    return res.json({
      data: filtered,
      courseKeys: theKeys,
      bestKey,
      requestedCode: courseCode,
      usedCourseCode,
    });
  } catch (e) {
    console.error(
      "/available error:",
      e.response && e.response.status,
      e.response ? e.response.data : e.message
    );
    res.status(500).json({ error: "failed_to_load_available" });
  }
});

// AJAX: number of enrolled students per group for one course (normalized + vacancies_left + is_full)
app.post("/course-number-enrolled", requireVerifiedStudent, async (req, res) => {
  try {
    const student = req.session.student;
    if (!student || !student.codigo) {
      return res.status(401).json({ status: 401, message: "not_logged_in", data: [] });
    }

    const period = String((req.body && req.body.period) || student.defaultPeriod || "");
    const courseCode = String((req.body && req.body.courseCode) || "").trim();

    if (!period || !courseCode) {
      return res.status(400).json({
        status: 400,
        message: "period and courseCode required",
        data: [],
      });
    }

    if (req.session.demo) {
      return res.json({ status: 200, data: aggregateVacancyRows(demo.vacancyRows(courseCode)) });
    }

    const { normalized } = await getVacancyMapForCourse(req, period, courseCode);

    return res.json({
      status: 200,
      data: normalized,
    });
  } catch (err) {
    console.error(
      "/course-number-enrolled error:",
      err.response && err.response.status,
      err.response ? err.response.data : err.message
    );
    return res.status(500).json({
      status: 500,
      message: "failed_to_load_course_number_enrolled",
      data: [],
    });
  }
});

// Proxy to external AI microservice (optional)
app.post("/ai-suggest", requireVerifiedStudent, async (req, res) => {
  if (req.session.demo) return res.status(503).json({ error: "disabled_in_demo" });
  try {
    const s = req.session.student;
    const prof = req.session.profile || {};
    const enrolled = req.session.enrolled || [];
    if (!s || !s.token) return res.status(401).json({ error: "not_logged_in" });

    const current = enrolled.map((e) => ({
      courseCode: e.courseCode,
      courseName: e.courseName,
      groupCode: e.groupCode,
      day: e.day,
      hour: e.hour,
      teacherName: e.teacherName,
      modality: e.modality,
    }));

    const body = {
      codigo: s.codigo,
      period: prof.period || s.defaultPeriod || undefined,
    };
    if (s.dni) body.dni = s.dni;

    const saUrl = LOGIN_URL + "/student/schedule-available";
    const sa = await axios.post(saUrl, body, jsonHeaders(s.token));
    const root = (sa.data && sa.data.data) || sa.data;
    const coursesMap = extractCoursesMap(root);
    const available = flattenAvailableForAI(coursesMap);

    const preferences = {
      timePreference:
        req.body?.preferences?.timePreference ??
        req.body?.timePreference ??
        "no-preference",
      freeDays:
        (Array.isArray(req.body?.preferences?.freeDays) &&
          req.body.preferences.freeDays) ||
        (Array.isArray(req.body?.freeDays) && req.body.freeDays) ||
        [],
      keepChangesLow:
        req.body?.preferences?.keepChangesLow ??
        (req.body?.keepChangesLow !== false),
    };

    const { data } = await axios.post(
      `${AI_BASE_URL}/generate`,
      { current, available, preferences },
      jsonHeaders()
    );

    return res.json(data);
  } catch (e) {
    console.error(
      "/ai-suggest error:",
      e.response?.status,
      e.response?.data || e.message
    );
    res.status(500).json({ error: "ai_suggest_failed" });
  }
});

// Local AI-like generator (server-side heuristic)
app.post("/ai-local", requireVerifiedStudent, async (req, res) => {
  if (req.session.demo) return res.status(503).json({ error: "disabled_in_demo" });
  try {
    const s = req.session.student;
    const profile = req.session.profile || {};
    const enrolled = req.session.enrolled || [];

    if (!s || !s.token) {
      return res.status(401).json({ error: "not_logged_in" });
    }



    const rawPrefs = (req.body && (req.body.preferences || req.body)) || {};
    const freeDays = Array.isArray(rawPrefs.freeDays) ? rawPrefs.freeDays : [];
    const freeDayKeys = new Set(freeDays.map((d) => sameDayKey(d)));
    const wantsFreeDays = freeDayKeys.size > 0;

    // ✅ IMPORTANT FIX:
    // If keepChangesLow is TRUE (default), we ONLY try to change courses
    // that violate the requested freeDays. Otherwise, your system changes
    // groups even when it doesn't help (same day/time).
    const keepChangesLow = rawPrefs.keepChangesLow !== false;

    // 1) fetch all available once
    const body = {
      codigo: s.codigo,
      period: profile.period || s.defaultPeriod || undefined,
    };
    if (s.dni) body.dni = s.dni;

    const saUrl = LOGIN_URL + "/student/schedule-available";
    log("Schedule available (AI-local)", saUrl, body);
    const sa = await axios.post(saUrl, body, jsonHeaders(s.token));

    const root = (sa.data && sa.data.data) || sa.data;
    const coursesMap = extractCoursesMap(root);
    const availableByCode = flattenAvailableForAI(coursesMap);

    // 2) group current timetable by course
    const currentByCode = {};
    enrolled.forEach((e) => {
      const code = e.courseCode || e.c_codcur || "";
      if (!code) return;
      if (!currentByCode[code]) {
        currentByCode[code] = {
          courseCode: code,
          courseName: e.courseName || "",
          group: e.groupCode || e.section || "",
          segments: [],
        };
      }
      currentByCode[code].segments.push({
        day: canonicalDayName(e.day || ""),
        time: String(e.hour || e.time || "").trim(),
        modality: e.modality || "",
      });
    });

    // 3) build initial slots (conflict tracking)
    let planSlots = [];
    Object.values(currentByCode).forEach((c) => {
      c.segments.forEach((seg) => {
        const rng = parseTimeRange(seg.time);
        if (!rng) return;
        planSlots.push({
          code: c.courseCode,
          day: seg.day,
          start: rng.start,
          end: rng.end,
        });
      });
    });

    const changes = [];
    const finalCourses = [];
    const unsatisfied = [];
    const blocked = [];
    const skippedFullGroups = [];

    function groupAvailableRows(code, rows, fallbackName) {
      const byGroup = {};
      rows.forEach((r) => {
        const g = r.group || r.groupCode || r.section || "";
        if (!g) return;
        if (!byGroup[g]) {
          byGroup[g] = {
            group: g,
            courseName: r.courseName || fallbackName || "",
            segments: [],
          };
        }
        byGroup[g].segments.push({
          day: canonicalDayName(r.day || r.dayName || ""),
          time: String(r.time || "").trim(),
          modality: r.modality || "",
        });
      });
      return Object.values(byGroup);
    }

    function testCandidate(code, candidate, strictFreeDays) {
      for (const seg of candidate.segments) {
        const dayKey = sameDayKey(seg.day);
        if (strictFreeDays && wantsFreeDays && freeDayKeys.has(dayKey)) {
          return { reason: "freeDay" };
        }
        const rng = parseTimeRange(seg.time);
        if (!rng) continue;

        for (const slot of planSlots.filter((p) => p.code !== code)) {
          if (sameDayKey(slot.day) !== dayKey) continue;
          if (rangesOverlap(rng, slot)) {
            return { reason: "conflict", with: slot };
          }
        }
      }
      return null;
    }

    function segmentsSignature(segments) {
      const sig = segments
        .map((s) => `${sameDayKey(s.day)}|${String(s.time || "").trim()}`)
        .sort()
        .join(";");
      return sig;
    }

    // ✅ cache vacancies by course
    const vacancyCache = {};
    async function getVacMap(code) {
      if (vacancyCache[code]) return vacancyCache[code];
      try {
        const period = profile.period || s.defaultPeriod || "";
        const { map } = await getVacancyMapForCourse(req, period, code);
        vacancyCache[code] = map;
      } catch (e) {
        vacancyCache[code] = {};
      }
      return vacancyCache[code];
    }

    for (const [code, cur] of Object.entries(currentByCode)) {
      // ✅ If no free-days requested, and keepChangesLow => keep everything
      if (keepChangesLow && !wantsFreeDays) {
        cur.segments.forEach((seg) => {
          finalCourses.push({
            code,
            name: cur.courseName,
            group: cur.group,
            day: seg.day,
            time: seg.time,
            modality: seg.modality,
          });
        });
        continue;
      }

      const touchesFreeDay =
        wantsFreeDays &&
        cur.segments.some((seg) => freeDayKeys.has(sameDayKey(seg.day)));

      // ✅ KEY FIX: if keepChangesLow and course doesn't violate free-day, don't change it
      if (keepChangesLow && !touchesFreeDay) {
        cur.segments.forEach((seg) => {
          finalCourses.push({
            code,
            name: cur.courseName,
            group: cur.group,
            day: seg.day,
            time: seg.time,
            modality: seg.modality,
          });
        });
        continue;
      }

      const avaRows = availableByCode[code] || [];
      if (!avaRows.length) {
        cur.segments.forEach((seg) => {
          finalCourses.push({
            code,
            name: cur.courseName,
            group: cur.group,
            day: seg.day,
            time: seg.time,
            modality: seg.modality,
          });
        });
        continue;
      }

      const allGroups = groupAvailableRows(code, avaRows, cur.courseName);
      const currentGroup = cur.group;

      // ✅ Vacancy filter: skip FULL turnos
      const vacMap = await getVacMap(code);
      const hasVacancies = (groupCode) => {
        const rec = vacMap[norm(groupCode)];
        if (!rec) return true; // unknown => allow
        return !rec.is_full;
      };

      let candidateGroups = allGroups.filter((g) => g.group !== currentGroup);

      // Remove full groups
      candidateGroups = candidateGroups.filter((g) => {
        const ok = hasVacancies(g.group);
        if (!ok) skippedFullGroups.push(`${code}:${g.group}`);
        return ok;
      });

      if (!candidateGroups.length) {
        unsatisfied.push(`${code} - ${cur.courseName} (sin vacantes)`);

        blocked.push({
          code,
          name: cur.courseName,
          reason: "SIN_VACANTES",
          detail: "Todos los turnos alternativos están llenos."
        });

        cur.segments.forEach((seg) => {
          finalCourses.push({
            code,
            name: cur.courseName,
            group: cur.group,
            day: seg.day,
            time: seg.time,
            modality: seg.modality,
          });
        });
        continue;
      }


      // If we are trying to free a day, prefer candidates that remove that day
      // Pass 1: strict free-day + no conflicts
      const viable = [];
      for (const g of candidateGroups) {
        const err = testCandidate(code, g, true);
        if (!err) viable.push(g);
      }

      let chosen = null;

      if (viable.length) {
        // ✅ choose closest schedule to current (min diff) to reduce changes
        const curSig = segmentsSignature(cur.segments);
        let bestScore = Infinity;
        for (const g of viable) {
          const candSig = segmentsSignature(g.segments);
          const score = candSig === curSig ? 9999 : 0; // avoid pointless same schedule group change
          if (score < bestScore) {
            bestScore = score;
            chosen = g;
          }
        }
        // if still null, fallback to first viable
        if (!chosen) chosen = viable[0];
      } else {
        // Pass 2: ignore free-days but keep no conflicts
        // ✅ BUT only do this if keepChangesLow is FALSE
        if (!keepChangesLow) {
          for (const g of candidateGroups) {
            const err = testCandidate(code, g, false);
            if (!err) {
              chosen = g;
              break;
            }
          }
        }
      }

      if (!chosen) {
        // Detect why: conflict vs freeDay restriction
        let conflictCount = 0;
        let freeDayCount = 0;

        for (const g of candidateGroups) {
          const err = testCandidate(code, g, true);
          if (!err) continue;
          if (err.reason === "conflict") conflictCount++;
          if (err.reason === "freeDay") freeDayCount++;
        }

        let reason = "CONFLICTO";
        let detail = "No hay turnos alternativos sin cruce con otros cursos.";

        if (freeDayCount > 0 && conflictCount === 0) {
          reason = "DIA_LIBRE";
          detail = "No hay turnos que eviten el día seleccionado.";
        } else if (conflictCount > 0) {
          reason = "CONFLICTO";
          detail = "Los turnos alternativos generan conflicto con el horario actual.";
        }

        unsatisfied.push(`${code} - ${cur.courseName}`);
        blocked.push({ code, name: cur.courseName, reason, detail });

        cur.segments.forEach((seg) => {
          finalCourses.push({
            code,
            name: cur.courseName,
            group: cur.group,
            day: seg.day,
            time: seg.time,
            modality: seg.modality,
          });
        });
        continue;
      }


      const beforeSeg = cur.segments[0] || { day: "", time: "", modality: "" };
      const afterSeg = chosen.segments[0] || { day: "", time: "", modality: "" };

      changes.push({
        code,
        name: cur.courseName,
        from: {
          group: cur.group || "—",
          day: canonicalDayName(beforeSeg.day || "—"),
          time: beforeSeg.time || "—",
          modality: beforeSeg.modality || "—",
        },
        to: {
          group: chosen.group || "—",
          day: canonicalDayName(afterSeg.day || "—"),
          time: afterSeg.time || "—",
          modality: afterSeg.modality || "—",
        },
      });

      planSlots = planSlots.filter((p) => p.code !== code);
      chosen.segments.forEach((seg) => {
        const rng = parseTimeRange(seg.time);
        if (!rng) return;
        planSlots.push({
          code,
          day: seg.day,
          start: rng.start,
          end: rng.end,
        });
        finalCourses.push({
          code,
          name: cur.courseName,
          group: chosen.group,
          day: seg.day,
          time: seg.time,
          modality: seg.modality,
        });
      });
    }

    return res.json({
      ok: true,
      changes,
      finalCourses,
      unsatisfied,
      blocked,
      skippedFullGroups,
    });

  } catch (e) {
    console.error("/ai-local error:", e.response?.data || e.message);
    return res.status(500).json({ error: "ai_local_failed" });
  }
});

// Confirm: generate PDF + (optional) email to admins
app.post("/confirm", requireVerifiedStudent, async (req, res) => {
  if (req.session.simulator) {
    return res.status(403).json({ ok: false, error: "simulator_mode", message: "El simulador no envía solicitudes." });
  }
  try {
    const clientStudent = req.body?.student || {};
    const clientChanges = Array.isArray(req.body?.changes) ? req.body.changes : [];
    const clientFinal = Array.isArray(req.body?.finalCourses) ? req.body.finalCourses : [];

    const profile = (req.session && req.session.profile) || {};
    const studentS = (req.session && req.session.student) || {};
    const enrolled = Array.isArray(req.session?.enrolled) ? req.session.enrolled : [];

    const info = {
      name:
        clientStudent.name ||
        `${profile.name || profile.c_nomalu || ""} ${profile.lastname || profile.c_apealu || ""}`.trim() ||
        "—",
      code: clientStudent.code || studentS.codigo || "—",
      dni: clientStudent.dni || studentS.dni || profile.dni || "—",
      program: clientStudent.specialtyName || profile.specialtyName || "—",
      faculty: clientStudent.facultyName || profile.facultyName || "—",
      period: clientStudent.period || (profile.period && String(profile.period)) || "—",
      mode: clientStudent.mode || profile.mode || "—",
      email: clientStudent.email || profile.email_institucional || "",
    };

    const currentSchedule = enrolled.map((s) => ({
      courseCode: s.courseCode || s.c_codcur || "",
      courseName: s.courseName || "",
      groupCode: s.groupCode || s.section || "",
      modality: s.modality || s.modalityDescription || "",
      day: s.day || "",
      hour: s.hour || "",
      teacherName: s.teacherName || "",
      credits: Number(s.credits || s.credit || 0),
    }));



    const finalPlan =
      clientFinal && clientFinal.length
        ? clientFinal
        : currentSchedule.map((c) => ({
          code: c.courseCode,
          name: c.courseName,
          group: c.groupCode,
          day: c.day,
          time: c.hour,
          modality: c.modality,
        }));


    const changesList = clientChanges || [];

    // PDF generation (professional layout)
    const doc = new PDFDocument({ size: "A4", margin: 50 });

    // ---- Constants
    const M = doc.page.margins;
    const PAGE_W = doc.page.width;
    const CONTENT_W = PAGE_W - M.left - M.right;
    const X0 = M.left;

    function fmtDatePE(d = new Date()) {
      return new Intl.DateTimeFormat("es-PE", {
        timeZone: "America/Lima",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      }).format(d);
    }

    // Always force cursor back to left margin (fixes “right aligned starts” bug)
    function resetX() {
      doc.x = X0;
    }

    function bottomLimit() {
      return doc.page.height - M.bottom;
    }

    function ensureSpace(neededHeight) {
      if (doc.y + neededHeight > bottomLimit()) {
        doc.addPage();
        drawHeader();
      }
      resetX();
    }

    function drawHeader() {
      const topY = M.top;

      // Logo (optional)
      if (fs.existsSync(LOGO_PATH)) {
        try {
          doc.image(LOGO_PATH, X0, topY - 2, { fit: [110, 42] });
        } catch (_) { }
      }

      // Title block (right aligned)
      doc
        .font("Helvetica-Bold")
        .fontSize(14)
        .text("UNIVERSIDAD MARÍA AUXILIADORA", X0, topY, {
          width: CONTENT_W,
          align: "right",
        });

      doc
        .font("Helvetica")
        .fontSize(11)
        .text("Solicitud de Rectificación de Matrícula", {
          width: CONTENT_W,
          align: "right",
        });

      // Divider
      const lineY = topY + 38;
      doc
        .moveTo(X0, lineY)
        .lineTo(X0 + CONTENT_W, lineY)
        .lineWidth(1)
        .strokeColor("#B5B5B5")
        .stroke();

      doc.strokeColor("black");
      doc.y = lineY + 18;
      resetX();
    }

    function sectionTitle(t) {
      ensureSpace(28);
      doc.font("Helvetica-Bold").fontSize(12.5).text(t, X0, doc.y);
      doc.moveDown(0.35);
      resetX();
    }

    function cleanTime(s) {
      const raw = String(s || "").trim();
      if (!raw) return "—";
      const m = raw.match(/(\d{1,2}:\d{2}).*?(\d{1,2}:\d{2})/);
      if (m) return `${m[1]}–${m[2]}`;
      return raw.replace(/\s*-\s*/g, "–");
    }

    function cleanDay(s) {
      const t = String(s || "").trim();
      if (!t) return "—";
      const k = t.toLowerCase();
      const map = {
        lunes: "Lunes",
        martes: "Martes",
        miercoles: "Miércoles",
        miércoles: "Miércoles",
        jueves: "Jueves",
        viernes: "Viernes",
        sabado: "Sábado",
        sábado: "Sábado",
        domingo: "Domingo",
      };
      return map[k] || t;
    }

    function drawKeyValueGrid(pairs) {
      const labelW = 160;
      const gap = 10;
      const valueW = CONTENT_W - labelW - gap;

      doc.fontSize(10.5);

      for (const { label, value } of pairs) {
        const v = String(value || "—");
        const labelH = doc.heightOfString(label, { width: labelW });
        const valueH = doc.heightOfString(v, { width: valueW });
        const rowH = Math.max(labelH, valueH) + 6;

        ensureSpace(rowH);

        const y = doc.y;
        doc.font("Helvetica").text(label, X0, y, { width: labelW });
        doc.font("Helvetica-Bold").text(v, X0 + labelW + gap, y, { width: valueW });

        doc.y = y + rowH;
        resetX();
      }

      doc.moveDown(0.4);
      resetX();
    }

    function drawTable({ columns, rows }) {
      // columns: [{ header, key, width, align? }]
      const headerH = 22;
      const padY = 5;
      const totalW = columns.reduce((a, c) => a + c.width, 0);

      const drawHeaderRow = () => {
        ensureSpace(headerH + 8);
        const y = doc.y;

        doc.rect(X0, y, totalW, headerH).fillColor("#F2F2F2").fill();
        doc.fillColor("black").font("Helvetica-Bold").fontSize(10);

        let x = X0;
        for (const c of columns) {
          doc.text(c.header, x + 4, y + 6, {
            width: c.width - 8,
            align: c.align || "left",
          });
          x += c.width;
        }

        doc
          .moveTo(X0, y + headerH)
          .lineTo(X0 + totalW, y + headerH)
          .lineWidth(1)
          .strokeColor("#B5B5B5")
          .stroke();

        doc.strokeColor("black");
        doc.y = y + headerH + 2;
        resetX();
      };

      drawHeaderRow();
      doc.font("Helvetica").fontSize(10);

      for (const r of rows) {
        // compute row height first (no auto page breaks mid-row)
        let maxCellH = 0;
        for (const c of columns) {
          const text = String(r[c.key] ?? "—");
          const h = doc.heightOfString(text, { width: c.width - 8 });
          maxCellH = Math.max(maxCellH, h);
        }
        const rowH = Math.max(16, maxCellH + padY * 2);

        // if row won't fit, new page + header + table header
        if (doc.y + rowH > bottomLimit()) {
          doc.addPage();
          drawHeader();
          drawHeaderRow();
        }

        const y = doc.y;
        let x = X0;

        for (const c of columns) {
          const text = String(r[c.key] ?? "—");
          doc.text(text, x + 4, y + padY, {
            width: c.width - 8,
            align: c.align || "left",
          });
          x += c.width;
        }

        doc
          .moveTo(X0, y + rowH)
          .lineTo(X0 + totalW, y + rowH)
          .lineWidth(0.8)
          .strokeColor("#E0E0E0")
          .stroke();

        doc.strokeColor("black");
        doc.y = y + rowH;
        resetX();
      }

      doc.moveDown(0.8);
      resetX();
    }

    // ---- Build PDF content
    drawHeader();

    // Student data
    sectionTitle("Datos del estudiante");
    drawKeyValueGrid([
      { label: "Nombre completo", value: info.name },
      { label: "Código de estudiante", value: info.code },
      { label: "DNI", value: info.dni },
      { label: "Facultad", value: info.faculty },
      { label: "Programa", value: info.program },
      { label: "Periodo académico", value: fmtPeriod(info.period) },
      { label: "Modalidad", value: info.mode },
      { label: "Correo institucional", value: info.email },
    ]);

    // Tables columns (fits A4 width exactly)
    const cols = [
      { header: "Código", key: "code", width: 62 },
      { header: "Curso", key: "course", width: 220 },
      { header: "Sec.", key: "sec", width: 42, align: "center" },
      { header: "Día", key: "day", width: 70 },
      { header: "Horario", key: "time", width: 74, align: "center" },
      { header: "Modalidad", key: "modality", width: 62 },
    ];

    // Current schedule
    sectionTitle("Horario actual matriculado");

    const currentRows = (currentSchedule || []).map((c) => ({
      code: c.courseCode || "—",
      course: c.courseName || "—",
      sec: c.groupCode || "—",
      day: cleanDay(c.day),
      time: cleanTime(c.hour),
      modality: String(c.modality || "—"),
    }));

    if (!currentRows.length) {
      doc.font("Helvetica").fontSize(10).text("No se encontraron cursos matriculados.", X0, doc.y);
      doc.moveDown(0.8);
      resetX();
    } else {
      drawTable({ columns: cols, rows: currentRows });
    }

    // Proposed schedule
    sectionTitle("Horario propuesto (después de IA)");

    const finalRows = (finalPlan || []).map((c) => ({
      code: c.code || c.courseCode || "—",
      course: c.name || c.courseName || "—",
      sec: c.group || c.groupCode || "—",
      day: cleanDay(c.day),
      time: cleanTime(c.time || c.hour),
      modality: String(c.modality || "—"),
    }));

    if (!finalRows.length) {
      doc.font("Helvetica").fontSize(10).text(
        "No se recibió una propuesta; se mantiene el horario actual.",
        X0,
        doc.y
      );
      doc.moveDown(0.8);
      resetX();
    } else {
      drawTable({ columns: cols, rows: finalRows });
    }

    // Changes summary
    sectionTitle("Resumen de cambios sugeridos por IA");

    if (!changesList.length) {
      doc.font("Helvetica").fontSize(10).text(
        "No se registran cambios de sección; el horario propuesto coincide con el actual.",
        X0,
        doc.y
      );
      doc.moveDown(0.6);
      resetX();
    } else {
      doc.font("Helvetica").fontSize(10);
      for (let i = 0; i < changesList.length; i++) {
        const ch = changesList[i] || {};
        const from = ch.from || {};
        const to = ch.to || {};

        ensureSpace(55);

        doc.font("Helvetica-Bold").text(`${i + 1}. ${ch.code || "—"} - ${ch.name || "—"}`, X0, doc.y);
        doc.font("Helvetica").text(
          `De: Sec. ${from.group || "—"} | ${cleanDay(from.day)} | ${cleanTime(from.time)} | ${from.modality || "—"}`,
          X0,
          doc.y
        );
        doc.text(
          `A:  Sec. ${to.group || "—"} | ${cleanDay(to.day)} | ${cleanTime(to.time)} | ${to.modality || "—"}`,
          X0,
          doc.y
        );
        doc.moveDown(0.4);
        resetX();
      }
    }

    // Footer + signature
    ensureSpace(70);
    doc.font("Helvetica").fontSize(10).text(`Fecha de generación: ${fmtDatePE(new Date())}`, {
      width: CONTENT_W,
      align: "right",
    });

    doc.moveDown(1.6);
    resetX();
    doc.font("Helvetica").fontSize(10).text("Firma del estudiante:", X0, doc.y);
    doc.moveDown(1.4);
    doc.moveTo(X0, doc.y).lineTo(X0 + 220, doc.y).strokeColor("black").stroke();
    doc.moveDown(0.2);
    doc.font("Helvetica-Bold").text(info.name || "—", X0, doc.y);
    resetX();

    // Convert to buffer
    const pdfBuffer = await pdfToBuffer(doc);

    // Demo: hand back the PDF only — no storage, no state change, no email.
    if (req.session.demo) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="rectificacion_DEMO.pdf"`);
      return res.end(pdfBuffer);
    }

    // =========================
    // ✅ STEP 6: SAVE PDF + SAVE RECORD FOR ADMIN
    // =========================
    const id = crypto.randomUUID
      ? crypto.randomUUID()
      : crypto.randomBytes(16).toString("hex");

    const safeCode = String(info.code || "student").replace(/[^a-zA-Z0-9_-]/g, "");
    const safePeriod = String(info.period || "period").replace(/[^a-zA-Z0-9_-]/g, "");
    const pdfFile = `rectificacion_${safeCode}_${safePeriod}_${Date.now()}_${id}.pdf`;

    // Upload PDF to Drive via Apps Script
    let pdf_drive_file_id = null;
    let pdf_url = null;
    try {
      const uploadResult = await storage.uploadPdf({ filename: pdfFile, pdfBuffer });
      pdf_drive_file_id = uploadResult.fileId || null;
      pdf_url = uploadResult.pdfUrl || null;
      console.log("PDF uploaded to Drive:", pdf_drive_file_id);
    } catch (uploadErr) {
      console.error("Drive PDF upload failed (continuing):", uploadErr.message || uploadErr);
      // Local fallback
      try {
        await fs.promises.mkdir(PDF_DIR, { recursive: true });
        await fs.promises.writeFile(path.join(PDF_DIR, pdfFile), pdfBuffer);
        console.log("PDF saved locally as fallback:", pdfFile);
      } catch (localErr) {
        console.error("Local PDF fallback also failed:", localErr.message || localErr);
      }
    }

    const period_id = CURRENT_PERIOD_ID;
    const student_code = String(info.code || safeCode);
    const nowIso = new Date().toISOString();

    // Prevent double-submit
    const psBefore = await getPortalState(period_id, student_code);
    if (psBefore && psBefore.status === "DONE") {
      return res.status(403).json({
        ok: false,
        error: "already_submitted",
        message: psBefore.message || "Ya enviaste tu solicitud.",
      });
    }

    // 1) Save rectification request
    await upsertRectificationRequest({
      period_id,
      student_code,
      student_name: info.name || null,
      dni_last4: String(info.dni || "").slice(-4) || null,
      email: info.email || null,
      phone: profile.phone || null,
      faculty_name: info.faculty || null,
      specialty_name: info.program || null,
      mode: info.mode || null,
      boleta_number: req.session.boletaNumber || null,
      boleta_verified: true,
      status: "SUBMITTED",
      locked: true,
      admin_message: null,
      changes: Array.isArray(changesList) ? changesList : [],
      final_courses: Array.isArray(finalPlan) ? finalPlan : [],
      current_courses: Array.isArray(currentSchedule) ? currentSchedule : [],
      pdf_drive_file_id: pdf_drive_file_id || null,
      pdf_url: pdf_url || null,
      submitted_at: nowIso,
      ip: getClientIp(req),
      user_agent: req.headers["user-agent"] || null,
    });

    // 2) Upsert portal state then mark DONE
    await upsertPortalState({
      period_id,
      student_code,
      boleta_number: req.session.boletaNumber || "—",
      dni_last4: String(info.dni || "").slice(-4) || null,
    });

    await markPortalDone({
      period_id,
      student_code,
      message: "Tu solicitud fue enviada correctamente. Ya no puedes ingresar nuevamente.",
      final_data: {
        submitted_at: nowIso,
        changes: Array.isArray(changesList) ? changesList : [],
        finalCourses: Array.isArray(finalPlan) ? finalPlan : [],
        currentCourses: Array.isArray(currentSchedule) ? currentSchedule : [],
        pdfFile,
        pdf_drive_file_id,
        pdf_url,
      },
    });




    // Try emailing to admins
    console.log("mailer configured:", mailer ? "yes" : "no");
    console.log("ADMIN_PDF_TO exists:", process.env.ADMIN_PDF_TO ? "yes" : "no");
    if (mailer && process.env.ADMIN_PDF_TO) {
      const toList = process.env.ADMIN_PDF_TO.split(",").map((s) => s.trim()).filter(Boolean);
      if (toList.length) {
        try {
          const mailResult = await mailer.sendMail({
            from: FROM_EMAIL,
            to: toList,
            subject: `Rectificación de matrícula - ${info.code} - ${fmtPeriod(info.period)}`,
            text: "Se adjunta la solicitud de rectificación de matrícula generada desde el portal.",
            attachments: [
              {
                filename: `rectificacion_${info.code}_${info.period}.pdf`,
                content: pdfBuffer,
              },
            ],
          });
          console.log("sendMail messageId:", mailResult.messageId, "accepted:", mailResult.accepted, "rejected:", mailResult.rejected);
        } catch (mailErr) {
          console.error("Error enviando correo con PDF:", mailErr.message);
        }
      }
    }


    // Send PDF to browser (clean name for student download)
    const downloadName = `rectificacion_${info.code}_${info.period}.pdf`;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
    return res.end(pdfBuffer);

  } catch (e) {
    console.error("/confirm error:", e.response?.data || e.message);
    return res.status(500).json({ ok: false, error: "confirm_failed" });
  }
});

// Diagnostics
app.get("/admin/diagnostics", (req, res) => {
  if (!req.session?.admin?.ok) return res.status(401).json({ error: "admin_required" });
  res.json({
    storageDriver: process.env.STORAGE_DRIVER || "appscript",
    currentPeriod: CURRENT_PERIOD_ID,
    strictStudentPeriodCheck: process.env.STRICT_STUDENT_PERIOD_CHECK === "true",
    appScriptUrlConfigured: !!process.env.APPS_SCRIPT_API_URL,
    appScriptSecretConfigured: !!process.env.APPS_SCRIPT_API_SECRET,
    mailerConfigured: !!mailer,
    adminPdfToConfigured: !!process.env.ADMIN_PDF_TO,
  });
});

// Logout
app.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

// 404 handler
app.use((_, res) => {
  res.status(404).render("index", {
    firstName: null,
    lastName: null,
    studentId: null,
    semester: null,
    department: null,
    schedules: [],
    available: [],
    dni: null,
    email_institucional: null,
    phone: null,
    facultyName: null,
    specialtyName: null,
    facultyCode: null,
    specialtyCode: null,
    gender: null,
    age: null,
    mode: null,
    period: null,
    periodCode: null,
    error: "Página no encontrada",
  });
});
app.use((err, req, res, next) => {
  console.error("🔥 Express error:", err?.response?.data || err?.message || err);

  if (res.headersSent) return next(err);

  if (req.accepts("html")) {
    return res.status(500).send("Error interno del servidor");
  }

  return res.status(500).json({ ok: false, error: "server_error" });
});

// Start server
app.listen(PORT, "0.0.0.0", () => {
  console.log(`✅ Server running at http://localhost:${PORT}`);
});

