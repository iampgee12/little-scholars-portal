const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { layoutReportSheet, drawLayoutPdf } = require('./report-sheet');
const createEnrolment = require('./enrol-api');
const createTermSetup = require('./term-setup');
const createStudents = require('./students-api');
const createSecurity = require('./security');
const { createCbtOffline } = require('./cbt-offline');
const { createCbtTrial } = require('./cbt-trial');
const createExamSync = require('./exam-sync');
const createFinance = require('./finance-core');
const financeAccess = require('./finance-access');
const { startWatchdog } = require('./watchdog');

const ROOT = __dirname;

function loadLocalEnv() {
  const files = [
    process.env.EMAIL_SETTINGS_FILE,
    path.join(ROOT, 'email-settings.env'),
    path.join(ROOT, '.env'),
  ].filter(Boolean);
  files.forEach(file => {
    if (!fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const eq = trimmed.indexOf('=');
      if (eq === -1) return;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (!/^[A-Z0-9_]+$/.test(key) || Object.prototype.hasOwnProperty.call(process.env, key)) return;
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    });
  });
}

loadLocalEnv();

const DATA_DIR = process.env.DATA_DIR || ROOT;
const DB_PATH = path.join(DATA_DIR, 'school.sqlite');
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
// Offline CBT exam computer (START-EXAM-SERVER.bat sets this): no demo data, no
// emailed admin codes (there's no internet), and only the exam pages.
const EXAM_MODE = process.env.EXAM_MODE === '1';
if (EXAM_MODE) process.env.DISABLE_ADMIN_2FA = 'true';
const COOKIE_NAME = 'ls_session';
const EXAM_TYPES = ['Mid-Term Exam', 'Final Exam'];
const DEFAULT_STUDENT_PASSWORD = '1234';
const AFFECTIVE_SKILLS = [
  ['punctuality', 'punctuality', 'Punctuality'],
  ['attentiveness', 'attentiveness', 'Attentiveness'],
  ['neatness', 'neatness', 'Neatness'],
  ['honesty', 'honesty', 'Honesty'],
  ['politeness', 'politeness', 'Politeness'],
  ['perseverance', 'perseverance', 'Perseverance'],
  ['relationshipWithOthers', 'relationship_with_others', 'Relationship with Others'],
  ['organizationAbility', 'organization_ability', 'Organization Ability'],
];
const PSYCHOMOTOR_SKILLS = [
  ['handWriting', 'hand_writing', 'Hand Writing'],
  ['drawingAndPainting', 'drawing_and_painting', 'Drawing and Painting'],
  ['speechVerbalFluency', 'speech_verbal_fluency', 'Speech / Verbal Fluency'],
  ['quantitativeReasoning', 'quantitative_reasoning', 'Quantitative Reasoning'],
  ['processingSpeed', 'processing_speed', 'Processing Speed'],
  ['retentiveness', 'retentiveness', 'Retentiveness'],
  ['visualMemory', 'visual_memory', 'Visual Memory'],
  ['publicSpeaking', 'public_speaking', 'Public Speaking'],
  ['sportsAndGames', 'sports_and_games', 'Sports and Games'],
];
const SKILL_COLUMNS = [...AFFECTIVE_SKILLS, ...PSYCHOMOTOR_SKILLS];
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const REPORT_DIR = path.join(DATA_DIR, 'published_reports');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON');
// On the exam computer every pupil's answer is its own save. The default journal
// writes, syncs and deletes a separate file for each one (~9 ms, longer on a slow
// laptop disk or with antivirus scanning it), and the whole server waits meanwhile,
// so a full exam hall queued up. WAL appends to one file instead (~0.6 ms) and,
// with synchronous FULL, still puts every answer safely on disk before replying.
// (Backups use VACUUM INTO, which reads WAL databases correctly.)
if (EXAM_MODE) db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(REPORT_DIR, { recursive: true });

function one(sql, ...params) {
  return db.prepare(sql).get(...params);
}

function all(sql, ...params) {
  return db.prepare(sql).all(...params);
}

function run(sql, ...params) {
  return db.prepare(sql).run(...params);
}

const SCRYPT_KEYLEN = 64;
const HASHED_PASSWORD_RE = /^[0-9a-f]{32}:[0-9a-f]{128}$/i;

// Hashes a plaintext password into a `salt:hash` string using scrypt with a
// random per-password salt. No external dependencies (node:crypto only).
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${hash}`;
}

function isHashedPassword(value) {
  return typeof value === 'string' && HASHED_PASSWORD_RE.test(value);
}

// Verifies a plaintext password against a stored `salt:hash` value using a
// timing-safe comparison. Returns false (never throws) for malformed/legacy
// stored values so callers can safely treat that as "no match".
function verifyPassword(password, stored) {
  if (!isHashedPassword(stored)) return false;
  const [salt, hash] = stored.split(':');
  try {
    const hashBuffer = Buffer.from(hash, 'hex');
    const candidateBuffer = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN);
    if (candidateBuffer.length !== hashBuffer.length) return false;
    return crypto.timingSafeEqual(candidateBuffer, hashBuffer);
  } catch {
    return false;
  }
}

// The same check without holding up the server: scrypt takes ~70 ms of CPU, and at
// sign-in a whole class arrives at once, so it runs on Node's worker threads while
// other pupils' requests carry on.
async function verifyPasswordAsync(password, stored) {
  if (!isHashedPassword(stored)) return false;
  const [salt, hash] = stored.split(':');
  try {
    const hashBuffer = Buffer.from(hash, 'hex');
    const candidateBuffer = await new Promise((resolve, reject) => crypto.scrypt(String(password), salt, SCRYPT_KEYLEN, (err, key) => (err ? reject(err) : resolve(key))));
    if (candidateBuffer.length !== hashBuffer.length) return false;
    return crypto.timingSafeEqual(candidateBuffer, hashBuffer);
  } catch {
    return false;
  }
}

// One-time (idempotent) startup migration: any password already stored in
// plaintext (i.e. not matching the salt:hash format) gets hashed in place so
// existing accounts keep working without anyone needing to reset anything.
function migratePlaintextPasswords() {
  const users = all('SELECT id, password FROM users');
  users.forEach(u => {
    if (!isHashedPassword(u.password)) {
      run('UPDATE users SET password = ? WHERE id = ?', hashPassword(u.password), u.id);
    }
  });
}

// One-time (idempotent) startup migration: some seeded students never got a
// matching `users` login row, so they exist in the roster but can never sign
// in. Back-fill a login account (default password) for any such student.
function backfillMissingStudentUsers() {
  const orphans = all(
    `SELECT st.id, st.name, st.initials, st.class_code AS classCode
     FROM students st
     LEFT JOIN users u ON u.id = st.id
     WHERE u.id IS NULL`
  );
  orphans.forEach(st => {
    run(
      `INSERT INTO users (id, role, password, name, first_name, initials, grade)
       VALUES (?, 'student', ?, ?, ?, ?, ?)`,
      st.id,
      hashPassword(DEFAULT_STUDENT_PASSWORD),
      st.name,
      firstNameFromName(st.name),
      st.initials || initialsFromName(st.name),
      `Class ${st.classCode}`
    );
  });
}

function cleanText(value) {
  return String(value || '').trim();
}

// Pupils in Year 1–6 (the classes that write CBT) sign in with a short username:
// a two-digit year-group code, then their number in that group (2201, 2202 …).
// The code moves up the school with the group, so a pupil keeps one username for
// good: in 2026/2027 Year 1 is 23 and Year 6 is 18, and in 2027/2028 the new
// Year 1 is 24. Each pupil gets the next number after the highest in the group.
// Run at startup and after every change, so pupils added or promoted in any way
// get theirs. Not on the exam computer: it copies usernames from the portal.
function assignStudentUsernames() {
  if (EXAM_MODE) return 0;
  const missing = all(
    `SELECT u.id, st.class_code AS classCode FROM users u JOIN students st ON st.id = u.id
     WHERE u.role = 'student' AND u.username IS NULL AND st.class_code GLOB 'Y[1-6]'
       AND COALESCE(st.archived, 0) = 0 AND (st.status IS NULL OR st.status = 'active')
     ORDER BY st.class_code, st.name COLLATE NOCASE`
  );
  if (!missing.length) return 0;
  const yearMatch = String(activeAcademic()?.sessionLabel || '').match(/(\d{4})/);
  const startYear = yearMatch ? Number(yearMatch[1]) : new Date().getFullYear();
  for (const st of missing) {
    const prefix = String((startYear % 100) - 2 - Number(st.classCode.slice(1))).padStart(2, '0');
    const used = all('SELECT username FROM users WHERE username GLOB ?', `${prefix}[0-9][0-9]`)
      .map(r => Number(r.username.slice(2)));
    let n = used.length ? Math.max(...used) + 1 : 1;
    while (one('SELECT id FROM users WHERE LOWER(username) = ?', `${prefix}${String(n).padStart(2, '0')}`)) n++;
    run('UPDATE users SET username = ? WHERE id = ?', `${prefix}${String(n).padStart(2, '0')}`, st.id);
  }
  return missing.length;
}

function initialsFromName(name) {
  return cleanText(name)
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map(part => part[0].toUpperCase())
    .join('') || 'NA';
}

function firstNameFromName(name) {
  return cleanText(name).split(/\s+/)[0] || cleanText(name);
}

// Returns a function that mints fresh STU-<year>-<sequence> IDs, continuing
// from whatever is already in the table. The counter lives in the closure so
// a batch import can mint many IDs in a row without colliding with itself.
function makeStudentIdGenerator() {
  const academic = activeAcademic();
  const yearMatch = String(academic?.sessionLabel || '').match(/(\d{4})(?!.*\d{4})/);
  const year = yearMatch ? yearMatch[1] : String(new Date().getFullYear());
  const prefix = `STU-${year}-`;
  let maxSeq = 0;
  for (const row of all('SELECT id FROM students WHERE id LIKE ?', `${prefix}%`)) {
    const m = row.id.match(/-(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  return () => {
    maxSeq += 1;
    return `${prefix}${String(maxSeq).padStart(3, '0')}`;
  };
}

function normalizePercent(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 100) {
    throw new Error('Average and attendance must be whole numbers from 0 to 100');
  }
  return number;
}

function ensureColumn(table, column, definition) {
  const exists = all(`PRAGMA table_info(${table})`).some(row => row.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// ── Staff types ──
// Teachers and admins sign in, and so do accountants / bursary officers (role 'admin'
// limited to Finance and a read-only People view by finance-access.js); every other
// staff type is a record only (users.role = 'staff', which can never sign in).
const STAFF_TYPES = [
  ['teacher', 'Teacher'], ['accountant', 'Accountant/Bursary Officer'], ['librarian', 'Librarian'],
  ['registrar', 'Registrar'], ['transport_manager', 'Transport Manager'], ['hostel_manager', 'Hostel Manager'],
  ['store_manager', 'Store Manager'], ['general_staff', 'General Staff / Others'], ['admin', 'Administrator'],
];
const STAFF_TYPE_KEYS = STAFF_TYPES.map(([key]) => key);
const STAFF_ID_PREFIX = { teacher: 'TCH-', admin: 'ADM-', staff: 'STF-' };
const EMPLOYMENT_STATUSES = ['Active', 'Left', 'Contract Ended', 'Suspended'];
const DEFAULT_STAFF_DESIGNATIONS = [
  'Head Of School', 'Assistant Head Of School', 'Head of Department', 'Classroom Teacher', 'Subject Teacher',
  'Administrative', 'Officer I', 'Officer II', 'Childcare', 'Laboratory Attendant', 'Security/Watchman', 'Utility', 'Chauffeur',
];
// Add Staff form field → users column (text values, all optional)
const STAFF_PROFILE_FIELDS = {
  staffType: 'staff_type', title: 'title', surname: 'surname', otherNames: 'other_names', gender: 'gender',
  phone: 'phone', designation: 'designation', email: 'email', dob: 'dob', religion: 'religion',
  bloodGroup: 'blood_group', genotype: 'genotype', nationality: 'nationality', stateOfOrigin: 'state_of_origin',
  lga: 'lga', town: 'town', permanentAddress: 'permanent_address', address: 'address',
  qualifications: 'qualifications', dateOfAppointment: 'date_of_appointment', dateStarted: 'date_started',
  department: 'department', areaOfWork: 'area_of_work',
  employmentStatus: 'employment_status', dateOfLeaving: 'date_of_leaving', reasonForLeaving: 'reason_for_leaving',
  nokName: 'nok_name', nokRelationship: 'nok_relationship', nokPhone: 'nok_phone', nokEmail: 'nok_email', nokAddress: 'nok_address',
  emergencyName: 'emergency_name', emergencyRelationship: 'emergency_relationship', emergencyPhone: 'emergency_phone',
  emergencyEmail: 'emergency_email', emergencyAddress: 'emergency_address',
};
const STAFF_PROFILE_COLUMNS = Object.values(STAFF_PROFILE_FIELDS)
  .filter(col => !['gender', 'phone', 'email', 'dob', 'religion', 'blood_group', 'address', 'date_of_appointment'].includes(col));

// Reads the Add/Edit Staff form. Returns { error } or the cleaned values.
function readStaffForm(body) {
  const staffType = cleanText(body.staffType);
  if (!STAFF_TYPE_KEYS.includes(staffType)) return { error: 'Choose a staff type' };
  const role = staffRoleForType(staffType);
  const firstName = cleanText(body.firstName);
  const surname = cleanText(body.surname);
  if (!firstName) return { error: 'First name is required' };
  const profile = {};
  for (const [key, col] of Object.entries(STAFF_PROFILE_FIELDS)) {
    profile[col] = cleanText(body[key]).slice(0, col.endsWith('address') || col === 'qualifications' ? 400 : 150) || null;
  }
  profile.staff_type = staffType;
  profile.employment_status = EMPLOYMENT_STATUSES.find(st => st.toLowerCase() === String(profile.employment_status || '').toLowerCase()) || 'Active';
  if (profile.email) {
    profile.email = profile.email.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.email)) return { error: 'Enter a valid email address' };
  }
  const teacherType = role === 'teacher' ? cleanText(body.teacherType) : null;
  if (role === 'teacher' && !['class_teacher', 'subject_teacher'].includes(teacherType)) {
    return { error: 'Choose a teacher type' };
  }
  const name = [firstName, cleanText(body.otherNames), surname].filter(Boolean).join(' ');
  return {
    staffType, role, teacherType, name, firstName, profile,
    id: cleanText(body.id).toUpperCase(),
    initials: initialsFromName(`${firstName} ${surname}`),
    password: cleanText(body.password),
    autoPassword: !!body.autoPassword,
    classCode: cleanText(body.classCode).toUpperCase(),
    photoDataUrl: cleanText(body.photoDataUrl),
  };
}

function staffRoleForType(staffType) {
  return staffType === 'teacher' ? 'teacher' : staffType === 'admin' || staffType === 'accountant' ? 'admin' : 'staff';
}

// Points every record that refers to a user (foreign keys, plus the
// assisting-teacher lists) at their new ID. Call inside a transaction, then
// change users.id itself.
function moveUserReferences(oldId, newId) {
  db.exec('PRAGMA defer_foreign_keys = ON');
  const tables = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  for (const { name: tableName } of tables) {
    const escapedTable = tableName.replace(/"/g, '""');
    const refs = all(`PRAGMA foreign_key_list("${escapedTable}")`)
      .filter(ref => ref.table === 'users' && ref.to === 'id');
    for (const ref of refs) {
      const escapedColumn = ref.from.replace(/"/g, '""');
      run(`UPDATE "${escapedTable}" SET "${escapedColumn}" = ? WHERE "${escapedColumn}" = ?`, newId, oldId);
    }
    if (tableName === 'class_subjects') {
      const rows = all('SELECT rowid, assisting_teacher_ids FROM class_subjects WHERE assisting_teacher_ids IS NOT NULL');
      for (const row of rows) {
        const ids = String(row.assisting_teacher_ids).split(',').map(id => id.trim());
        if (ids.includes(oldId)) {
          run('UPDATE class_subjects SET assisting_teacher_ids = ? WHERE rowid = ?', ids.map(id => id === oldId ? newId : id).join(','), row.rowid);
        }
      }
    }
  }
}

// Non-teaching staff (accountants / bursary officers and records-only staff) are
// staff, not admins or teachers: their IDs are STF-. Any given an ADM- or TCH- ID
// (before this rule, or typed by hand) move to the next STF- one.
const NOT_STAFF_ID = /^(ADM|TCH)-/;
function isNonTeachingStaff(role, staffType) {
  return role === 'staff' || staffType === 'accountant';
}
function moveNonTeachingStaffToStaffIds() {
  const rows = all("SELECT id FROM users WHERE ((role = 'admin' AND staff_type = 'accountant') OR role = 'staff') AND (id LIKE 'ADM-%' OR id LIKE 'TCH-%')");
  for (const { id } of rows) {
    if (id === ownerAdminId()) continue;
    const newId = nextStaffUserId('staff');
    db.exec('BEGIN IMMEDIATE');
    try {
      moveUserReferences(id, newId);
      run('UPDATE users SET id = ? WHERE id = ?', newId, id);
      db.exec('COMMIT');
      console.log(`Staff ${id} is now ${newId}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

// Accountants / bursary officers sign in to (part of) the admin portal but are
// non-teaching staff, so their IDs are STF- like the rest of the non-teaching staff.
function nextStaffUserId(role, staffType) {
  const prefix = (staffType !== 'accountant' && STAFF_ID_PREFIX[role]) || 'STF-';
  const max = all('SELECT id FROM users WHERE id LIKE ?', `${prefix}%`)
    .reduce((m, r) => Math.max(m, Number(r.id.slice(prefix.length)) || 0), 0);
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

// The users table was created allowing only student/teacher/admin. SQLite
// can't ALTER a CHECK, but its documented writable_schema procedure can widen
// one in place: the stored rows are untouched, only the rule text changes.
function allowStaffRole() {
  const table = one("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'");
  const oldCheck = "CHECK(role IN ('student','teacher','admin'))";
  if (!table || !table.sql.includes(oldCheck)) return;
  db.enableDefensive(false);
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = one('PRAGMA schema_version').schema_version;
    db.exec('PRAGMA writable_schema = ON');
    run("UPDATE sqlite_master SET sql = ? WHERE type = 'table' AND name = 'users'",
      table.sql.replace(oldCheck, "CHECK(role IN ('student','teacher','admin','staff'))"));
    db.exec(`PRAGMA schema_version = ${version + 1}`);
    db.exec('PRAGMA writable_schema = OFF');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('PRAGMA writable_schema = OFF');
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.enableDefensive(true);
  }
  const check = one('PRAGMA integrity_check').integrity_check;
  if (check !== 'ok') throw new Error(`users table check failed after widening roles: ${check}`);
}

function valueFromMeta(key, fallback = '') {
  return one('SELECT value FROM schema_meta WHERE key = ?', key)?.value || fallback;
}

function setMeta(key, value) {
  run(
    `INSERT INTO schema_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    key,
    String(value || '')
  );
}

// ── Admin levels ──
// owner: the original admin (ADM-001), who can never be removed, switched off
// or demoted, and is the only one who can make or unmake super admins.
// super: can add, edit and remove ordinary admins (and anyone else), but not
// other super admins or the owner. admin: runs the portal; cannot add, edit
// or remove admin accounts.
function ownerAdminId() {
  const saved = valueFromMeta('owner_admin_id');
  if (saved && one("SELECT id FROM users WHERE id = ? AND role = 'admin'", saved)) return saved;
  const first = one("SELECT id FROM users WHERE id = 'ADM-001' AND role = 'admin'") || one("SELECT id FROM users WHERE role = 'admin' ORDER BY rowid LIMIT 1");
  if (first) setMeta('owner_admin_id', first.id);
  return first?.id || '';
}

// Whether pupils may start CBT exams on the online portal (exam servers always may)
const cbtOnlineAllowed = () => EXAM_MODE || valueFromMeta('cbt_online_allowed', '') === '1';
const CBT_AT_SCHOOL = 'CBT exams are written at school, on the exam computers.';

function adminLevel(userOrId) {
  const id = typeof userOrId === 'string' ? userOrId : userOrId?.id;
  const row = id ? one('SELECT id, role, staff_type, super_admin AS superAdmin FROM users WHERE id = ?', id) : null;
  if (!row || row.role !== 'admin' || financeAccess.isFinanceUser(row)) return null;
  if (row.id === ownerAdminId()) return 'owner';
  return row.superAdmin ? 'super' : 'admin';
}

// Why `actor` may not change, switch off or remove `targetId`'s account, or
// null if they may. Non-admin accounts stay manageable by every admin.
function adminGuard(actor, targetId) {
  const target = adminLevel(targetId);
  if (!target) return null;
  const mine = adminLevel(actor);
  if (target === 'owner') return 'The main super admin account cannot be changed, switched off or removed by anyone else';
  if (target === 'super' && mine !== 'owner') return 'Only the main super admin can change, switch off or remove a super admin';
  if (target === 'admin' && mine === 'admin') return 'Only a super admin can change, switch off or remove an administrator';
  return null;
}

// Grade-based fallback comment: the highest min_score band the average
// qualifies for, e.g. a band of 80-100 beats a band of 0-100 for a 92%.
function attendanceCounts(studentId, sessionType) {
  const total = one('SELECT COUNT(*) AS c FROM attendance_records WHERE person_id = ? AND session_type = ?', studentId, sessionType).c;
  const present = one(
    "SELECT COUNT(*) AS c FROM attendance_records WHERE person_id = ? AND session_type = ? AND status IN ('present','late')",
    studentId, sessionType
  ).c;
  const absent = one(
    "SELECT COUNT(*) AS c FROM attendance_records WHERE person_id = ? AND session_type = ? AND status = 'absent'",
    studentId, sessionType
  ).c;
  return { total, present, absent };
}

function commentBankMatch(avgPct) {
  if (avgPct === null || avgPct === undefined) return null;
  // "< max + 1" so an average like 79.5 still counts in a 65–79 range
  // instead of falling in the gap before the 80–100 range.
  const row = one(
    'SELECT comment FROM comment_bank WHERE ? >= min_score AND ? < max_score + 1 ORDER BY min_score DESC, id ASC LIMIT 1',
    avgPct, avgPct
  );
  return row ? row.comment : null;
}

// Starter Comments Bank, one set per grade band (A 80–100, B 65–79, C 55–64,
// D 45–54, F 0–44). Added once (schema_meta flag) and only adds rows, so the
// school's own comments are kept and anything they delete later stays deleted.
// The first line in each band is the one used automatically on the report.
const STARTER_COMMENTS = [
  [80, 100, 'An excellent result. Keep up the outstanding work.'],
  [80, 100, 'Outstanding performance this term. You are a joy to teach. Keep it up!'],
  [80, 100, 'A brilliant result. Your hard work and good conduct are commendable.'],
  [80, 100, 'Exceptional work. Keep aiming high and stay humble.'],
  [65, 79, 'A very good result. With a little more effort you can reach the top.'],
  [65, 79, 'Very good performance. Keep working hard and you will do even better.'],
  [65, 79, 'You have done very well this term. Aim for excellence next term.'],
  [65, 79, 'A commendable result. Stay focused and keep improving.'],
  [55, 64, 'A good result. More effort will bring even better results.'],
  [55, 64, 'Good performance. Pay more attention in class to improve further.'],
  [55, 64, 'You can do better than this. Keep practising and stay focused.'],
  [55, 64, 'A fair effort this term. Reading more at home will help you improve.'],
  [45, 54, 'A fair result. You need to work harder next term.'],
  [45, 54, 'There is room for improvement. Put in more effort and attention.'],
  [45, 54, 'You need to be more serious with your studies to improve.'],
  [45, 54, 'Fair performance. More practice and reading at home will help.'],
  [0, 44, 'A weak result. You need to put in much more effort next term.'],
  [0, 44, 'Needs serious improvement. Extra support at home and in school is advised.'],
  [0, 44, 'You can do much better. Be more attentive and study harder.'],
  [0, 44, 'This result is below expectation. Parents are advised to see the class teacher.'],
];

function seedStarterComments() {
  if (valueFromMeta('comment_bank_starter_version') === '1') return;
  for (const [min, max, text] of STARTER_COMMENTS) {
    const exists = one('SELECT id FROM comment_bank WHERE comment = ?', text);
    if (!exists) run('INSERT INTO comment_bank (min_score, max_score, comment) VALUES (?, ?, ?)', min, max, text);
  }
  setMeta('comment_bank_starter_version', '1');
}

// A student's report always needs a Form Teacher's and Head of School's
// comment. Preference order: (1) a comment someone actually typed for this
// student this exam, (2) a grade-appropriate line from the Comments Bank,
// (3) the school-wide default string, so a report is never left blank.
function resolveReportComments({ academicId, studentId, examType, average }) {
  const manual = one(
    'SELECT teacher_comment AS teacherComment, head_comment AS headComment FROM report_comments WHERE academic_id = ? AND student_id = ? AND exam_type = ?',
    academicId, studentId, examType
  );
  const bankComment = commentBankMatch(average);
  const teacherComment = (manual?.teacherComment && manual.teacherComment.trim())
    || bankComment
    || valueFromMeta('teacher_comment_default', 'Well done! Your result is remarkable. Do not relent in your efforts.');
  const headComment = (manual?.headComment && manual.headComment.trim())
    || bankComment
    || valueFromMeta('head_comment_default', 'Great work! Your diligence in your academics is impressive.');
  return { teacherComment, headComment };
}

function createSchema() {
  // One-time destructive rebuilds for the CBT tables while the feature is still
  // pre-launch (no real exam data depends on the old shape yet) — drop and let
  // the CREATE TABLE statements below recreate with the current schema.
  const tableHasColumn = (table, column) =>
    all(`PRAGMA table_info(${table})`).some(row => row.name === column);
  if (tableHasColumn('cbt_questions', 'id') && !tableHasColumn('cbt_questions', 'marks')) {
    db.exec('DROP TABLE IF EXISTS cbt_questions');
  }
  if (tableHasColumn('cbt_scores', 'id') && !tableHasColumn('cbt_scores', 'schedule_subject_id')) {
    db.exec('DROP TABLE IF EXISTS cbt_scores');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK(role IN ('student','teacher','admin')),
      password TEXT NOT NULL,
      name TEXT NOT NULL,
      first_name TEXT NOT NULL,
      initials TEXT NOT NULL,
      teacher_type TEXT,
      chip TEXT,
      grade TEXT,
      signature_path TEXT
    );

    CREATE TABLE IF NOT EXISTS academic_terms (
      id INTEGER PRIMARY KEY,
      session_label TEXT NOT NULL,
      term_label TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS classes (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      category TEXT
    );

    CREATE TABLE IF NOT EXISTS class_categories (
      name TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS class_arms (
      id INTEGER PRIMARY KEY,
      class_code TEXT NOT NULL REFERENCES classes(code) ON DELETE CASCADE,
      name TEXT NOT NULL,
      form_teacher_id TEXT REFERENCES users(id),
      UNIQUE(class_code, name)
    );

    CREATE TABLE IF NOT EXISTS subject_types (
      name TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS subjects (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      code TEXT,
      type TEXT
    );

    CREATE TABLE IF NOT EXISTS class_subjects (
      id INTEGER PRIMARY KEY,
      subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
      class_code TEXT NOT NULL REFERENCES classes(code) ON DELETE CASCADE,
      class_arm_id INTEGER REFERENCES class_arms(id),
      term TEXT,
      pass_mark INTEGER,
      full_mark INTEGER,
      attributes TEXT,
      teacher_in_charge_id TEXT REFERENCES users(id),
      assisting_teacher_ids TEXT,
      UNIQUE(subject_id, class_code, class_arm_id, term)
    );

    CREATE TABLE IF NOT EXISTS students (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      initials TEXT NOT NULL,
      gender TEXT NOT NULL,
      avg INTEGER NOT NULL DEFAULT 0,
      att INTEGER NOT NULL DEFAULT 0,
      class_code TEXT NOT NULL REFERENCES classes(code),
      parent_email TEXT,
      photo_path TEXT
    );

    CREATE TABLE IF NOT EXISTS score_divisions (
      id INTEGER PRIMARY KEY,
      class_code TEXT NOT NULL REFERENCES classes(code),
      exam_type TEXT NOT NULL,
      name TEXT NOT NULL,
      max_mark REAL NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS exam_schedule (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      class_code TEXT NOT NULL REFERENCES classes(code),
      subject_id INTEGER REFERENCES subjects(id),
      exam_date TEXT NOT NULL,
      start_time TEXT,
      end_time TEXT,
      venue TEXT,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cbt_questions (
      id INTEGER PRIMARY KEY,
      class_code TEXT NOT NULL REFERENCES classes(code),
      subject_id INTEGER NOT NULL REFERENCES subjects(id),
      question_type TEXT NOT NULL DEFAULT 'Multiple Choice Question'
        CHECK(question_type IN ('Multiple Choice Question','Fill in the Gap / Subjective','Explanatory Answer / Theory')),
      question_text TEXT NOT NULL,
      marks REAL NOT NULL DEFAULT 1,
      options TEXT,
      helper_hint TEXT,
      tags TEXT,
      answer_explanation TEXT,
      vetted INTEGER NOT NULL DEFAULT 1,
      taken_before INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cbt_instruction_sets (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      class_code TEXT REFERENCES classes(code),
      subject_id INTEGER REFERENCES subjects(id),
      instructions TEXT NOT NULL,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cbt_schedules (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      session_label TEXT NOT NULL,
      term_label TEXT NOT NULL,
      for_exam TEXT,
      mode TEXT NOT NULL DEFAULT 'Computer Based',
      start_date TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cbt_schedule_classes (
      id INTEGER PRIMARY KEY,
      schedule_id INTEGER NOT NULL REFERENCES cbt_schedules(id) ON DELETE CASCADE,
      class_code TEXT NOT NULL REFERENCES classes(code),
      UNIQUE(schedule_id, class_code)
    );

    CREATE TABLE IF NOT EXISTS cbt_schedule_subjects (
      id INTEGER PRIMARY KEY,
      schedule_id INTEGER NOT NULL REFERENCES cbt_schedules(id) ON DELETE CASCADE,
      class_code TEXT NOT NULL REFERENCES classes(code),
      class_arm_id INTEGER REFERENCES class_arms(id),
      subject_id INTEGER NOT NULL REFERENCES subjects(id),
      duration_minutes INTEGER NOT NULL,
      exam_date TEXT,
      exam_time TEXT,
      supervisor_id TEXT REFERENCES users(id),
      mode TEXT NOT NULL DEFAULT 'Computer Based' CHECK(mode IN ('Computer Based','Paper Based','Others')),
      venue TEXT,
      visible_to_students INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'upcoming' CHECK(status IN ('upcoming','live','closed')),
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cbt_scores (
      id INTEGER PRIMARY KEY,
      schedule_subject_id INTEGER NOT NULL REFERENCES cbt_schedule_subjects(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL REFERENCES students(id),
      score REAL NOT NULL,
      total_marks REAL NOT NULL DEFAULT 100,
      questions_presented INTEGER,
      questions_attempted INTEGER,
      recorded_by TEXT REFERENCES users(id),
      recorded_at TEXT NOT NULL,
      UNIQUE(schedule_subject_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS cbt_attempts (
      id INTEGER PRIMARY KEY,
      schedule_subject_id INTEGER NOT NULL REFERENCES cbt_schedule_subjects(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      started_at TEXT NOT NULL,
      submitted_at TEXT,
      UNIQUE(schedule_subject_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS cbt_attempt_answers (
      id INTEGER PRIMARY KEY,
      attempt_id INTEGER NOT NULL REFERENCES cbt_attempts(id) ON DELETE CASCADE,
      question_id INTEGER NOT NULL REFERENCES cbt_questions(id) ON DELETE CASCADE,
      selected_option INTEGER,
      UNIQUE(attempt_id, question_id)
    );

    CREATE TABLE IF NOT EXISTS student_tags (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      color TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS student_tag_assignments (
      id INTEGER PRIMARY KEY,
      tag_id INTEGER NOT NULL REFERENCES student_tags(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      assigned_at TEXT NOT NULL,
      UNIQUE(tag_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS communication_book (
      id INTEGER PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      category TEXT,
      message TEXT NOT NULL,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS extracurricular_groups (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      teacher_in_charge_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS extracurricular_members (
      id INTEGER PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES extracurricular_groups(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      joined_at TEXT NOT NULL,
      UNIQUE(group_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS admission_applications (
      id INTEGER PRIMARY KEY,
      applicant_name TEXT NOT NULL,
      gender TEXT,
      class_code TEXT REFERENCES classes(code),
      parent_name TEXT,
      parent_phone TEXT,
      parent_email TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      notes TEXT,
      submitted_at TEXT NOT NULL,
      reviewed_by TEXT REFERENCES users(id),
      reviewed_at TEXT,
      converted_student_id TEXT REFERENCES students(id)
    );

    CREATE TABLE IF NOT EXISTS attendance_records (
      id INTEGER PRIMARY KEY,
      record_date TEXT NOT NULL,
      person_type TEXT NOT NULL CHECK(person_type IN ('student','staff')),
      person_id TEXT NOT NULL REFERENCES users(id),
      class_code TEXT REFERENCES classes(code),
      session_type TEXT NOT NULL DEFAULT 'daily' CHECK(session_type IN ('daily','lesson','morning','afternoon')),
      subject_id INTEGER REFERENCES subjects(id),
      status TEXT NOT NULL CHECK(status IN ('present','absent','late','permission')),
      marked_by TEXT NOT NULL REFERENCES users(id),
      marked_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attendance_lookup
      ON attendance_records (person_type, session_type, record_date, class_code);

    CREATE TABLE IF NOT EXISTS attendance_summaries (
      id INTEGER PRIMARY KEY,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id),
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      exam_type TEXT NOT NULL,
      school_days INTEGER NOT NULL,
      days_absent INTEGER NOT NULL,
      updated_by TEXT NOT NULL REFERENCES users(id),
      updated_at TEXT NOT NULL,
      UNIQUE(academic_id, student_id, exam_type)
    );

    CREATE TABLE IF NOT EXISTS teacher_assignments (
      id INTEGER PRIMARY KEY,
      teacher_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      teacher_type TEXT NOT NULL CHECK(teacher_type IN ('class_teacher','subject_teacher')),
      class_code TEXT NOT NULL REFERENCES classes(code),
      subject_id INTEGER NOT NULL REFERENCES subjects(id),
      UNIQUE(teacher_id, class_code, subject_id)
    );

    -- the subjects the class teacher handles in each class (set by the admin)
    CREATE TABLE IF NOT EXISTS class_teacher_subjects (
      class_code TEXT NOT NULL,
      subject_id INTEGER NOT NULL,
      PRIMARY KEY (class_code, subject_id)
    );

    CREATE TABLE IF NOT EXISTS result_batches (
      id INTEGER PRIMARY KEY,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id),
      assignment_id INTEGER NOT NULL REFERENCES teacher_assignments(id),
      teacher_id TEXT NOT NULL REFERENCES users(id),
      class_code TEXT NOT NULL REFERENCES classes(code),
      subject_id INTEGER NOT NULL REFERENCES subjects(id),
      exam_type TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      vetted_at TEXT,
      vetted_by TEXT REFERENCES users(id),
      UNIQUE(academic_id, assignment_id, exam_type)
    );

    CREATE TABLE IF NOT EXISTS result_entries (
      id INTEGER PRIMARY KEY,
      batch_id INTEGER NOT NULL REFERENCES result_batches(id) ON DELETE CASCADE,
      student_id TEXT NOT NULL REFERENCES students(id),
      ca_score INTEGER NOT NULL,
      exam_score INTEGER,
      total_score INTEGER NOT NULL,
      UNIQUE(batch_id, student_id)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS report_publications (
      id INTEGER PRIMARY KEY,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id),
      student_id TEXT NOT NULL REFERENCES students(id),
      class_code TEXT NOT NULL REFERENCES classes(code),
      exam_type TEXT NOT NULL,
      pdf_path TEXT NOT NULL,
      parent_email TEXT,
      email_status TEXT NOT NULL,
      email_error TEXT,
      published_by TEXT NOT NULL REFERENCES users(id),
      published_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS student_skill_ratings (
      id INTEGER PRIMARY KEY,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id),
      student_id TEXT NOT NULL REFERENCES students(id),
      class_code TEXT NOT NULL REFERENCES classes(code),
      exam_type TEXT NOT NULL,
      rated_by TEXT NOT NULL REFERENCES users(id),
      updated_at TEXT NOT NULL,
      punctuality INTEGER,
      attentiveness INTEGER,
      neatness INTEGER,
      honesty INTEGER,
      politeness INTEGER,
      perseverance INTEGER,
      relationship_with_others INTEGER,
      organization_ability INTEGER,
      hand_writing INTEGER,
      drawing_and_painting INTEGER,
      speech_verbal_fluency INTEGER,
      quantitative_reasoning INTEGER,
      processing_speed INTEGER,
      retentiveness INTEGER,
      visual_memory INTEGER,
      public_speaking INTEGER,
      sports_and_games INTEGER,
      UNIQUE(academic_id, student_id, class_code, exam_type)
    );

    CREATE TABLE IF NOT EXISTS comment_bank (
      id INTEGER PRIMARY KEY,
      min_score INTEGER NOT NULL,
      max_score INTEGER NOT NULL,
      comment TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS report_comments (
      id INTEGER PRIMARY KEY,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id),
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      class_code TEXT NOT NULL REFERENCES classes(code),
      exam_type TEXT NOT NULL,
      teacher_comment TEXT,
      head_comment TEXT,
      updated_at TEXT,
      UNIQUE(academic_id, student_id, class_code, exam_type)
    );
  `);
  ensureColumn('users', 'signature_path', 'TEXT');
  ensureColumn('users', 'email', 'TEXT');
  ensureColumn('users', 'active', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('users', 'reset_token', 'TEXT');
  ensureColumn('users', 'reset_token_expires', 'TEXT');
  // Self-service profile fields (Profile page in every portal).
  for (const col of ['dob', 'date_of_appointment', 'gender', 'religion', 'blood_group', 'address', 'phone', 'photo_path']) {
    ensureColumn('users', col, 'TEXT');
  }
  allowStaffRole();
  // Accountants / bursary officers used to be records only; they now sign in (limited to Finance).
  // They get a password when an admin edits them (Staff > Edit) or through Forgot Password.
  ensureColumn('users', 'password_unset', 'INTEGER NOT NULL DEFAULT 0');
  // Add Staff form: staff type plus Bio Data / More Info / Work Details / Next of Kin
  for (const col of STAFF_PROFILE_COLUMNS) ensureColumn('users', col, 'TEXT');
  ensureColumn('users', 'archived', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'super_admin', 'INTEGER NOT NULL DEFAULT 0');
  // (after staff_type and super_admin exist, or a new database can't start)
  all("SELECT id FROM users WHERE role = 'staff' AND staff_type = 'accountant'").forEach(u => run("UPDATE users SET role = 'admin', super_admin = 0, password = ?, password_unset = 1 WHERE id = ?", hashPassword(crypto.randomBytes(24).toString('hex')), u.id));
  // a short sign-in name (e.g. a pupil's "2201"), besides the portal ID, Reg. No. and email
  ensureColumn('users', 'username', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(LOWER(username)) WHERE username IS NOT NULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_designations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE
    );
  `);
  if (!one('SELECT id FROM staff_designations LIMIT 1')) {
    DEFAULT_STAFF_DESIGNATIONS.forEach(name => run('INSERT OR IGNORE INTO staff_designations (name) VALUES (?)', name));
  }
  ensureColumn('academic_terms', 'start_date', 'TEXT');
  ensureColumn('academic_terms', 'end_date', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS term_holidays (
      id INTEGER PRIMARY KEY,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id) ON DELETE CASCADE,
      holiday_date TEXT NOT NULL,
      label TEXT NOT NULL,
      UNIQUE(academic_id, holiday_date)
    );
  `);
  ensureColumn('students', 'parent_email', 'TEXT');
  ensureColumn('students', 'photo_path', 'TEXT');
  ensureColumn('result_batches', 'vetted_at', 'TEXT');
  ensureColumn('result_batches', 'vetted_by', 'TEXT REFERENCES users(id)');
  ensureColumn('students', 'status', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn('students', 'enrolled_at', 'TEXT');
  ensureColumn('students', 'class_arm_id', 'INTEGER REFERENCES class_arms(id)');
  ensureColumn('result_entries', 'is_absent', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('result_entries', 'is_excluded', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('classes', 'archived', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('classes', 'category', 'TEXT');
  ensureColumn('subjects', 'code', 'TEXT');
  ensureColumn('subjects', 'type', 'TEXT');
  if (one('SELECT COUNT(*) AS count FROM class_categories').count === 0) {
    ['Creche', 'Nursery', 'Primary', 'Secondary'].forEach(name =>
      run('INSERT OR IGNORE INTO class_categories (name) VALUES (?)', name)
    );
  }
  if (one('SELECT COUNT(*) AS count FROM subject_types').count === 0) {
    ['Core', 'Elective', 'Vocational'].forEach(name =>
      run('INSERT OR IGNORE INTO subject_types (name) VALUES (?)', name)
    );
  }
}

// ── FINANCE: HRM/PAYROLL + INCOME & EXPENSES (feature/finance-payroll-expenses) ──
// Kept in its own schema/seed/route blocks (rather than editing the shared
// createSchema()/seedDatabase() bodies) so this sub-area merges cleanly
// alongside sibling finance branches (Fees/Bursary, Store & Accounting).
function createFinancePayrollSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_pay_rates (
      staff_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      base_salary REAL NOT NULL DEFAULT 0,
      allowances REAL NOT NULL DEFAULT 0,
      deductions REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS staff_salaries (
      id INTEGER PRIMARY KEY,
      staff_id TEXT NOT NULL REFERENCES users(id),
      period TEXT NOT NULL,
      base_salary REAL NOT NULL DEFAULT 0,
      allowances REAL NOT NULL DEFAULT 0,
      deductions REAL NOT NULL DEFAULT 0,
      net_salary REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid')),
      paid_at TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL,
      UNIQUE(staff_id, period)
    );

    CREATE TABLE IF NOT EXISTS staff_loans (
      id INTEGER PRIMARY KEY,
      staff_id TEXT NOT NULL REFERENCES users(id),
      loan_type TEXT NOT NULL DEFAULT 'loan' CHECK(loan_type IN ('loan','advance')),
      amount REAL NOT NULL,
      reason TEXT,
      monthly_deduction REAL NOT NULL DEFAULT 0,
      repayment_status TEXT NOT NULL DEFAULT 'outstanding' CHECK(repayment_status IN ('outstanding','repaying','repaid')),
      issued_at TEXT NOT NULL,
      created_by TEXT REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS expense_requests (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT,
      amount REAL NOT NULL,
      reason TEXT,
      requested_by TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','dispensed')),
      approved_by TEXT REFERENCES users(id),
      approved_at TEXT,
      requested_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY,
      category TEXT NOT NULL,
      description TEXT,
      amount REAL NOT NULL,
      expense_date TEXT NOT NULL,
      request_id INTEGER REFERENCES expense_requests(id),
      recorded_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS finance_categories (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL CHECK(type IN ('expense','income')),
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(type, name)
    );

    CREATE TABLE IF NOT EXISTS income_entries (
      id INTEGER PRIMARY KEY,
      category TEXT NOT NULL,
      description TEXT,
      amount REAL NOT NULL,
      income_date TEXT NOT NULL,
      recorded_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );
  `);
}

function periodString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function seedFinancePayrollDemoData() {
  const seeded = one('SELECT value FROM schema_meta WHERE key = ?', 'finance_payroll_seed_version');
  if (seeded && seeded.value === '1') return;

  const staffRows = all("SELECT id FROM users WHERE role IN ('teacher','admin') ORDER BY id");
  if (!staffRows.length) return; // main seed hasn't run yet (shouldn't happen, but stay safe)

  db.exec('BEGIN');
  try {
    const now = new Date();
    const nowIso = now.toISOString();
    const rateDefaults = {
      'ADM-001': [450000, 60000, 25000],
      'TCH-001': [280000, 35000, 15000],
      'TCH-002': [260000, 30000, 12000],
    };
    staffRows.forEach(s => {
      const [base, allow, ded] = rateDefaults[s.id] || [220000, 20000, 10000];
      run(
        `INSERT INTO staff_pay_rates (staff_id, base_salary, allowances, deductions, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(staff_id) DO NOTHING`,
        s.id, base, allow, ded, nowIso
      );
    });

    const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const prevPeriod = periodString(prevDate);
    const currentPeriod = periodString(now);
    staffRows.forEach(s => {
      const [base, allow, ded] = rateDefaults[s.id] || [220000, 20000, 10000];
      const net = base + allow - ded;
      const prevPaidAt = new Date(prevDate.getFullYear(), prevDate.getMonth(), 28).toISOString();
      run(
        `INSERT INTO staff_salaries (staff_id, period, base_salary, allowances, deductions, net_salary, status, paid_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'paid', ?, 'ADM-001', ?)`,
        s.id, prevPeriod, base, allow, ded, net, prevPaidAt, prevPaidAt
      );
    });
    // Leave the current period unprocessed for TCH-002 and ADM-001, but show
    // one staff member already processed-but-unpaid so both screens have data.
    const [tBase, tAllow, tDed] = rateDefaults['TCH-001'];
    run(
      `INSERT INTO staff_salaries (staff_id, period, base_salary, allowances, deductions, net_salary, status, created_by, created_at)
       VALUES ('TCH-001', ?, ?, ?, ?, ?, 'pending', 'ADM-001', ?)`,
      currentPeriod, tBase, tAllow, tDed, tBase + tAllow - tDed, nowIso
    );

    run(
      `INSERT INTO staff_loans (staff_id, loan_type, amount, reason, monthly_deduction, repayment_status, issued_at, created_by)
       VALUES ('TCH-001', 'loan', 150000, 'Emergency medical expense for family member', 25000, 'repaying', ?, 'ADM-001')`,
      new Date(now.getFullYear(), now.getMonth() - 2, 10).toISOString()
    );
    run(
      `INSERT INTO staff_loans (staff_id, loan_type, amount, reason, monthly_deduction, repayment_status, issued_at, created_by)
       VALUES ('TCH-002', 'advance', 40000, 'Salary advance ahead of school resumption', 0, 'outstanding', ?, 'ADM-001')`,
      new Date(now.getFullYear(), now.getMonth(), 3).toISOString()
    );

    const reqBase = new Date(now.getFullYear(), now.getMonth(), 2);
    const req1 = run(
      `INSERT INTO expense_requests (title, category, amount, reason, requested_by, status, requested_at)
       VALUES ('Classroom cleaning supplies', 'Facilities', 18500, 'Restock cleaning supplies for Primary block', 'TCH-001', 'pending', ?)`,
      reqBase.toISOString()
    );
    const req2 = run(
      `INSERT INTO expense_requests (title, category, amount, reason, requested_by, status, approved_by, approved_at, requested_at)
       VALUES ('Inter-house sports refreshments', 'Events', 65000, 'Drinks and snacks for sports day', 'TCH-002', 'approved', 'ADM-001', ?, ?)`,
      reqBase.toISOString(), reqBase.toISOString()
    );
    run(
      `INSERT INTO expense_requests (title, category, amount, reason, requested_by, status, approved_by, approved_at, requested_at)
       VALUES ('New printer for front office', 'Equipment', 220000, 'Old printer beyond repair', 'ADM-001', 'rejected', 'ADM-001', ?, ?)`,
      reqBase.toISOString(), reqBase.toISOString()
    );
    const dispensedAt = new Date(now.getFullYear(), now.getMonth(), 5).toISOString();
    const req4 = run(
      `INSERT INTO expense_requests (title, category, amount, reason, requested_by, status, approved_by, approved_at, requested_at)
       VALUES ('Diesel for generator', 'Utilities', 45000, 'Fuel for backup generator', 'TCH-001', 'dispensed', 'ADM-001', ?, ?)`,
      dispensedAt, dispensedAt
    );
    run(
      `INSERT INTO expenses (category, description, amount, expense_date, request_id, recorded_by, created_at)
       VALUES ('Utilities', 'Diesel for generator', 45000, ?, ?, 'ADM-001', ?)`,
      dispensedAt.slice(0, 10), Number(req4.lastInsertRowid), dispensedAt
    );

    [
      ['Stationery', 'Exercise books and office stationery', 32000, new Date(now.getFullYear(), now.getMonth(), 6)],
      ['Maintenance', 'Plumbing repairs in staff wing', 27500, new Date(now.getFullYear(), now.getMonth(), 9)],
      ['Utilities', 'Electricity bill for the term', 98000, new Date(now.getFullYear(), now.getMonth() - 1, 20)],
    ].forEach(([category, description, amount, date]) => run(
      `INSERT INTO expenses (category, description, amount, expense_date, recorded_by, created_at)
       VALUES (?, ?, ?, ?, 'ADM-001', ?)`,
      category, description, amount, date.toISOString().slice(0, 10), date.toISOString()
    ));

    [
      ['School Fees', 'Term 2 fee payments (bulk deposit)', 4250000, new Date(now.getFullYear(), now.getMonth(), 4)],
      ['Donations', 'PTA fundraising contribution', 150000, new Date(now.getFullYear(), now.getMonth(), 11)],
      ['Uniform Sales', 'Sale of school uniforms', 62000, new Date(now.getFullYear(), now.getMonth() - 1, 18)],
    ].forEach(([category, description, amount, date]) => run(
      `INSERT INTO income_entries (category, description, amount, income_date, recorded_by, created_at)
       VALUES (?, ?, ?, ?, 'ADM-001', ?)`,
      category, description, amount, date.toISOString().slice(0, 10), date.toISOString()
    ));

    run(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      'finance_payroll_seed_version',
      '1'
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function seedDatabase() {
  const seeded = one('SELECT value FROM schema_meta WHERE key = ?', 'seed_version');
  if (seeded && seeded.value === '1') return;

  db.exec('BEGIN');
  try {
    run('DELETE FROM result_entries');
    run('DELETE FROM result_batches');
    run('DELETE FROM teacher_assignments');
    run('DELETE FROM students');
    run('DELETE FROM subjects');
    run('DELETE FROM classes');
    run('DELETE FROM academic_terms');
    run('DELETE FROM sessions');
    run('DELETE FROM users');

    const users = [
      ['STU-2024-0421', 'student', 'amara123', 'Amara Osei', 'Amara', 'AO', null, null, 'Grade 4 - Class 4B'],
      ['STU-2024-0388', 'student', 'kwame456', 'Kwame Mensah', 'Kwame', 'KM', null, null, 'Grade 4 - Class 4A'],
      ['TCH-001', 'teacher', 'teach123', 'Mr. Adeyemi', 'Mr. Adeyemi', 'AA', 'class_teacher', 'MR. ADEYEMI', null],
      ['TCH-002', 'teacher', 'teach456', 'Mrs. Eze', 'Mrs. Eze', 'ME', 'subject_teacher', 'MRS. EZE', null],
      ['ADM-001', 'admin', 'admin123', 'Mrs. Chukwu', 'Mrs. Chukwu', 'MC', null, null, null],
    ];
    users.forEach(u => {
      const row = [...u];
      row[2] = hashPassword(row[2]);
      return run(
        `INSERT INTO users (id, role, password, name, first_name, initials, teacher_type, chip, grade)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...row
      );
    });

    run('INSERT INTO academic_terms (id, session_label, term_label, is_active) VALUES (?, ?, ?, ?)', 1, '2025/2026', 'Term 2', 1);

    [
      ['4A', 'Class 4A'],
      ['4B', 'Class 4B'],
      ['5A', 'Class 5A'],
    ].forEach(c => run('INSERT INTO classes (code, label) VALUES (?, ?)', ...c));

    [
      'Mathematics',
      'English Language',
      'Basic Science',
      'Social Studies',
      'Creative Arts',
      'French',
      'ICT',
      'Physical Education',
    ].forEach(name => run('INSERT INTO subjects (name) VALUES (?)', name));

    const students = [
      ['STU-2024-0421', 'Amara Osei', 'AO', 'F', 81, 94, '4B'],
      ['STU-2024-0388', 'Kwame Mensah', 'KM', 'M', 76, 89, '4B'],
      ['STU-2024-0412', 'Chidera Nwosu', 'CN', 'M', 84, 97, '4B'],
      ['STU-2024-0430', 'Fatima Bello', 'FB', 'F', 72, 91, '4B'],
      ['STU-2024-0441', 'Emeka Okafor', 'EO', 'M', 65, 88, '4B'],
      ['STU-2024-0455', 'Yewande Adebisi', 'YA', 'F', 90, 100, '4B'],
      ['STU-2024-0460', 'Kofi Asante', 'KA', 'M', 58, 83, '4B'],
      ['STU-2024-0471', 'Blessing Eze', 'BE', 'F', 79, 95, '4B'],
      ['STU-2024-0482', 'Usman Garba', 'UG', 'M', 68, 86, '4B'],
      ['STU-2024-0493', 'Sade Oluwole', 'SO', 'F', 88, 98, '4B'],
      ['STU-2024-0504', 'Tunde Bakare', 'TB', 'M', 73, 90, '4B'],
      ['STU-2024-0515', 'Ngozi Obi', 'NO', 'F', 82, 93, '4B'],
      ['STU-2024-0301', 'Ade Coker', 'AC', 'M', 77, 92, '4A'],
      ['STU-2024-0312', 'Miriam Asare', 'MA', 'F', 85, 96, '4A'],
      ['STU-2024-0323', 'Chukwudi Onu', 'CO', 'M', 62, 80, '4A'],
      ['STU-2024-0334', 'Habiba Musa', 'HM', 'F', 91, 99, '4A'],
      ['STU-2024-0345', 'Seun Adesanya', 'SA', 'M', 70, 87, '4A'],
      ['STU-2024-0356', 'Adaeze Nkem', 'AN', 'F', 78, 94, '4A'],
      ['STU-2024-0367', 'Femi Ogunyemi', 'FO', 'M', 55, 75, '4A'],
      ['STU-2024-0378', 'Efua Mensah', 'EM', 'F', 83, 97, '4A'],
      ['STU-2023-0101', 'Zara Ahmed', 'ZA', 'F', 89, 95, '5A'],
      ['STU-2023-0112', 'Emmanuel Diop', 'ED', 'M', 74, 88, '5A'],
      ['STU-2023-0123', 'Nneka Uche', 'NU', 'F', 81, 92, '5A'],
      ['STU-2023-0134', 'Oluwaseun Bada', 'OB', 'M', 67, 84, '5A'],
      ['STU-2023-0145', 'Amina Kante', 'AK', 'F', 93, 100, '5A'],
      ['STU-2023-0156', 'Samuel Owusu', 'SO', 'M', 71, 89, '5A'],
    ];
    students.forEach(s => run(
      'INSERT INTO students (id, name, initials, gender, avg, att, class_code) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ...s
    ));

    const mathId = one('SELECT id FROM subjects WHERE name = ?', 'Mathematics').id;
    const englishId = one('SELECT id FROM subjects WHERE name = ?', 'English Language').id;
    [
      ['TCH-001', 'class_teacher', '4A', mathId],
      ['TCH-001', 'class_teacher', '4B', mathId],
      ['TCH-002', 'subject_teacher', '4B', englishId],
      ['TCH-002', 'subject_teacher', '5A', englishId],
    ].forEach(a => run(
      'INSERT INTO teacher_assignments (teacher_id, teacher_type, class_code, subject_id) VALUES (?, ?, ?, ?)',
      ...a
    ));

    const assignment = one(
      `SELECT id FROM teacher_assignments
       WHERE teacher_id = ? AND class_code = ? AND subject_id = ?`,
      'TCH-001',
      '4B',
      mathId
    );
    const savedAt = '2026-05-10T14:32:00.000Z';
    const batch = run(
      `INSERT INTO result_batches (academic_id, assignment_id, teacher_id, class_code, subject_id, exam_type, saved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      1,
      assignment.id,
      'TCH-001',
      '4B',
      mathId,
      'Mid-Term Exam',
      savedAt
    );
    const batchId = Number(batch.lastInsertRowid);
    [
      ['STU-2024-0421', 34, null, 34],
      ['STU-2024-0388', 30, null, 30],
      ['STU-2024-0412', 36, null, 36],
      ['STU-2024-0430', 29, null, 29],
      ['STU-2024-0441', 24, null, 24],
      ['STU-2024-0455', 37, null, 37],
      ['STU-2024-0460', 20, null, 20],
      ['STU-2024-0471', 32, null, 32],
      ['STU-2024-0482', 27, null, 27],
      ['STU-2024-0493', 35, null, 35],
      ['STU-2024-0504', 30, null, 30],
      ['STU-2024-0515', 34, null, 34],
    ].forEach(e => run(
      'INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score) VALUES (?, ?, ?, ?, ?)',
      batchId,
      ...e
    ));

    run(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      'seed_version',
      '1'
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ── FEES / BURSARY SCHEMA (Finance MVP: invoices + payments) ──
// Kept as its own function/tables (not merged into createSchema()'s big
// template literal) so this can land independently of sibling finance
// sub-areas (Payroll/Expenses, Store/Accounting) without touching shared code.
function createFeesSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fee_invoices (
      id INTEGER PRIMARY KEY,
      student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      academic_id INTEGER NOT NULL REFERENCES academic_terms(id),
      class_code TEXT NOT NULL REFERENCES classes(code),
      fee_type TEXT NOT NULL,
      description TEXT,
      amount REAL NOT NULL,
      due_date TEXT,
      created_by TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fee_payments (
      id INTEGER PRIMARY KEY,
      invoice_id INTEGER NOT NULL REFERENCES fee_invoices(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      method TEXT NOT NULL,
      reference TEXT,
      status TEXT NOT NULL DEFAULT 'successful' CHECK(status IN ('successful','pending','failed')),
      note TEXT,
      recorded_by TEXT NOT NULL REFERENCES users(id),
      recorded_at TEXT NOT NULL
    );
  `);
}

// One-off demo data for Fees/Bursary so the finance screens aren't empty on a
// fresh database. Gated by its own schema_meta key (independent of the main
// seed_version) so it can be added/rerun without touching seedDatabase().
function seedFeesDemoData() {
  const seeded = one('SELECT value FROM schema_meta WHERE key = ?', 'fees_seed_version');
  if (seeded && seeded.value === '1') return;
  if (one('SELECT COUNT(*) AS count FROM students').count === 0) return;

  db.exec('BEGIN');
  try {
    const academic = one('SELECT id FROM academic_terms WHERE is_active = 1');
    const academicId = academic ? academic.id : 1;
    const admin = one("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
    const createdBy = admin ? admin.id : 'ADM-001';

    // Backfill a parent email for a handful of demo students (only where one
    // isn't already set) so Family Fees History has real families to show.
    const setParentEmail = (studentId, email) => run(
      `UPDATE students SET parent_email = ? WHERE id = ? AND (parent_email IS NULL OR parent_email = '')`,
      email, studentId
    );
    [
      ['STU-2024-0421', 'osei.family@example.com'],
      ['STU-2024-0388', 'mensah.family@example.com'],
      ['STU-2024-0412', 'nwosu.family@example.com'],
      ['STU-2024-0430', 'bello.family@example.com'],
      ['STU-2024-0441', 'okafor.family@example.com'],
      ['STU-2024-0455', 'adebisi.family@example.com'],
      ['STU-2024-0301', 'coker.family@example.com'],
      ['STU-2024-0334', 'musa.family@example.com'],
      ['STU-2024-0345', 'adesanya.family@example.com'],
      ['STU-2023-0101', 'ahmed.family@example.com'],
      ['STU-2023-0112', 'diop.family@example.com'],
      ['STU-2023-0123', 'uche.family@example.com'],
    ].forEach(([studentId, email]) => setParentEmail(studentId, email));

    const invoice = (studentId, feeType, description, amount, dueDate, createdAt) => {
      const result = run(
        `INSERT INTO fee_invoices (student_id, academic_id, class_code, fee_type, description, amount, due_date, created_by, created_at)
         VALUES (?, ?, (SELECT class_code FROM students WHERE id = ?), ?, ?, ?, ?, ?, ?)`,
        studentId, academicId, studentId, feeType, description, amount, dueDate, createdBy, createdAt
      );
      return Number(result.lastInsertRowid);
    };
    const payment = (invoiceId, amount, method, reference, status, recordedAt, note) => {
      run(
        `INSERT INTO fee_payments (invoice_id, amount, method, reference, status, note, recorded_by, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        invoiceId, amount, method, reference, status, note || null, createdBy, recordedAt
      );
    };

    // Fully paid
    let inv = invoice('STU-2024-0421', 'Tuition Fee', 'Term 2 Tuition', 85000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 85000, 'Bank Transfer', 'TRX-10021', 'successful', '2026-05-20T10:12:00.000Z', 'Paid in full via bank transfer');

    // Partially paid
    inv = invoice('STU-2024-0388', 'Tuition Fee', 'Term 2 Tuition', 85000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 50000, 'Cash', 'RCPT-2201', 'successful', '2026-05-25T11:00:00.000Z', 'First installment');

    // Unpaid, overdue
    invoice('STU-2024-0412', 'Tuition Fee', 'Term 2 Tuition', 85000, '2026-06-15', '2026-05-11T09:00:00.000Z');

    // Bus fee, unpaid + not yet due (soft demo of a non-tuition fee type)
    invoice('STU-2024-0430', 'Bus Fee', 'Term 2 Transport Levy', 15000, '2026-09-01', '2026-05-12T09:00:00.000Z');
    // ... plus a paid tuition invoice for the same student
    inv = invoice('STU-2024-0430', 'Tuition Fee', 'Term 2 Tuition', 85000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 85000, 'Card Payment', 'TRX-10098', 'successful', '2026-05-18T08:40:00.000Z', null);

    // Pending payment awaiting review (Review Payment Proofs demo)
    inv = invoice('STU-2024-0441', 'Tuition Fee', 'Term 2 Tuition', 85000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 85000, 'Bank Transfer', 'TRX-PENDING-01', 'pending', '2026-06-02T13:20:00.000Z', 'Awaiting bank confirmation');

    // Failed attempt demo
    inv = invoice('STU-2024-0455', 'Tuition Fee', 'Term 2 Tuition', 85000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 85000, 'Card Payment', 'TRX-FAIL-01', 'failed', '2026-05-28T16:05:00.000Z', 'Card declined');

    // Class 4A students
    inv = invoice('STU-2024-0301', 'Tuition Fee', 'Term 2 Tuition', 80000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 80000, 'Bank Transfer', 'TRX-10145', 'successful', '2026-05-22T09:30:00.000Z', null);

    invoice('STU-2024-0334', 'Tuition Fee', 'Term 2 Tuition', 80000, '2026-06-15', '2026-05-11T09:00:00.000Z');

    inv = invoice('STU-2024-0345', 'Development Levy', 'Annual Development Levy', 20000, '2026-07-01', '2026-05-15T09:00:00.000Z');
    payment(inv, 10000, 'Cash', 'RCPT-2306', 'successful', '2026-06-01T12:00:00.000Z', 'Partial payment');

    // Class 5A students
    inv = invoice('STU-2023-0101', 'Tuition Fee', 'Term 2 Tuition', 90000, '2026-06-15', '2026-05-11T09:00:00.000Z');
    payment(inv, 90000, 'Bank Transfer', 'TRX-10201', 'successful', '2026-05-19T14:00:00.000Z', null);

    invoice('STU-2023-0112', 'Tuition Fee', 'Term 2 Tuition', 90000, '2026-06-15', '2026-05-11T09:00:00.000Z');

    inv = invoice('STU-2023-0123', 'Exam Fee', 'Term 2 Exam Fee', 8000, '2026-06-20', '2026-05-15T09:00:00.000Z');
    payment(inv, 8000, 'USSD', 'TRX-10245', 'successful', '2026-05-30T10:10:00.000Z', null);

    run(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      'fees_seed_version',
      '1'
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ── FINANCE: STORE & INVENTORY / ACCOUNTING SCHEMA + SEED ──────────────────
// Self-contained schema/seed for the Store & Inventory and Accounting
// sub-areas of the Finance module. Kept separate from createSchema()/
// seedDatabase() above (core academics data) so this can evolve without
// touching that shared boilerplate.
function createStoreAccountingSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_categories (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT
    );

    CREATE TABLE IF NOT EXISTS store_products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      sku TEXT UNIQUE,
      category_id INTEGER REFERENCES store_categories(id) ON DELETE SET NULL,
      price REAL NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      unit TEXT,
      stock_qty INTEGER NOT NULL DEFAULT 0,
      reorder_level INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_stock_movements (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES store_products(id) ON DELETE CASCADE,
      change_qty INTEGER NOT NULL,
      reason TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_orders (
      id INTEGER PRIMARY KEY,
      order_no TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL DEFAULT 'pos',
      customer_name TEXT,
      status TEXT NOT NULL DEFAULT 'completed',
      subtotal REAL NOT NULL DEFAULT 0,
      discount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      payment_method TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES store_orders(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES store_products(id) ON DELETE SET NULL,
      product_name TEXT NOT NULL,
      unit_price REAL NOT NULL,
      qty INTEGER NOT NULL,
      line_total REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_requisitions (
      id INTEGER PRIMARY KEY,
      item_description TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      department TEXT,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL,
      decided_by TEXT REFERENCES users(id),
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS store_banners (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      subtitle TEXT,
      image_url TEXT,
      link_url TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS store_homepage_sections (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      section_type TEXT NOT NULL DEFAULT 'custom',
      content TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acct_accounts (
      id INTEGER PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('asset','liability','equity','income','expense')),
      normal_balance TEXT NOT NULL CHECK(normal_balance IN ('debit','credit')),
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS acct_journal_entries (
      id INTEGER PRIMARY KEY,
      entry_no TEXT NOT NULL UNIQUE,
      entry_date TEXT NOT NULL,
      memo TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acct_journal_lines (
      id INTEGER PRIMARY KEY,
      entry_id INTEGER NOT NULL REFERENCES acct_journal_entries(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES acct_accounts(id),
      debit REAL NOT NULL DEFAULT 0,
      credit REAL NOT NULL DEFAULT 0,
      description TEXT
    );

    CREATE TABLE IF NOT EXISTS acct_contacts (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'vendor' CHECK(type IN ('vendor','customer')),
      email TEXT,
      phone TEXT,
      address TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acct_bills (
      id INTEGER PRIMARY KEY,
      contact_id INTEGER REFERENCES acct_contacts(id) ON DELETE SET NULL,
      doc_no TEXT,
      doc_type TEXT NOT NULL DEFAULT 'bill' CHECK(doc_type IN ('bill','invoice')),
      issue_date TEXT NOT NULL,
      due_date TEXT,
      amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unpaid',
      notes TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acct_budgets (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES acct_accounts(id) ON DELETE CASCADE,
      period_label TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS acct_bank_transactions (
      id INTEGER PRIMARY KEY,
      txn_date TEXT NOT NULL,
      description TEXT,
      amount REAL NOT NULL,
      txn_type TEXT NOT NULL CHECK(txn_type IN ('debit','credit')),
      reconciled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acct_tax_records (
      id INTEGER PRIMARY KEY,
      period_label TEXT NOT NULL,
      tax_type TEXT NOT NULL,
      amount_due REAL NOT NULL DEFAULT 0,
      amount_paid REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      due_date TEXT,
      notes TEXT
    );
  `);
}

function seedStoreAccountingData() {
  const seeded = one('SELECT value FROM schema_meta WHERE key = ?', 'store_acct_seed_version');
  if (seeded && seeded.value === '1') return;

  db.exec('BEGIN');
  try {
    const now = new Date().toISOString();

    // Store categories + products
    const categories = [
      ['Uniforms', 'School uniforms and wearables'],
      ['Stationery', 'Books, pens, and writing supplies'],
      ['Accessories', 'Bags, bottles, and other accessories'],
    ];
    categories.forEach(c => run('INSERT INTO store_categories (name, description) VALUES (?, ?)', ...c));
    const catId = name => one('SELECT id FROM store_categories WHERE name = ?', name).id;

    const products = [
      ['School Uniform (Set)', 'UNI-001', catId('Uniforms'), 8000, 5000, 'set', 40, 10],
      ['Exercise Book (Pack of 5)', 'STA-001', catId('Stationery'), 1200, 700, 'pack', 150, 30],
      ['Little Scholars Backpack', 'ACC-001', catId('Accessories'), 6000, 3500, 'piece', 20, 5],
      ['Water Bottle', 'ACC-002', catId('Accessories'), 1500, 800, 'piece', 60, 15],
      ['Maths Textbook - Grade 4', 'STA-002', catId('Stationery'), 3500, 2200, 'piece', 25, 8],
    ];
    products.forEach(p => run(
      `INSERT INTO store_products (name, sku, category_id, price, cost, unit, stock_qty, reorder_level, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ...p, now
    ));

    // Sample completed order (already reflected in the seeded stock figures above)
    const order = run(
      `INSERT INTO store_orders (order_no, channel, customer_name, status, subtotal, discount, total, payment_method, created_by, created_at)
       VALUES (?, 'pos', ?, 'completed', ?, 0, ?, 'cash', ?, ?)`,
      'ORD-0001', 'Walk-in Customer', 4200, 4200, 'ADM-001', now
    );
    const orderId = Number(order.lastInsertRowid);
    const bookProduct = one('SELECT id, price FROM store_products WHERE sku = ?', 'STA-001');
    const bottleProduct = one('SELECT id, price FROM store_products WHERE sku = ?', 'ACC-002');
    run(
      `INSERT INTO store_order_items (order_id, product_id, product_name, unit_price, qty, line_total) VALUES (?, ?, ?, ?, ?, ?)`,
      orderId, bookProduct.id, 'Exercise Book (Pack of 5)', bookProduct.price, 2, bookProduct.price * 2
    );
    run(
      `INSERT INTO store_order_items (order_id, product_id, product_name, unit_price, qty, line_total) VALUES (?, ?, ?, ?, ?, ?)`,
      orderId, bottleProduct.id, 'Water Bottle', bottleProduct.price, 1, bottleProduct.price
    );

    run(
      `INSERT INTO store_requisitions (item_description, quantity, department, reason, status, requested_by, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      'A4 Paper Reams', 10, 'Front Office', 'Restocking printer paper', 'TCH-001', now
    );

    run(
      `INSERT INTO store_banners (title, subtitle, image_url, link_url, sort_order, is_active, created_at)
       VALUES (?, ?, ?, ?, 1, 1, ?)`,
      'Back to School Sale', '10% off all uniforms this week', '', '', now
    );

    run(
      `INSERT INTO store_homepage_sections (title, section_type, content, sort_order, is_active, created_at)
       VALUES (?, 'featured', ?, 1, 1, ?)`,
      'Featured Items', 'Uniforms, backpacks, and stationery essentials for the new term.', now
    );

    // Chart of accounts
    const accounts = [
      ['1000', 'Cash', 'asset', 'debit'],
      ['1010', 'Bank Account', 'asset', 'debit'],
      ['1200', 'Accounts Receivable', 'asset', 'debit'],
      ['1500', 'Inventory', 'asset', 'debit'],
      ['2000', 'Accounts Payable', 'liability', 'credit'],
      ['3000', "Fund Balance / Equity", 'equity', 'credit'],
      ['4000', 'Tuition & Fees Income', 'income', 'credit'],
      ['4100', 'Store Sales Income', 'income', 'credit'],
      ['5000', 'Salaries Expense', 'expense', 'debit'],
      ['5100', 'Utilities Expense', 'expense', 'debit'],
      ['5200', 'Supplies Expense', 'expense', 'debit'],
    ];
    accounts.forEach(a => run(
      'INSERT INTO acct_accounts (code, name, type, normal_balance, is_active) VALUES (?, ?, ?, ?, 1)',
      ...a
    ));
    const acctId = code => one('SELECT id FROM acct_accounts WHERE code = ?', code).id;

    function insertEntry(entryNo, date, memo, lines) {
      const entry = run(
        `INSERT INTO acct_journal_entries (entry_no, entry_date, memo, created_by, created_at) VALUES (?, ?, ?, ?, ?)`,
        entryNo, date, memo, 'ADM-001', now
      );
      const entryId = Number(entry.lastInsertRowid);
      lines.forEach(l => run(
        `INSERT INTO acct_journal_lines (entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, ?, ?)`,
        entryId, acctId(l.code), l.debit || 0, l.credit || 0, l.description || ''
      ));
    }

    insertEntry('JE-0001', '2026-01-05', 'Opening fund balance', [
      { code: '1000', debit: 500000, description: 'Opening cash balance' },
      { code: '3000', credit: 500000, description: 'Opening fund balance' },
    ]);
    insertEntry('JE-0002', '2026-01-20', 'Store sale - till reconciliation', [
      { code: '1000', debit: 4200, description: 'Cash from ORD-0001' },
      { code: '4100', credit: 4200, description: 'Store sales revenue' },
    ]);
    insertEntry('JE-0003', '2026-02-02', 'Paid electricity bill', [
      { code: '5100', debit: 25000, description: 'February electricity bill' },
      { code: '1000', credit: 25000, description: 'Paid from cash' },
    ]);

    // Contacts + bills
    const vendor = run(
      `INSERT INTO acct_contacts (name, type, email, phone, address, created_at) VALUES (?, 'vendor', ?, ?, ?, ?)`,
      'ABC Stationery Suppliers', 'sales@abcstationery.example', '+234 800 000 0000', 'Lagos, Nigeria', now
    );
    run(
      `INSERT INTO acct_contacts (name, type, email, phone, address, created_at) VALUES (?, 'customer', ?, ?, ?, ?)`,
      'Parent-Teacher Association', 'pta@littlescholars.example', '+234 800 111 2222', 'On campus', now
    );
    run(
      `INSERT INTO acct_bills (contact_id, doc_no, doc_type, issue_date, due_date, amount, status, notes, created_at)
       VALUES (?, 'BILL-0001', 'bill', '2026-02-10', '2026-03-10', 45000, 'unpaid', 'Stationery restock', ?)`,
      Number(vendor.lastInsertRowid), now
    );

    run(
      `INSERT INTO acct_budgets (account_id, period_label, amount, notes) VALUES (?, ?, ?, ?)`,
      acctId('5100'), '2025/2026 Term 2', 30000, 'Estimated utilities for the term'
    );

    run(
      `INSERT INTO acct_bank_transactions (txn_date, description, amount, txn_type, reconciled, created_at) VALUES (?, ?, ?, 'debit', 1, ?)`,
      '2026-01-05', 'Opening balance deposit', 500000, now
    );
    run(
      `INSERT INTO acct_bank_transactions (txn_date, description, amount, txn_type, reconciled, created_at) VALUES (?, ?, ?, 'credit', 0, ?)`,
      '2026-02-02', 'Electricity bill payment', 25000, now
    );

    run(
      `INSERT INTO acct_tax_records (period_label, tax_type, amount_due, amount_paid, status, due_date, notes)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      '2026 Q1', 'PAYE (Staff)', 60000, 0, '2026-04-15', 'Quarterly staff PAYE remittance'
    );

    run(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      'store_acct_seed_version', '1'
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
// ── END FINANCE: STORE & INVENTORY / ACCOUNTING SCHEMA + SEED ──────────────

// Production start-up: no demo people, no known passwords. Creates one admin
// (password from the ADMIN_PASSWORD env var) plus the school's real class /
// arm / subject structure, and nothing else. Runs only while no admin exists.
function bootstrapProduction() {
  if (one('SELECT id FROM users WHERE role = ? LIMIT 1', 'admin')) return;
  const password = process.env.ADMIN_PASSWORD || '';
  if (password.length < 8) {
    throw new Error('ADMIN_PASSWORD env var (at least 8 characters) is required on first production start to create the admin account.');
  }
  const adminName = cleanText(process.env.ADMIN_NAME) || 'School Administrator';
  db.exec('BEGIN');
  try {
    run(
      `INSERT INTO users (id, role, password, name, first_name, initials) VALUES (?, 'admin', ?, ?, ?, ?)`,
      'ADM-001', hashPassword(password), adminName, firstNameFromName(adminName), initialsFromName(adminName)
    );
    run(
      'INSERT INTO academic_terms (id, session_label, term_label, is_active) VALUES (1, ?, ?, 1)',
      cleanText(process.env.ACADEMIC_SESSION) || '2025/2026',
      cleanText(process.env.ACADEMIC_TERM) || 'Term 2'
    );
    [
      ['CR', 'Creche', 'Creche', []],
      ['KG', 'Kindergarten', 'Nursery', ['Dove', 'Eagle']],
      ['RC', 'Reception', 'Nursery', ['Blue Bell', 'Camelia']],
      ['PS1', 'Pre-School 1', 'Nursery', ['Platinum', 'Orange']],
      ['PS2', 'Pre-School 2', 'Nursery', ['Opal', 'Ruby']],
      ['Y1', 'Year 1', 'Primary', ['Indigo', 'Violet']],
      ['Y2', 'Year 2', 'Primary', ['Confluence', 'Peninsula']],
      ['Y3', 'Year 3', 'Primary', ['Jaguar', 'Lynx']],
      ['Y4', 'Year 4', 'Primary', ['Bauxite', 'Columbite']],
      ['Y5', 'Year 5', 'Primary', ['Mars', 'Venus']],
      ['Y6', 'Year 6', 'Primary', ['Jupiter']],
    ].forEach(([code, label, category, arms]) => {
      run('INSERT INTO classes (code, label, category) VALUES (?, ?, ?)', code, label, category);
      arms.forEach(name => run('INSERT INTO class_arms (class_code, name) VALUES (?, ?)', code, name));
    });
    [
      'Mathematics', 'English Language', 'Basic Science', 'Social Studies', 'Creative Arts', 'French', 'ICT',
      'Physical Education', 'Literacy', 'Numeracy', 'Bible Knowledge', 'News & Conversation', 'Fine Arts',
      'Cultural', 'Practical Life', 'Rhyme', 'Primary Science', 'Q.A.T', 'V.A.T', 'Yoruba Language', 'Diction',
      'Computer', 'Igbo Language', 'Music', 'Vocational Aptitude', 'Hand Writing', 'Creative Writing',
      'C.R.K/I.R.K', 'History',
    ].forEach(name => run('INSERT INTO subjects (name) VALUES (?)', name));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

createSchema();
createFeesSchema();
createFinancePayrollSchema();
createStoreAccountingSchema();
if (EXAM_MODE) {
  // everything comes from the exam pack loaded in the Exam Console
} else if (IS_PROD) {
  bootstrapProduction();
} else {
  seedDatabase();
  seedFeesDemoData();
  seedFinancePayrollDemoData();
  seedStoreAccountingData();
}
migratePlaintextPasswords();
backfillMissingStudentUsers();
if (!EXAM_MODE) seedStarterComments();
loadGradeScale();
// Enroll Students (wizard, families, bulk enrol, self registration)
const enrolment = createEnrolment({
  db, one, all, run, ensureColumn, valueFromMeta, setMeta, cleanText, readJson, sendJson, requireUser, hashPassword,
  saveDataUrl, adminSetupPayload, initialsFromName, activeAcademic, classHasArms, parseXlsxFirstSheet,
  DEFAULT_STUDENT_PASSWORD, makeStudentIdGenerator, assignClassTeacherToClass, adminLevel,
});
enrolment.createSchema();
// View Students + Students Registry (class history, archive)
const studentsMod = createStudents({
  db, one, all, run, ensureColumn, cleanText, readJson, sendJson, requireUser, activeAcademic, adminSetupPayload,
  zipFiles: enrolment.zipFiles, pupilRecord: enrolment.pupilRecord, schoolInfoFromMeta,
  hashPassword, absoluteAssetPath, gradeScale: () => gradeScale, UPLOAD_DIR, DATA_DIR,
});
studentsMod.createSchema();
// Academics › New Term Setup
const termSetup = createTermSetup({
  db, one, all, run, cleanText, readJson, sendJson, requireUser, valueFromMeta, setMeta,
  activeAcademic, classHasArms, adminSetupPayload,
  recordHistory: (...args) => studentsMod.recordHistory(...args),
});
termSetup.createSchema();
// Finance: fees, income & expenses, payroll, store & inventory, accounting
const finance = createFinance({
  db, one, all, run, ensureColumn, valueFromMeta, setMeta, cleanText, readJson, sendJson, requireUser, saveDataUrl,
  parseXlsxFirstSheet, activeAcademic, schoolInfoFromMeta, smtpConfigStatus, smtpSend, STAFF_TYPES, UPLOAD_DIR, DATA_DIR,
  // finance changes go into the Security & Activity Log
  audit: (req, user, action, detail) => security.audit(req, user, action, detail),
  currentUser: req => sessionUser(req),
});
finance.createSchema();
// Password rules, two-step admin login, activity log, idle sign-out, backups
const security = createSecurity({
  db, one, all, run, ensureColumn, cleanText, readJson, sendJson, requireUser, hashPassword, verifyPassword,
  smtpConfigStatus, smtpSend, zipFiles: enrolment.zipFiles, IS_PROD, DATA_DIR, UPLOAD_DIR, REPORT_DIR, COOKIE_NAME, parseCookies, adminGuard,
});
security.createSchema();
security.startBackups();
// Offline (LAN) CBT: exam packs, exam-server kit, results upload, exam mode
const cbtOffline = createCbtOffline({
  db, one, all, run, ensureColumn, cleanText, readJson, sendJson, requireUser, zipFiles: enrolment.zipFiles,
  markCbtAttempt, valueFromMeta, setMeta, ROOT, EXAM_MODE, PORT, paperQuestionSql,
});
cbtOffline.createSchema();
// Exam servers connected to the portal with keys (sync down, push results up)
const examSync = createExamSync({
  db, one, all, run, ensureColumn, cleanText, readJson, sendJson, requireUser, valueFromMeta, setMeta,
  adminLevel, schoolInfoFromMeta, ROOT, DATA_DIR, UPLOAD_DIR, EXAM_MODE, cbtOffline, paperQuestionSql,
});
examSync.createSchema();
// CBT trial runs: Try as a pupil online; trial papers, testers and /check on the exam computer
const cbtTrial = createCbtTrial({
  db, one, all, run, ensureColumn, cleanText, readJson, sendJson, requireUser, sessionUser, hashPassword,
  initialsFromName, firstNameFromName, valueFromMeta, setMeta, EXAM_MODE, cbtOffline, paperQuestionRows,
});
cbtTrial.createSchema();
cbtTrial.ensureDefaultTesters();
assignStudentUsernames();
// after every module's tables exist, so all their references move too
moveNonTeachingStaffToStaffIds();
enrolment.onClassChange(id => studentsMod.recordHistory(id));
// One-time cleanup: CBT questions used to need a manual admin "vet" step
// before they were usable. That approval step was removed — any question
// created before this change should still work immediately.
run('UPDATE cbt_questions SET vetted = 1 WHERE vetted = 0');
// Question banks: every question is filed under a session, a term and an exam
// (Mid-Term Exam or Final Exam). Questions saved before banks existed (or copied
// in without one) go into the current session and term, as Mid-Term Exam.
ensureColumn('cbt_questions', 'session_label', 'TEXT');
ensureColumn('cbt_questions', 'term_label', 'TEXT');
ensureColumn('cbt_questions', 'exam_type', 'TEXT');
{
  const current = activeAcademic();
  if (current) {
    run(`UPDATE cbt_questions SET session_label = ? WHERE COALESCE(session_label, '') = ''`, current.sessionLabel);
    run(`UPDATE cbt_questions SET term_label = ? WHERE COALESCE(term_label, '') = ''`, current.termLabel);
  }
  run(`UPDATE cbt_questions SET exam_type = 'Mid-Term Exam' WHERE COALESCE(exam_type, '') = ''`);
}

// ── CBT QUESTION BANKS ──
// A bank is one class and subject + session + term + exam. An exam paper (a
// cbt_schedule_subjects row) uses only the bank of its own schedule's session,
// term and "For Exam"; a schedule with no exam type set uses both of that term's
// banks. Labels are compared loosely ("2025-2026" = "2025/2026", any case).
function bankLabelSql(col) {
  return `REPLACE(LOWER(TRIM(COALESCE(${col}, ''))), '-', '/')`;
}
// SQL condition: question `q` is in the bank of paper `ss`
function paperBankSql(q = 'q', ss = 'ss') {
  return `${q}.class_code = ${ss}.class_code AND ${q}.subject_id = ${ss}.subject_id
    AND EXISTS (SELECT 1 FROM cbt_schedules bk WHERE bk.id = ${ss}.schedule_id
      AND ${bankLabelSql(`${q}.session_label`)} = ${bankLabelSql('bk.session_label')}
      AND ${bankLabelSql(`${q}.term_label`)} = ${bankLabelSql('bk.term_label')}
      AND (COALESCE(bk.for_exam, '') = '' OR ${q}.exam_type = bk.for_exam))`;
}
// SQL condition: question `q` is served to pupils in paper `ss` (in its bank, and live)
function paperQuestionSql(q = 'q', ss = 'ss') {
  return `${paperBankSql(q, ss)} AND ${q}.question_type = 'Multiple Choice Question' AND ${q}.vetted = 1 AND ${q}.archived = 0`;
}
// The bank a request names: { sessionLabel, termLabel, examType }, or an error
function readQuestionBank(source) {
  const get = key => cleanText(typeof source.get === 'function' ? source.get(key) : source[key]);
  const bank = { sessionLabel: get('sessionLabel'), termLabel: get('termLabel'), examType: get('examType') };
  if (!bank.sessionLabel || !bank.termLabel || !bank.examType) return { error: 'Choose the session, term and exam (mid-term or final) for this question bank' };
  if (!EXAM_TYPES.includes(bank.examType)) return { error: 'The exam must be Mid-Term Exam or Final Exam' };
  return { bank };
}
// SQL filter for a question list: any of session / term / exam may be left as "All"
function bankFilterSql(source, q = 'q') {
  const clauses = [];
  const args = [];
  const session = cleanText(source.get('sessionLabel'));
  const term = cleanText(source.get('termLabel'));
  const exam = cleanText(source.get('examType'));
  if (session) { clauses.push(`${bankLabelSql(`${q}.session_label`)} = ${bankLabelSql('?')}`); args.push(session); }
  if (term) { clauses.push(`${bankLabelSql(`${q}.term_label`)} = ${bankLabelSql('?')}`); args.push(term); }
  if (exam) { clauses.push(`${q}.exam_type = ?`); args.push(exam); }
  return { sql: clauses.map(c => ` AND ${c}`).join(''), args };
}
// "Pull" questions into another bank: each is copied (same class and subject) and the
// original stays where it was. A question already in that bank (same wording) is skipped.
function copyQuestionsToBank(questions, bank, userId) {
  let copied = 0;
  let skipped = 0;
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const q of questions) {
      const already = one(
        `SELECT id FROM cbt_questions WHERE class_code = ? AND subject_id = ? AND question_text = ?
           AND ${bankLabelSql('session_label')} = ${bankLabelSql('?')} AND ${bankLabelSql('term_label')} = ${bankLabelSql('?')} AND exam_type = ?`,
        q.class_code, q.subject_id, q.question_text, bank.sessionLabel, bank.termLabel, bank.examType
      );
      if (already) { skipped += 1; continue; }
      run(
        `INSERT INTO cbt_questions (class_code, subject_id, question_type, question_text, marks, options, helper_hint, tags,
           answer_explanation, vetted, created_by, created_at, session_label, term_label, exam_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        q.class_code, q.subject_id, q.question_type, q.question_text, q.marks, q.options, q.helper_hint, q.tags,
        q.answer_explanation, userId, now, bank.sessionLabel, bank.termLabel, bank.examType
      );
      copied += 1;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { copied, skipped };
}
// The sessions and terms a bank can be for: the school's terms, plus any older ones questions still use
function questionBankTerms() {
  const seen = new Set();
  const terms = [];
  const add = (sessionLabel, termLabel) => {
    const key = `${sessionLabel}|${termLabel}`.toLowerCase().replace(/-/g, '/');
    if (!sessionLabel || !termLabel || seen.has(key)) return;
    seen.add(key);
    terms.push({ sessionLabel, termLabel });
  };
  all('SELECT session_label AS s, term_label AS t FROM academic_terms').forEach(r => add(r.s, r.t));
  all('SELECT DISTINCT session_label AS s, term_label AS t FROM cbt_questions').forEach(r => add(r.s, r.t));
  return terms.sort((a, b) => b.sessionLabel.localeCompare(a.sessionLabel) || a.termLabel.localeCompare(b.termLabel));
}

// The questions pupils get in one paper, in the order they are served
function paperQuestionRows(scheduleSubjectId, columns = 'q.id, q.question_text AS questionText, q.marks, q.options') {
  return all(
    `SELECT ${columns} FROM cbt_questions q JOIN cbt_schedule_subjects ss ON ss.id = ?
     WHERE ${paperQuestionSql()} ORDER BY q.id`,
    scheduleSubjectId
  );
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1_000_000) {
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return Object.fromEntries(header.split(';').map(part => {
    const [key, ...value] = part.trim().split('=');
    return [key, decodeURIComponent(value.join('='))];
  }).filter(([key]) => key));
}

// Signed-in user for this request (security.js also signs out idle sessions)
function sessionUser(req) {
  return security.sessionUser(req);
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    role: row.role,
    name: row.name,
    firstName: row.first_name,
    initials: row.initials,
    teacherType: row.teacher_type,
    chip: row.chip,
    grade: row.grade,
    adminLevel: row.role === 'admin' ? adminLevel(row.id) : null,
    scope: financeAccess.isFinanceUser(row) ? 'finance' : null,
    trial: !!row.trial,
    email: row.email || '',
    signaturePath: row.signature_path || '',
    ...profileFields(row),
  };
}

// Students' gender, photo and DOB already live on their students row / the
// report-sheet meta, so the profile reads (and writes) those same sources —
// one value shows on both the Profile page and the printed result sheet.
function profileFields(row) {
  const fields = {
    dob: row.dob || '',
    dateOfAppointment: row.date_of_appointment || '',
    gender: row.gender || '',
    religion: row.religion || '',
    bloodGroup: row.blood_group || '',
    address: row.address || '',
    phone: row.phone || '',
    photoPath: row.photo_path || '',
  };
  if (row.role === 'student') {
    const st = one('SELECT gender, photo_path FROM students WHERE id = ?', row.id);
    if (st) {
      fields.gender = st.gender === 'F' ? 'Female' : st.gender === 'M' ? 'Male' : (st.gender || '');
      fields.photoPath = st.photo_path || '';
    }
  }
  // A trial tester linked to a teacher shows that teacher's photo on the exam screen
  if (row.trial && !fields.photoPath && row.trial_teacher_id) {
    fields.photoPath = one('SELECT photo_path FROM users WHERE id = ?', row.trial_teacher_id)?.photo_path || '';
  }
  // The admin's profile signature *is* the Head of School signature that
  // prints on result sheets (same value as Settings → Signatures).
  if (row.role === 'admin') fields.signaturePath = valueFromMeta('head_signature_path', '');
  return fields;
}

const PROFILE_GENDERS = ['Male', 'Female'];
const PROFILE_BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const STAFF_TITLES = ['mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'engr', 'chief', 'rev', 'pastor', 'barr', 'alhaji', 'alhaja', 'sir', 'madam'];

function requireUser(req, res, role) {
  const user = sessionUser(req);
  if (!user) {
    sendJson(res, 401, { error: 'Authentication required' });
    return null;
  }
  if (role && user.role !== role) {
    sendJson(res, 403, { error: 'Forbidden' });
    return null;
  }
  return user;
}

// Class arm is only mandatory when the class actually has arms defined
// (e.g. Creche has none) — matches the admin's own "if it doesn't have an
// arm, it just doesn't appear" rule for these dropdowns.
function classHasArms(classCode) {
  return !!one('SELECT id FROM class_arms WHERE class_code = ? LIMIT 1', classCode);
}

function activeAcademic() {
  return one('SELECT id, session_label AS sessionLabel, term_label AS termLabel FROM academic_terms WHERE is_active = 1');
}

// Anonymous Gregorian algorithm (Meeus/Jones/Butcher) for the date of Easter
// Sunday in a given year — needed since Good Friday / Easter Monday shift
// every year and can't just be hardcoded.
function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function isoDate(d) { return d.toISOString().slice(0, 10); }

// Nigeria's fixed-date public holidays plus the Easter-derived ones. Islamic
// holidays (Eid el-Fitr, Eid el-Kabir) follow the lunar calendar and can't be
// computed reliably in advance, so those are left for the admin to add by
// hand, same as any other school-specific closure day.
function nigerianFixedHolidays(year) {
  const easter = easterSunday(year);
  const goodFriday = new Date(easter); goodFriday.setUTCDate(easter.getUTCDate() - 2);
  const easterMonday = new Date(easter); easterMonday.setUTCDate(easter.getUTCDate() + 1);
  return [
    { date: `${year}-01-01`, label: "New Year's Day" },
    { date: isoDate(goodFriday), label: 'Good Friday' },
    { date: isoDate(easterMonday), label: 'Easter Monday' },
    { date: `${year}-05-01`, label: "Workers' Day" },
    { date: `${year}-05-27`, label: "Children's Day" },
    { date: `${year}-06-12`, label: 'Democracy Day' },
    { date: `${year}-10-01`, label: 'Independence Day' },
    { date: `${year}-12-25`, label: 'Christmas Day' },
    { date: `${year}-12-26`, label: 'Boxing Day' },
  ];
}

// Idempotent: only inserts holidays that fall inside the range and aren't
// already there (UNIQUE(academic_id, holiday_date) makes repeat calls safe).
function seedHolidaysForRange(academicId, startDate, endDate) {
  const startYear = Number(startDate.slice(0, 4));
  const endYear = Number(endDate.slice(0, 4));
  for (let y = startYear; y <= endYear; y++) {
    for (const h of nigerianFixedHolidays(y)) {
      if (h.date < startDate || h.date > endDate) continue;
      try {
        run('INSERT INTO term_holidays (academic_id, holiday_date, label) VALUES (?, ?, ?)', academicId, h.date, h.label);
      } catch (err) { /* already exists */ }
    }
  }
}

// Counts weekdays (Mon-Fri) in [startDate, endDate] minus any that are
// marked as a holiday. Returns null if the term has no date range set yet.
// uptoDate (YYYY-MM-DD, optional): count only up to that day, e.g. mid-term so far
function computeSchoolDays(academicId, uptoDate = null) {
  const term = one('SELECT start_date AS startDate, end_date AS endDate FROM academic_terms WHERE id = ?', academicId);
  if (!term || !term.startDate || !term.endDate) return null;
  const holidays = new Set(all('SELECT holiday_date AS d FROM term_holidays WHERE academic_id = ?', academicId).map(r => r.d));
  termSetup.holidayDates(term.startDate, term.endDate).forEach(d => holidays.add(d));
  let count = 0;
  const cursor = new Date(`${term.startDate}T00:00:00Z`);
  const end = new Date(`${uptoDate && uptoDate < term.endDate ? uptoDate : term.endDate}T00:00:00Z`);
  while (cursor <= end) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6 && !holidays.has(isoDate(cursor))) count++;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
}

function studentRowsForClass(classCode) {
  return all(
    `SELECT st.id, st.name, st.initials, st.gender, st.avg, st.att, st.class_code AS classCode,
            st.class_arm_id AS classArmId, ca.name AS classArmName, st.photo_path AS photoPath, u.username
     FROM students st
     LEFT JOIN class_arms ca ON ca.id = st.class_arm_id
     LEFT JOIN users u ON u.id = st.id
     WHERE st.class_code = ?
     ORDER BY st.name`,
    classCode
  );
}

function teacherContexts(teacherId) {
  const academic = activeAcademic();
  const teacher = one('SELECT teacher_type AS teacherType FROM users WHERE id = ? AND role = ?', teacherId, 'teacher');
  const rows = all(
    `SELECT
       ta.id,
       ta.teacher_id AS teacherId,
       ta.teacher_type AS teacherType,
       ta.class_code AS classCode,
       c.label AS classLabel,
       s.id AS subjectId,
       s.name AS subjectName
     FROM teacher_assignments ta
     JOIN classes c ON c.code = ta.class_code
     JOIN subjects s ON s.id = ta.subject_id
     WHERE ta.teacher_id = ?
     ORDER BY c.code, s.name`,
    teacherId
  );
  // each class keeps its place; within a primary class the subjects follow the school's order
  const byClass = new Map();
  rows.forEach(row => byClass.set(row.classCode, [...(byClass.get(row.classCode) || []), row]));
  const ordered = [...byClass.entries()].flatMap(([classCode, list]) => sortSubjectsForClass(classCode, list));
  return ordered.filter(row => teacher && row.teacherType === teacher.teacherType &&
    (row.teacherType !== 'subject_teacher' || !isClassTeacherSubject(row.classCode, row.subjectId))).map(row => ({
    ...row,
    academicId: academic.id,
    sessionLabel: academic.sessionLabel,
    termLabel: academic.termLabel,
    examTypes: EXAM_TYPES,
    students: studentRowsForClass(row.classCode),
  }));
}

// Which subjects the class teacher handles in each class is set by the admin (the
// Class Teacher Subjects table: a tick per subject per class), and every other subject
// in a class can go to a subject teacher. A class starts from the school's original
// rules below until the admin saves it, or a class teacher is first assigned to it.
const CLASS_TEACHER_CORE_SUBJECT_RULES = [
  { label: 'English Language', aliases: ['eng lang', 'english lang', 'english language', 'english'] },
  { label: 'Maths', aliases: ['maths', 'math', 'mathematics'] },
  { label: 'Social Studies', aliases: ['social studies', 'social study'] },
  { label: 'Vocational Aptitude', aliases: ['vocational aptitude', 'vocational apt'], minYear: 2, maxYear: 6 },
  { label: 'Health Education', aliases: ['health education', 'health ed'], onlyYear: 1 },
  { label: 'V.A.T', aliases: ['v a t', 'vat', 'verbal reasoning'] },
  { label: 'Bible Knowledge', aliases: ['bible knowledge'] },
  { label: 'Creative Writing', aliases: ['creative writing'] },
];

function normalizedSubjectName(value) {
  return String(value || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

// The order the school lists primary (Year 1–6) subjects in, on the report sheet and
// when results are entered. Each entry is the subject's name, then other spellings.
// A subject not on the list comes after these, A–Z. Other classes stay A–Z.
const PRIMARY_SUBJECT_ORDER = [
  ['English Language', 'English'], ['Mathematics', 'Maths', 'Math'], ['Primary Science', 'Basic Science'],
  ['Social Studies', 'Social Studies/Civic', 'Civic Education'], ['Q.A.T', 'QAT'], ['V.A.T', 'VAT'],
  ['Fine Art', 'Fine Arts'], ['Yoruba Language', 'Yoruba'], ['Diction'], ['Computer', 'ICT'], ['French'],
  ['Igbo Language', 'Igbo'], ['Music'], ['Vocational Aptitude'], ['Hand Writing', 'Handwriting'],
  ['Creative Writing'], ['History'], ['C.R.K/I.R.K', 'CRK', 'C.R.K', 'IRK'],
].map(names => names.map(normalizedSubjectName));

function isPrimaryClass(classCode) {
  return one('SELECT category FROM classes WHERE code = ?', classCode)?.category === 'Primary';
}

function primarySubjectRank(name) {
  const key = normalizedSubjectName(name);
  const rank = PRIMARY_SUBJECT_ORDER.findIndex(names => names.includes(key));
  return rank === -1 ? PRIMARY_SUBJECT_ORDER.length : rank;
}

// Puts a primary class's subjects in the school's order; anything else is left as it is.
// The list's rows only move; nothing in them changes.
function sortSubjectsForClass(classCode, list, nameOf = row => row.subjectName) {
  if (!isPrimaryClass(classCode)) return list;
  return list
    .map((row, i) => ({ row, i, rank: primarySubjectRank(nameOf(row)) }))
    .sort((a, b) => a.rank - b.rank || (a.rank === PRIMARY_SUBJECT_ORDER.length
      ? String(nameOf(a.row)).localeCompare(String(nameOf(b.row))) : 0) || a.i - b.i)
    .map(item => item.row);
}

function classYearNumber(classCode) {
  const cls = one('SELECT code, label FROM classes WHERE code = ?', classCode);
  if (!cls) return null;
  const match = String(cls.label).match(/\b(?:year|yr)\s*([1-6])\b/i) || String(cls.code).match(/^Y([1-6])$/i);
  return match ? Number(match[1]) : null;
}

function classTeacherSubjectRules(classCode) {
  const year = classYearNumber(classCode);
  return CLASS_TEACHER_CORE_SUBJECT_RULES.filter(rule =>
    (rule.onlyYear == null || rule.onlyYear === year) &&
    (rule.minYear == null || (year != null && year >= rule.minYear && year <= rule.maxYear))
  );
}

// The original rules' subjects that this class offers
function ruleClassTeacherSubjectIds(classCode) {
  const subjects = all('SELECT id, name FROM subjects');
  return classTeacherSubjectRules(classCode).map(rule => subjects.find(subject =>
    rule.aliases.includes(normalizedSubjectName(subject.name)) && one(
      'SELECT id FROM class_subjects WHERE class_code = ? AND subject_id = ? LIMIT 1',
      classCode,
      subject.id
    )
  )).filter(Boolean).map(subject => subject.id);
}

function classTeacherSubjectsSetUp() {
  try { return new Set(JSON.parse(valueFromMeta('class_teacher_subjects_classes', '[]'))); } catch { return new Set(); }
}

// The subject ids the class teacher handles in this class: the admin's ticks once the
// class is set up; before that, the original rules plus whatever they already teach
function classTeacherSubjectIds(classCode) {
  if (classTeacherSubjectsSetUp().has(classCode)) {
    return all('SELECT subject_id AS id FROM class_teacher_subjects WHERE class_code = ?', classCode).map(r => r.id);
  }
  return [...new Set([
    ...ruleClassTeacherSubjectIds(classCode),
    ...all("SELECT subject_id AS id FROM teacher_assignments WHERE class_code = ? AND teacher_type = 'class_teacher'", classCode).map(r => r.id),
  ])];
}

function saveClassTeacherSubjectIds(classCode, subjectIds) {
  run('DELETE FROM class_teacher_subjects WHERE class_code = ?', classCode);
  subjectIds.forEach(id => run('INSERT OR IGNORE INTO class_teacher_subjects (class_code, subject_id) VALUES (?, ?)', classCode, Number(id)));
  const setUp = classTeacherSubjectsSetUp();
  setUp.add(classCode);
  setMeta('class_teacher_subjects_classes', JSON.stringify([...setUp]));
}

function isClassTeacherSubject(classCode, subjectId) {
  return classTeacherSubjectIds(classCode).includes(Number(subjectId));
}

// Once, at startup: classes that already have a class teacher are set up from what
// they have now, so nothing changes until the admin edits them
function setUpClassTeacherSubjects() {
  if (EXAM_MODE || valueFromMeta('class_teacher_subjects_seeded', '')) return;
  const setUp = classTeacherSubjectsSetUp();
  all("SELECT DISTINCT class_code AS classCode FROM teacher_assignments WHERE teacher_type = 'class_teacher'")
    .filter(r => !setUp.has(r.classCode))
    .forEach(r => saveClassTeacherSubjectIds(r.classCode, classTeacherSubjectIds(r.classCode)));
  setMeta('class_teacher_subjects_seeded', '1');
}

// The school's subject lists for the nursery classes. Each entry is the name to use when
// the subject doesn't exist yet, then other spellings that mean the same subject.
const NURSERY_CLASS_SUBJECTS = {
  RC: [['Numeracy'], ['Literacy'], ['Elementary Science'], ['Practical Life', 'Practical'], ['Sensorial Studies', 'Sensorial'],
    ['Cultural Studies', 'Cultural', 'Culture'], ['Bible Knowledge'], ['Fine Art', 'Fine Arts'], ['Rhymes', 'Rhyme']],
  PS1: [['Numeracy'], ['Literacy'], ['Elementary Science'], ['Social Studies'], ['Practical Life', 'Practical'],
    ['Sensorial Studies', 'Sensorial'], ['Diction'], ['Bible Knowledge'], ['Computer'], ['Fine Art', 'Fine Arts'], ['Rhymes', 'Rhyme']],
  PS2: [['Numeracy'], ['Literacy'], ['Elementary Science'], ['Social Studies'], ['V.A.T', 'VAT', 'Verbal Reasoning'],
    ['Q.A.T', 'QAT', 'Quantitative Reasoning', 'Quantitative Reason'], ['Health Education'], ['Diction'], ['Bible Knowledge'], ['Computer'],
    ['Fine Art', 'Fine Arts'], ['Handwriting', 'Hand Writing'], ['Rhymes', 'Rhyme']],
  KG: [['Numeracy'], ['Literacy'], ['Cultural Studies', 'Cultural', 'Culture'], ['News & Conversation'],
    ['Practical Life', 'Practical'], ['Bible Knowledge'], ['Rhymes', 'Rhyme'], ['Fine Art', 'Fine Arts']],
};

// Once per metaKey, at startup: each nursery class gets exactly its list. A subject the class
// had that isn't on the list comes off, unless scores are already saved for it there; with
// removeScored it comes off the class's list anyway, and its saved scores and teacher stay.
// With toClassTeacher the class teacher takes every listed subject no subject teacher has there.
function applyNurseryClassSubjects(metaKey = 'nursery_class_subjects_v1', classCodes = Object.keys(NURSERY_CLASS_SUBJECTS), removeScored = false, toClassTeacher = false) {
  if (EXAM_MODE || valueFromMeta(metaKey, '')) return;
  const hasScores = (classCode, subjectId) =>
    one('SELECT id FROM result_batches WHERE class_code = ? AND subject_id = ? LIMIT 1', classCode, subjectId) ||
    one(`SELECT sc.id FROM cbt_scores sc JOIN cbt_schedule_subjects ss ON ss.id = sc.schedule_subject_id
         WHERE ss.class_code = ? AND ss.subject_id = ? LIMIT 1`, classCode, subjectId);
  db.exec('BEGIN IMMEDIATE');
  try {
    Object.entries(NURSERY_CLASS_SUBJECTS).forEach(([classCode, list]) => {
      if (!classCodes.includes(classCode) || !one('SELECT code FROM classes WHERE code = ?', classCode)) return;
      const wanted = list.map(([label, ...aliases]) => {
        const names = [label, ...aliases].map(normalizedSubjectName);
        let subject = all('SELECT id, name FROM subjects').find(s => names.includes(normalizedSubjectName(s.name)));
        if (!subject) {
          run('INSERT INTO subjects (name) VALUES (?)', label);
          subject = one('SELECT id FROM subjects WHERE name = ?', label);
        }
        if (!one('SELECT id FROM class_subjects WHERE class_code = ? AND subject_id = ? LIMIT 1', classCode, subject.id)) {
          run('INSERT INTO class_subjects (subject_id, class_code) VALUES (?, ?)', subject.id, classCode);
        }
        return subject.id;
      });
      all('SELECT DISTINCT subject_id AS id FROM class_subjects WHERE class_code = ?', classCode)
        .filter(({ id }) => !wanted.includes(id))
        .forEach(({ id }) => {
          if (hasScores(classCode, id)) {
            if (removeScored) {
              run('DELETE FROM class_subjects WHERE class_code = ? AND subject_id = ?', classCode, id);
              run('DELETE FROM class_teacher_subjects WHERE class_code = ? AND subject_id = ?', classCode, id);
              console.log(`Nursery subjects: took subject ${id} off ${classCode}'s list; its saved scores stay`);
              return;
            }
            console.log(`Nursery subjects: kept subject ${id} in ${classCode} because scores are saved for it`);
            return;
          }
          run('DELETE FROM class_subjects WHERE class_code = ? AND subject_id = ?', classCode, id);
          run('DELETE FROM class_teacher_subjects WHERE class_code = ? AND subject_id = ?', classCode, id);
          run('DELETE FROM teacher_assignments WHERE class_code = ? AND subject_id = ?', classCode, id);
        });
      if (toClassTeacher) giveSubjectsToClassTeacher(classCode, wanted);
    });
    setMeta(metaKey, '1');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// CBT questions and student scores saved for a subject, in one class or in all of them
function subjectUsage(subjectId, classCode = null) {
  const inClass = classCode ? ' AND class_code = ?' : '';
  const args = classCode ? [subjectId, classCode] : [subjectId];
  const questions = one(`SELECT COUNT(*) AS n FROM cbt_questions WHERE subject_id = ?${inClass}`, ...args).n;
  const resultScores = one(`SELECT COUNT(*) AS n FROM result_entries re JOIN result_batches rb ON rb.id = re.batch_id
                            WHERE rb.subject_id = ?${inClass.replace('class_code', 'rb.class_code')}`, ...args).n;
  const cbtScores = one(`SELECT COUNT(*) AS n FROM cbt_scores sc JOIN cbt_schedule_subjects ss ON ss.id = sc.schedule_subject_id
                         WHERE ss.subject_id = ?${inClass.replace('class_code', 'ss.class_code')}`, ...args).n;
  return { questions, scores: resultScores + cbtScores };
}

// The class teacher takes these subjects of the class (ticked for them, so a class teacher
// assigned later gets them too), except any a subject teacher already teaches there
function giveSubjectsToClassTeacher(classCode, subjectIds) {
  const classTeacher = one("SELECT teacher_id AS id FROM teacher_assignments WHERE class_code = ? AND teacher_type = 'class_teacher' LIMIT 1", classCode)?.id;
  const offered = new Set(all('SELECT DISTINCT subject_id AS id FROM class_subjects WHERE class_code = ?', classCode).map(r => r.id));
  const ticks = new Set(classTeacherSubjectIds(classCode).filter(id => offered.has(id)));
  subjectIds.filter(id => offered.has(id) && !subjectTeacherOnlySubjectIds(classCode).includes(id) && !one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'subject_teacher' LIMIT 1", classCode, id))
    .forEach(id => {
      ticks.add(id);
      if (classTeacher) giveSubjectToClassTeacher(classTeacher, classCode, id);
    });
  saveClassTeacherSubjectIds(classCode, [...ticks]);
}

// Nursery subjects a subject teacher takes, so they never go to the class teacher
const NURSERY_SUBJECT_TEACHER_SUBJECTS = { PS1: ['diction'], PS2: ['diction'] };

function subjectTeacherOnlySubjectIds(classCode) {
  const names = NURSERY_SUBJECT_TEACHER_SUBJECTS[classCode] || [];
  return names.length ? all('SELECT id, name FROM subjects').filter(s => names.includes(normalizedSubjectName(s.name))).map(s => s.id) : [];
}

// Once, at startup: those subjects come off the class teacher in their classes, so the
// admin can give them to a subject teacher and that teacher sees them. The class teacher
// keeps one only if they already saved results for it.
function nurserySubjectTeacherSubjectsOffClassTeacher() {
  if (EXAM_MODE || valueFromMeta('nursery_subject_teacher_subjects_v1', '')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    Object.keys(NURSERY_SUBJECT_TEACHER_SUBJECTS).filter(code => one('SELECT code FROM classes WHERE code = ?', code)).forEach(classCode => {
      const ids = subjectTeacherOnlySubjectIds(classCode);
      const kept = [];
      ids.forEach(id => {
        const row = one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'class_teacher' LIMIT 1", classCode, id);
        if (row && assignmentHasResults(row.id)) {
          kept.push(id);
          console.log(`Nursery subjects: subject ${id} stays with ${classCode}'s class teacher; they have saved results for it`);
        } else if (row) {
          run('DELETE FROM teacher_assignments WHERE id = ?', row.id);
        }
      });
      if (classTeacherSubjectsSetUp().has(classCode)) {
        saveClassTeacherSubjectIds(classCode, classTeacherSubjectIds(classCode).filter(id => !ids.includes(id) || kept.includes(id)));
      }
    });
    setMeta('nursery_subject_teacher_subjects_v1', '1');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Once, at startup: in the other nursery classes the class teacher takes every subject on
// the class's list, the ones the admin added included; nothing comes off
function nurseryClassTeachersTakeTheirSubjects() {
  if (EXAM_MODE || valueFromMeta('nursery_class_teacher_subjects_v1', '')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    ['RC', 'PS1', 'PS2'].filter(code => one('SELECT code FROM classes WHERE code = ?', code)).forEach(code =>
      giveSubjectsToClassTeacher(code, all('SELECT DISTINCT subject_id AS id FROM class_subjects WHERE class_code = ?', code).map(r => r.id)));
    setMeta('nursery_class_teacher_subjects_v1', '1');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// A class subject row that already covers this subject for the arm and term given
// (a row for all arms or all terms covers each arm or term)
function coveringClassSubject(subjectId, classCode, classArmId, term, exceptId = 0) {
  return one(`SELECT id FROM class_subjects WHERE subject_id = ? AND class_code = ? AND id != ?
                AND (class_arm_id IS NULL OR class_arm_id IS ?) AND (term IS NULL OR term = '' OR term IS ?)
              ORDER BY class_arm_id IS NOT NULL, COALESCE(term, '') != '', id LIMIT 1`,
  subjectId, classCode, exceptId, classArmId, term);
}

// Once, at startup: repeats of a class subject (saved before repeats were refused) fold into
// the row that covers them; teachers allocated to a repeat move to the row kept
function mergeRepeatedClassSubjects(metaKey = 'class_subject_repeats_merged_v1') {
  if (EXAM_MODE || valueFromMeta(metaKey, '')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    let merged = 0;
    all(`SELECT * FROM class_subjects ORDER BY class_arm_id IS NULL, COALESCE(term, '') = '', id DESC`).forEach(row => {
      const keep = coveringClassSubject(row.subject_id, row.class_code, row.class_arm_id, row.term || null, row.id);
      if (!keep) return;
      run(`UPDATE class_subjects SET teacher_in_charge_id = COALESCE(teacher_in_charge_id, ?), assisting_teacher_ids = COALESCE(assisting_teacher_ids, ?),
             pass_mark = COALESCE(pass_mark, ?), full_mark = COALESCE(full_mark, ?), attributes = COALESCE(attributes, ?) WHERE id = ?`,
      row.teacher_in_charge_id, row.assisting_teacher_ids, row.pass_mark, row.full_mark, row.attributes, keep.id);
      run('UPDATE subject_teacher_allocations SET class_subject_id = ? WHERE class_subject_id = ?', keep.id, row.id);
      run('DELETE FROM class_subjects WHERE id = ?', row.id);
      merged++;
    });
    if (merged) console.log(`Class subjects: merged ${merged} repeated row${merged === 1 ? '' : 's'}`);
    setMeta(metaKey, '1');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Subjects the school now teaches under one name: the first name is kept, the second is
// another spelling of it, and a subject under any later name folds into it
const COMBINED_SUBJECTS = [
  ['V.A.T', 'VAT', 'Verbal Reasoning'],
  ['Q.A.T', 'QAT', 'Quantitative Reasoning', 'Quantitative Reason'],
];

// Once, at startup: each combined subject's other names fold into the one kept. Its classes,
// teachers, scores and CBT questions move across; a row the kept subject already has (same
// class, arm and term, or same teacher and class) takes the moved one's place. The old
// subject is removed once nothing points at it.
function combineSubjects() {
  if (EXAM_MODE || valueFromMeta('combined_subjects_vat_qat_v1', '')) return;
  const tables = all("SELECT name FROM sqlite_master WHERE type = 'table'").map(t => t.name)
    .filter(name => all(`PRAGMA table_info(${name})`).some(col => col.name === 'subject_id'));
  db.exec('BEGIN IMMEDIATE');
  try {
    COMBINED_SUBJECTS.forEach(([label, spelling, ...others]) => {
      const keepNames = [label, spelling].map(normalizedSubjectName);
      const otherNames = others.map(normalizedSubjectName);
      const subjects = all('SELECT id, name FROM subjects ORDER BY id');
      let keep = subjects.find(s => keepNames.includes(normalizedSubjectName(s.name)));
      const olds = subjects.filter(s => otherNames.includes(normalizedSubjectName(s.name)));
      if (!keep && !olds.length) return;
      if (!keep) keep = olds.shift();
      run('UPDATE subjects SET name = ? WHERE id = ?', label, keep.id);
      olds.forEach(old => {
        // scores saved under both names for the same class and exam would show twice, so
        // such a subject stays as it is for the admin to sort out
        const both = one(`SELECT a.class_code AS classCode FROM result_batches a JOIN result_batches b
            ON b.class_code = a.class_code AND b.academic_id = a.academic_id AND b.exam_type = a.exam_type
            WHERE a.subject_id = ? AND b.subject_id = ? LIMIT 1`, old.id, keep.id) ||
          one(`SELECT a.class_code AS classCode FROM cbt_schedule_subjects a JOIN cbt_schedule_subjects b
            ON b.schedule_id = a.schedule_id AND b.class_code = a.class_code AND b.class_arm_id IS a.class_arm_id
            WHERE a.subject_id = ? AND b.subject_id = ? LIMIT 1`, old.id, keep.id);
        if (both) {
          console.log(`Subjects: ${old.name} not folded into ${label}; ${both.classCode} has scores saved under both for the same exam`);
          return;
        }
        tables.forEach(t => run(`UPDATE OR IGNORE ${t} SET subject_id = ? WHERE subject_id = ?`, keep.id, old.id));
        run('DELETE FROM class_teacher_subjects WHERE subject_id = ?', old.id);
        all('SELECT * FROM class_subjects WHERE subject_id = ?', old.id).forEach(row => {
          const same = one('SELECT id FROM class_subjects WHERE subject_id = ? AND class_code = ? AND class_arm_id IS ? AND term IS ?',
            keep.id, row.class_code, row.class_arm_id, row.term);
          run('UPDATE subject_teacher_allocations SET class_subject_id = ? WHERE class_subject_id = ?', same.id, row.id);
          run('DELETE FROM class_subjects WHERE id = ?', row.id);
        });
        all('SELECT id, teacher_id, class_code FROM teacher_assignments WHERE subject_id = ?', old.id).forEach(row => {
          const same = one('SELECT id FROM teacher_assignments WHERE teacher_id = ? AND class_code = ? AND subject_id = ?',
            row.teacher_id, row.class_code, keep.id);
          run('UPDATE OR IGNORE result_batches SET assignment_id = ? WHERE assignment_id = ?', same.id, row.id);
          if (!assignmentHasResults(row.id)) run('DELETE FROM teacher_assignments WHERE id = ?', row.id);
        });
        const left = tables.filter(t => one(`SELECT COUNT(*) AS n FROM ${t} WHERE subject_id = ?`, old.id).n);
        if (left.length) console.log(`Subjects: ${old.name} kept beside ${label}; both have saved ${left.join(', ')} for the same class`);
        else run('DELETE FROM subjects WHERE id = ?', old.id);
      });
    });
    setMeta('combined_subjects_vat_qat_v1', '1');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  mergeRepeatedClassSubjects('class_subject_repeats_merged_v2');
}

const assignmentHasResults = id => one('SELECT COUNT(*) AS n FROM result_batches WHERE assignment_id = ?', id).n > 0;

// The class teacher takes over a subject in their class: their own assignment is
// updated, or a subject teacher's is handed over (saved results go with it), or one is made
function giveSubjectToClassTeacher(teacherId, classCode, subjectId) {
  const mine = one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'class_teacher' LIMIT 1", classCode, subjectId);
  const theirs = one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'subject_teacher' LIMIT 1", classCode, subjectId);
  if (mine) {
    run('UPDATE teacher_assignments SET teacher_id = ? WHERE id = ?', teacherId, mine.id);
    if (theirs && !assignmentHasResults(theirs.id)) run('DELETE FROM teacher_assignments WHERE id = ?', theirs.id);
  } else if (theirs) {
    run("UPDATE teacher_assignments SET teacher_id = ?, teacher_type = 'class_teacher' WHERE id = ?", teacherId, theirs.id);
  } else {
    run("INSERT INTO teacher_assignments (teacher_id, teacher_type, class_code, subject_id) VALUES (?, 'class_teacher', ?, ?)", teacherId, classCode, subjectId);
  }
}

// The admin's ticks for one class. A subject newly ticked moves to the class teacher;
// one unticked moves to the subject teacher chosen in handover (saved results go with
// it), or is left without a teacher if it has no saved results. Returns notes for the admin.
function setClassTeacherSubjects(classCode, subjectIds, handover = {}) {
  if (!one('SELECT code FROM classes WHERE code = ?', classCode)) return { error: 'Choose a valid class' };
  // a subject the class offers, or one the class teacher already has (even if it's
  // missing from the class's subject list)
  const before = classTeacherSubjectIds(classCode);
  const allowed = new Set([...all('SELECT DISTINCT subject_id AS id FROM class_subjects WHERE class_code = ?', classCode).map(r => r.id), ...before]);
  const next = [...new Set((subjectIds || []).map(Number))].filter(id => allowed.has(id));
  const classTeacher = one("SELECT teacher_id AS id FROM teacher_assignments WHERE class_code = ? AND teacher_type = 'class_teacher' LIMIT 1", classCode)?.id || null;
  const subjectName = id => one('SELECT name FROM subjects WHERE id = ?', id)?.name || `Subject ${id}`;
  const removed = before.filter(id => !next.includes(id));
  const added = next.filter(id => !before.includes(id));
  // check every unticked subject before changing anything
  const needsTeacher = [];
  for (const id of removed) {
    const row = one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'class_teacher' LIMIT 1", classCode, id);
    const target = cleanText(handover[id] || '').toUpperCase();
    if (target && !one("SELECT id FROM users WHERE id = ? AND role = 'teacher' AND teacher_type = 'subject_teacher'", target)) return { error: `Choose a Subject Teacher for ${subjectName(id)}` };
    if (row && !target && assignmentHasResults(row.id)) needsTeacher.push(subjectName(id));
  }
  if (needsTeacher.length) return { error: `${needsTeacher.join(', ')} ${needsTeacher.length === 1 ? 'has' : 'have'} saved results. Choose the Subject Teacher who takes ${needsTeacher.length === 1 ? 'it' : 'them'} over, so the results go with ${needsTeacher.length === 1 ? 'it' : 'them'}.` };
  const notes = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const id of removed) {
      const row = one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'class_teacher' LIMIT 1", classCode, id);
      const target = cleanText(handover[id] || '').toUpperCase();
      const existing = one("SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'subject_teacher' LIMIT 1", classCode, id);
      if (target && existing) {
        run('UPDATE teacher_assignments SET teacher_id = ? WHERE id = ?', target, existing.id);
        if (row) run('DELETE FROM teacher_assignments WHERE id = ?', row.id);
      } else if (target && row) {
        run("UPDATE teacher_assignments SET teacher_id = ?, teacher_type = 'subject_teacher' WHERE id = ?", target, row.id);
      } else if (target) {
        run("INSERT INTO teacher_assignments (teacher_id, teacher_type, class_code, subject_id) VALUES (?, 'subject_teacher', ?, ?)", target, classCode, id);
      } else {
        if (row) run('DELETE FROM teacher_assignments WHERE id = ?', row.id);
        if (!existing) notes.push(`${subjectName(id)} has no teacher in this class now. Assign it to a Subject Teacher.`);
      }
    }
    for (const id of added) {
      if (classTeacher) giveSubjectToClassTeacher(classTeacher, classCode, id);
      else notes.push(`${subjectName(id)} moves to the class teacher once one is assigned to this class.`);
    }
    saveClassTeacherSubjectIds(classCode, next);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { notes };
}

function assignClassTeacherToClass(teacherId, classCode, transactionManaged = false) {
  const teacher = one("SELECT id, teacher_type AS teacherType FROM users WHERE id = ? AND role = 'teacher'", teacherId);
  const cls = one('SELECT code FROM classes WHERE code = ?', classCode);
  if (!teacher || teacher.teacherType !== 'class_teacher') return { error: 'Choose a registered Class Teacher' };
  if (!cls) return { error: 'Choose a valid class' };
  if (!transactionManaged) db.exec('BEGIN IMMEDIATE');
  try {
    // a class not set up yet starts from the original rules (adding any subject missing)
    if (!classTeacherSubjectsSetUp().has(classCode)) {
      classTeacherSubjectRules(classCode).forEach(rule => {
        let subject = all('SELECT id, name FROM subjects').find(item => rule.aliases.includes(normalizedSubjectName(item.name)));
        if (!subject) {
          run('INSERT OR IGNORE INTO subjects (name) VALUES (?)', rule.label);
          subject = one('SELECT id, name FROM subjects WHERE name = ?', rule.label);
        }
        const offering = one(
          'SELECT id FROM class_subjects WHERE class_code = ? AND subject_id = ? LIMIT 1',
          classCode,
          subject.id
        );
        if (!offering) run('INSERT INTO class_subjects (subject_id, class_code) VALUES (?, ?)', subject.id, classCode);
      });
      saveClassTeacherSubjectIds(classCode, classTeacherSubjectIds(classCode));
    }
    classTeacherSubjectIds(classCode).forEach(subjectId => giveSubjectToClassTeacher(teacherId, classCode, subjectId));
    if (!transactionManaged) db.exec('COMMIT');
  } catch (err) {
    if (!transactionManaged) db.exec('ROLLBACK');
    throw err;
  }
  return { classesAssigned: 1 };
}

// A subject teacher takes a subject in the classes chosen (all the classes offering it if
// none are chosen), except classes where the class teacher handles it. Taking it over
// from another subject teacher hands their assignment on, so saved results go with it.
function assignSubjectTeacherAcrossClasses(teacherId, subjectId, classCodes = null) {
  const teacher = one("SELECT id, teacher_type AS teacherType FROM users WHERE id = ? AND role = 'teacher'", teacherId);
  const subject = one('SELECT id FROM subjects WHERE id = ?', Number(subjectId));
  if (!teacher || teacher.teacherType !== 'subject_teacher') return { error: 'Choose a registered Subject Teacher' };
  if (!subject) return { error: 'Choose a valid subject' };
  const offered = all('SELECT DISTINCT class_code AS classCode FROM class_subjects WHERE subject_id = ? ORDER BY class_code', Number(subjectId));
  if (!offered.length) return { error: 'This subject is not assigned to any class yet' };
  const chosen = Array.isArray(classCodes) ? offered.filter(({ classCode }) => classCodes.map(c => String(c).toUpperCase()).includes(classCode)) : offered;
  if (!chosen.length) return { error: 'Choose at least one class' };
  const classes = chosen.filter(({ classCode }) => !isClassTeacherSubject(classCode, subjectId));
  if (!classes.length) return { error: 'The class teacher handles this subject in the classes chosen. Untick it for those classes under Academics › Classes › Assigned Teachers first.' };

  db.exec('BEGIN IMMEDIATE');
  try {
    classes.forEach(({ classCode }) => {
      const assignment = one(
        "SELECT id FROM teacher_assignments WHERE class_code = ? AND subject_id = ? AND teacher_type = 'subject_teacher' LIMIT 1",
        classCode,
        Number(subjectId)
      );
      if (assignment) {
        run('UPDATE teacher_assignments SET teacher_id = ? WHERE id = ?', teacherId, assignment.id);
      } else {
        run(
          "INSERT INTO teacher_assignments (teacher_id, teacher_type, class_code, subject_id) VALUES (?, 'subject_teacher', ?, ?)",
          teacherId,
          classCode,
          Number(subjectId)
        );
      }
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { classesAssigned: classes.length, skipped: chosen.length - classes.length };
}

function assignmentForTeacher(contextId, teacherId) {
  const assignment = one(
    `SELECT ta.*, s.name AS subjectName, c.label AS classLabel
     FROM teacher_assignments ta
     JOIN subjects s ON s.id = ta.subject_id
     JOIN classes c ON c.code = ta.class_code
     WHERE ta.id = ? AND ta.teacher_id = ?`,
    Number(contextId),
    teacherId
  );
  const teacher = one('SELECT teacher_type AS teacherType FROM users WHERE id = ? AND role = ?', teacherId, 'teacher');
  if (!assignment || !teacher || assignment.teacher_type !== teacher.teacherType) return null;
  if (teacher.teacherType === 'subject_teacher' && isClassTeacherSubject(assignment.class_code, assignment.subject_id)) return null;
  return assignment;
}

function formatSavedAt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} - ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function resultPayload(contextId, examType) {
  const batch = one(
    `SELECT id, saved_at AS savedAt
     FROM result_batches
     WHERE assignment_id = ? AND exam_type = ? AND academic_id = (SELECT id FROM academic_terms WHERE is_active = 1)`,
    Number(contextId),
    examType
  );
  if (!batch) return { batchId: null, savedAt: '', savedAtIso: '', entries: {} };
  const entries = {};
  all(
    `SELECT student_id AS studentId, ca_score AS ca, exam_score AS exam, total_score AS total,
            is_absent AS isAbsent, is_excluded AS isExcluded
     FROM result_entries
     WHERE batch_id = ?
     ORDER BY student_id`,
    batch.id
  ).forEach(row => {
    entries[row.studentId] = {
      ca: row.ca,
      exam: row.exam,
      total: row.total,
      isAbsent: !!row.isAbsent,
      isExcluded: !!row.isExcluded,
    };
  });
  return {
    batchId: batch.id,
    savedAt: formatSavedAt(batch.savedAt),
    savedAtIso: batch.savedAt,
    entries,
  };
}

function validateExamType(examType) {
  return EXAM_TYPES.includes(examType);
}

function normalizeScore(value, fieldName, max) {
  if (value === null || value === undefined || value === '') {
    throw new Error(`${fieldName} is required`);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new Error(`${fieldName} must be a whole number from 0 to ${max}`);
  }
  return number;
}

function normalizeSkillRating(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 5) {
    throw new Error(`${label} rating must be a whole number from 1 to 5`);
  }
  return number;
}

function publicSkillRating(row) {
  if (!row) return null;
  const affective = {};
  const psychomotor = {};
  AFFECTIVE_SKILLS.forEach(([key, column]) => {
    affective[key] = row[column] ?? null;
  });
  PSYCHOMOTOR_SKILLS.forEach(([key, column]) => {
    psychomotor[key] = row[column] ?? null;
  });
  return {
    studentId: row.student_id || row.studentId,
    classCode: row.class_code || row.classCode,
    examType: row.exam_type || row.examType,
    updatedAt: row.updated_at ? formatSavedAt(row.updated_at) : '',
    updatedAtIso: row.updated_at || '',
    affective,
    psychomotor,
  };
}

function skillRatingsForClass(classCode, examType) {
  const academic = activeAcademic();
  const rows = all(
    `SELECT *
     FROM student_skill_ratings
     WHERE academic_id = ? AND class_code = ? AND exam_type = ?`,
    academic.id,
    classCode,
    examType
  );
  return Object.fromEntries(rows.map(row => [row.student_id, publicSkillRating(row)]));
}

function skillRatingForReport(studentId, classCode, examType) {
  const academic = activeAcademic();
  const row = one(
    `SELECT *
     FROM student_skill_ratings
     WHERE academic_id = ? AND student_id = ? AND class_code = ? AND exam_type = ?`,
    academic.id,
    studentId,
    classCode,
    examType
  );
  return publicSkillRating(row);
}

function loadPdfLib() {
  try {
    return require('pdf-lib');
  } catch (err) {
    throw new Error('pdf-lib is required to generate report PDFs. Run `npm install` and try again.');
  }
}

function saveDataUrl(dataUrl, prefix, dir = UPLOAD_DIR) {
  const raw = cleanText(dataUrl);
  if (!raw) return null;
  const match = raw.match(/^data:([a-z0-9/+.-]+);base64,(.+)$/i);
  if (!match) throw new Error('Uploaded file must be a base64 data URL');
  const mime = match[1].toLowerCase();
  const ext = mime.includes('png') ? 'png' : mime.includes('jpeg') || mime.includes('jpg') ? 'jpg' : null;
  if (!ext) throw new Error('Only PNG and JPG uploads are supported');
  const fileName = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const absolute = path.join(dir, fileName);
  fs.writeFileSync(absolute, Buffer.from(match[2], 'base64'));
  return path.relative(DATA_DIR, absolute).replace(/\\/g, '/');
}

// Stored paths are relative to DATA_DIR (uploads, published reports — on Fly
// that's the /data volume, outside the app dir) or to ROOT (bundled assets
// such as report_assets/). Locally both are the same folder.
function absoluteAssetPath(relativePath) {
  if (!relativePath) return '';
  for (const base of [DATA_DIR, ROOT]) {
    const full = path.resolve(base, relativePath);
    if (full.startsWith(base + path.sep) && fs.existsSync(full)) return full;
  }
  return '';
}

// ── Minimal dependency-free .xlsx reader ──
// Reads just enough of the OOXML zip container (central directory + local
// file headers, stored or deflate-compressed entries) to pull sharedStrings
// and the first worksheet's cell values. No third-party zip/xlsx library —
// this project intentionally carries no npm dependencies beyond pdf-lib.
function readZipEntries(buffer, wantedNames) {
  const eocdSig = 0x06054b50;
  let eocdOffset = -1;
  const searchStart = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= searchStart; i--) {
    if (buffer.readUInt32LE(i) === eocdSig) { eocdOffset = i; break; }
  }
  if (eocdOffset === -1) throw new Error('Not a valid .xlsx file (zip end-of-directory not found)');
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const cdEntryCount = buffer.readUInt16LE(eocdOffset + 10);

  const wanted = new Set(wantedNames);
  const out = new Map();
  let ptr = cdOffset;
  for (let i = 0; i < cdEntryCount && wanted.size > out.size; i++) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(ptr + 10);
    const compSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    if (wanted.has(name)) {
      if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) throw new Error('Corrupt .xlsx file (bad local header)');
      const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const raw = buffer.subarray(dataStart, dataStart + compSize);
      out.set(name, method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw));
    }
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function xmlUnescape(text) {
  return text
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m =>
    xmlUnescape([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join(''))
  );
}

function colLetterToIndex(letter) {
  let n = 0;
  for (const ch of letter) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSheetRows(xml, sharedStrings) {
  const rowMatches = xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g);
  const rows = [];
  for (const rowMatch of rowMatches) {
    const cellMatches = rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/g);
    const row = [];
    for (const c of cellMatches) {
      const attrs = c[1] !== undefined ? c[1] : c[3];
      const body = c[2] || '';
      const rMatch = attrs.match(/r="([A-Z]+)\d+"/);
      if (!rMatch) continue;
      const idx = colLetterToIndex(rMatch[1]);
      const type = (attrs.match(/\st="([^"]*)"/) || [])[1] || null;
      let val = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      if (val !== undefined) {
        val = type === 's' ? sharedStrings[Number(val)] ?? '' : xmlUnescape(val);
      } else if (type === 'inlineStr') {
        val = xmlUnescape((body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '');
      } else {
        val = null;
      }
      row[idx] = val;
    }
    rows.push(row);
  }
  return rows;
}

// Reads the first worksheet of an .xlsx buffer and returns
// { headers: [...], rows: [[...], ...] } — rows are the sheet's data rows,
// aligned by column index to `headers` (the first non-empty row is treated
// as the header row).
// ── Minimal dependency-free .xlsx writer (staff template and Excel export) ──
// Bulk Import template columns: [header, form field, required]. Order matters:
// the template's dropdowns are attached by column position.
const STAFF_IMPORT_COLUMNS = [
  ['Staff Type', 'staffType', true], ['Title', 'title', false], ['Surname', 'surname', false],
  ['First Name', 'firstName', true], ['Other Names', 'otherNames', false], ['Gender', 'gender', false],
  ['Phone', 'phone', false], ['Email', 'email', true], ['Designation', 'designation', false],
  ['Staff ID', 'id', false], ['Date of Birth (dd-mm-YYYY)', 'dob', false], ['Religion', 'religion', false],
  ['Blood Group', 'bloodGroup', false], ['Genotype', 'genotype', false], ['Nationality', 'nationality', false],
  ['State of Origin', 'stateOfOrigin', false], ['LGA of Origin', 'lga', false], ['Town of Origin', 'town', false],
  ['Permanent Address', 'permanentAddress', false], ['Residential Address', 'address', false],
  ['Qualifications', 'qualifications', false], ['Department', 'department', false], ['Area of Work', 'areaOfWork', false],
  ['Teacher Type', 'teacherType', false], ['Class (Class Teachers)', 'classCode', false],
  ['Date of Appointment (dd-mm-YYYY)', 'dateOfAppointment', false], ['Date of Starting (dd-mm-YYYY)', 'dateStarted', false],
  ['Next of Kin Name', 'nokName', false], ['Next of Kin Relationship', 'nokRelationship', false], ['Next of Kin Phone', 'nokPhone', false],
];

// A spreadsheet date cell (Excel serial number, dd-mm-yyyy or yyyy-mm-dd) → yyyy-mm-dd
function spreadsheetDate(raw) {
  const text = cleanText(raw);
  if (!text) return '';
  if (/^\d+(\.\d+)?$/.test(text) && Number(text) > 59 && Number(text) < 80000) {
    return new Date(Math.round((Number(text) - 25569) * 86400000)).toISOString().slice(0, 10);
  }
  let m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return text;
}

function zipBuffers(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// One-sheet workbook. options.required marks header cells yellow (compulsory);
// options.lists = { columnIndex: [choices] } adds dropdowns to that column.
function xlsxWorkbook(sheetName, headers, rows, options = {}) {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  const colName = i => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26));
  const required = options.required || [];
  const header = headers.map((label, i) => `<c r="${colName(i)}1" t="inlineStr" s="${required[i] ? 1 : 2}"><is><t>${esc(label)}</t></is></c>`).join('');
  const body = rows.map((row, r) => `<row r="${r + 2}">${row.map((v, i) => (v === '' || v == null ? '' : `<c r="${colName(i)}${r + 2}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`)).join('')}</row>`).join('');
  const lastRow = Math.max(rows.length + 1, (options.blankRows || 0) + 1);
  const validations = Object.entries(options.lists || {}).map(([i, choices]) =>
    `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${colName(Number(i))}2:${colName(Number(i))}${lastRow}"><formula1>"${esc(choices.join(','))}"</formula1></dataValidation>`).join('');
  const widths = headers.map((label, i) => {
    const longest = Math.max(String(label).length, ...rows.slice(0, 200).map(row => String(row[i] ?? '').length));
    return `<col min="${i + 1}" max="${i + 1}" width="${Math.min(60, Math.max(12, longest + 3))}" customWidth="1"/>`;
  }).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths}</cols><sheetData><row r="1" ht="30" customHeight="1">${header}</row>${body}</sheetData>${validations ? `<dataValidations count="${Object.keys(options.lists).length}">${validations}</dataValidations>` : ''}</worksheet>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FF000000"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F497D"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border/><border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right><top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf><xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf></cellXfs>
</styleSheet>`;
  return zipBuffers([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/styles.xml', styles],
  ]);
}

function parseXlsxFirstSheet(buffer) {
  const rels = readZipEntries(buffer, ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels']);
  const workbookXml = rels.get('xl/workbook.xml')?.toString('utf8') || '';
  const relsXml = rels.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '';
  const firstSheet = workbookXml.match(/<sheet\b[^>]*\/>/);
  let sheetPath = 'xl/worksheets/sheet1.xml';
  if (firstSheet) {
    const rId = (firstSheet[0].match(/r:id="([^"]+)"/) || [])[1];
    if (rId) {
      const relMatch = relsXml.match(new RegExp(`<Relationship[^>]*Id="${rId}"[^>]*Target="([^"]+)"`));
      if (relMatch) sheetPath = `xl/${relMatch[1].replace(/^\/?xl\//, '')}`;
    }
  }
  const files = readZipEntries(buffer, ['xl/sharedStrings.xml', sheetPath]);
  const sharedStrings = parseSharedStrings(files.get('xl/sharedStrings.xml')?.toString('utf8'));
  const sheetXml = files.get(sheetPath)?.toString('utf8');
  if (!sheetXml) throw new Error('Could not find worksheet data in this .xlsx file');
  const allRows = parseSheetRows(sheetXml, sharedStrings);

  // The header row is the widest of the first few rows, not simply the first
  // non-empty one — some exports (e.g. a school platform's own exports) put a
  // single-cell title banner above the real header row.
  const nonEmptyCount = row => row.reduce((n, cell) => n + (cell !== undefined && cell !== null && String(cell).trim() !== '' ? 1 : 0), 0);
  let headerRowIndex = -1;
  let bestCount = 0;
  for (let i = 0; i < Math.min(allRows.length, 10); i++) {
    const count = nonEmptyCount(allRows[i]);
    if (count > bestCount) { bestCount = count; headerRowIndex = i; }
  }
  if (headerRowIndex === -1) return { headers: [], rows: [] };
  const headers = allRows[headerRowIndex].map(h => (h === undefined || h === null ? '' : String(h).trim()));
  const rows = allRows.slice(headerRowIndex + 1).filter(r => r.some(cell => cell !== undefined && cell !== null && String(cell).trim() !== ''));
  return { headers, rows };
}

function termHeadingLabel(termLabel) {
  const raw = String(termLabel || '').trim();
  const normalized = raw.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  const termNumber = normalized.match(/(?:term\s*)?([123])(?:st|nd|rd|th)?(?:\s*term)?/);
  const labels = {
    1: 'FIRST TERM',
    2: 'SECOND TERM',
    3: 'THIRD TERM',
  };
  if (termNumber && labels[termNumber[1]]) return labels[termNumber[1]];
  if (normalized.includes('first')) return labels[1];
  if (normalized.includes('second')) return labels[2];
  if (normalized.includes('third')) return labels[3];
  return raw.toUpperCase();
}

function sessionHeadingLabel(sessionLabel) {
  return String(sessionLabel || '').trim().replace(/\s*\/\s*/g, '-').toUpperCase();
}

function classReportRows(classCode, examType, studentId) {
  const rows = all(
    `SELECT
       rb.id AS batchId,
       rb.vetted_at AS vettedAt,
       rb.subject_id AS subjectId,
       s.name AS subjectName,
       u.name AS teacherName,
       u.signature_path AS teacherSignaturePath,
       u.role AS teacherRole,
       re.ca_score AS ca,
       re.exam_score AS exam,
       re.total_score AS total,
       re.is_absent AS isAbsent
     FROM result_batches rb
     JOIN result_entries re ON re.batch_id = rb.id
     JOIN subjects s ON s.id = rb.subject_id
     JOIN users u ON u.id = rb.teacher_id
     WHERE rb.class_code = ?
       AND rb.exam_type = ?
       AND re.student_id = ?
       AND re.is_excluded = 0
       AND rb.academic_id = (SELECT id FROM academic_terms WHERE is_active = 1)
     ORDER BY s.name`,
    classCode,
    examType,
    studentId
  ).map(row => ({ ...row, isAbsent: !!row.isAbsent }));
  return sortSubjectsForClass(classCode, rows);
}

function classBatches(classCode, examType) {
  return all(
    `SELECT
       rb.id,
       rb.class_code AS classCode,
       rb.exam_type AS examType,
       rb.saved_at AS savedAt,
       rb.vetted_at AS vettedAt,
       rb.vetted_by AS vettedBy,
       s.name AS subjectName,
       u.name AS teacherName,
       COUNT(re.id) AS entryCount
     FROM result_batches rb
     JOIN subjects s ON s.id = rb.subject_id
     JOIN users u ON u.id = rb.teacher_id
     LEFT JOIN result_entries re ON re.batch_id = rb.id
     WHERE rb.class_code = ?
       AND rb.exam_type = ?
       AND rb.academic_id = (SELECT id FROM academic_terms WHERE is_active = 1)
     GROUP BY rb.id
     ORDER BY s.name`,
    classCode,
    examType
  );
}

function adminGradebook(classCode, examType) {
  const academic = activeAcademic();
  if (!academic) return null;
  const batches = all(
    `SELECT rb.id AS batchId, rb.subject_id AS subjectId,
            s.name AS subjectName, s.code AS subjectCode,
            u.name AS teacherName, rb.vetted_at AS vettedAt
     FROM result_batches rb
     JOIN subjects s ON s.id = rb.subject_id
     JOIN users u ON u.id = rb.teacher_id
     WHERE rb.class_code = ? AND rb.exam_type = ? AND rb.academic_id = ?
     ORDER BY s.name`,
    classCode, examType, academic.id
  );
  const subjects = [];
  const seenSubjects = new Set();
  batches.forEach(batch => {
    if (seenSubjects.has(batch.subjectId)) return;
    seenSubjects.add(batch.subjectId);
    subjects.push({
      id: batch.subjectId,
      name: batch.subjectName,
      code: batch.subjectCode,
      teacherName: batch.teacherName,
      batchId: batch.batchId,
      vettedAt: batch.vettedAt,
    });
  });

  // The class's own subjects (Academics → Class Subjects) with no scores yet
  // are listed too (batchId null) so the admin can enter them. Only that
  // class's subjects — never every subject in the school.
  const classSubjects = all(
    `SELECT DISTINCT s.id, s.name, s.code FROM class_subjects cs
     JOIN subjects s ON s.id = cs.subject_id WHERE cs.class_code = ? ORDER BY s.name`,
    classCode
  );
  classSubjects.forEach(sub => {
    if (seenSubjects.has(sub.id)) return;
    seenSubjects.add(sub.id);
    subjects.push({ id: sub.id, name: sub.name, code: sub.code, teacherName: '', batchId: null, vettedAt: null });
  });
  subjects.sort((a, b) => a.name.localeCompare(b.name));
  const orderedSubjects = sortSubjectsForClass(classCode, subjects, subject => subject.name);
  subjects.splice(0, subjects.length, ...orderedSubjects);

  const students = all(
    `SELECT st.id, st.name, st.initials, st.class_code AS classCode, st.class_arm_id AS classArmId,
            st.photo_path AS photoPath, COALESCE(u.active, 1) AS active
     FROM students st
     LEFT JOIN users u ON u.id = st.id
     WHERE st.class_code = ?
     ORDER BY st.name`,
    classCode
  ).map(student => ({ ...student, active: !!student.active }));

  const scoreMatrix = {};
  subjects.filter(subject => subject.batchId).forEach(subject => {
    all(
      `SELECT student_id AS studentId, ca_score AS ca,
              exam_score AS ex, total_score AS tot,
              is_absent AS isAbsent, is_excluded AS isExcluded
       FROM result_entries WHERE batch_id = ?`,
      subject.batchId
    ).forEach(entry => {
      if (!scoreMatrix[entry.studentId]) scoreMatrix[entry.studentId] = {};
      scoreMatrix[entry.studentId][subject.id] = {
        ca: entry.ca,
        ex: entry.ex,
        tot: entry.tot,
        isAbsent: !!entry.isAbsent,
        isExcluded: !!entry.isExcluded,
      };
    });
  });

  return { classCode, examType, subjMax: maxScoreForExamType(examType), subjects, students, scoreMatrix };
}

// ── STUDENT PORTAL HELPERS ──
// A student must only ever be able to see PUBLISHED results (a row exists in
// report_publications for their id/class/exam/term) - never a teacher's
// in-progress result_batches / result_entries directly.

// The admin can enter scores for any subject. Scores live in a batch tied to
// a teacher assignment: the subject's assigned teacher if there is one (so the
// teacher sees the same scores), otherwise an internal assignment owned by
// the admin (hidden from staff lists, never used as "Form Teacher").
function batchForAdminEntry(academic, classCode, subjectId, examType, adminId) {
  const existing = one(
    'SELECT id FROM result_batches WHERE academic_id = ? AND class_code = ? AND subject_id = ? AND exam_type = ? ORDER BY id LIMIT 1',
    academic.id, classCode, subjectId, examType
  );
  if (existing) return existing.id;
  let assignment = one(
    `SELECT ta.id, ta.teacher_id AS teacherId FROM teacher_assignments ta JOIN users u ON u.id = ta.teacher_id
     WHERE ta.class_code = ? AND ta.subject_id = ? AND u.role = 'teacher'
     ORDER BY CASE ta.teacher_type WHEN 'subject_teacher' THEN 0 ELSE 1 END, ta.id LIMIT 1`,
    classCode, subjectId
  );
  if (!assignment) {
    assignment = one('SELECT id, teacher_id AS teacherId FROM teacher_assignments WHERE teacher_id = ? AND class_code = ? AND subject_id = ?', adminId, classCode, subjectId);
    if (!assignment) {
      const inserted = run(
        "INSERT INTO teacher_assignments (teacher_id, teacher_type, class_code, subject_id) VALUES (?, 'subject_teacher', ?, ?)",
        adminId, classCode, subjectId
      );
      assignment = { id: Number(inserted.lastInsertRowid), teacherId: adminId };
    }
  }
  const inserted = run(
    'INSERT INTO result_batches (academic_id, assignment_id, teacher_id, class_code, subject_id, exam_type, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    academic.id, assignment.id, assignment.teacherId, classCode, subjectId, examType, new Date().toISOString()
  );
  return Number(inserted.lastInsertRowid);
}

function maxScoreForExamType(examType) {
  return examType === 'Final Exam' ? 100 : 40;
}

const DEFAULT_GRADE_SCALE = [
  { grade: 'A', min: 80, max: 100, remark: 'Excellent', gradePoint: 5.0 },
  { grade: 'B', min: 65, max: 79, remark: 'Very Good', gradePoint: 4.0 },
  { grade: 'C', min: 55, max: 64, remark: 'Good', gradePoint: 3.0 },
  { grade: 'D', min: 45, max: 54, remark: 'Fair', gradePoint: 2.0 },
  { grade: 'F', min: 0, max: 44, remark: 'Fail', gradePoint: 0.0 },
];
let gradeScale = DEFAULT_GRADE_SCALE;

function loadGradeScale() {
  const stored = valueFromMeta('grade_scale', '');
  if (stored) {
    try {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed) && parsed.length) gradeScale = parsed;
    } catch (err) {}
  }
}

function gradeForPct(pct) {
  const band = gradeScale.find(g => pct >= Number(g.min)) || gradeScale[gradeScale.length - 1];
  return { grade: band.grade, remark: band.remark };
}

function studentRecord(studentId) {
  return one(
    `SELECT st.id, st.name, st.initials, st.gender, st.avg, st.att,
            st.class_code AS classCode, c.label AS classLabel
     FROM students st
     JOIN classes c ON c.code = st.class_code
     WHERE st.id = ?`,
    studentId
  );
}

function isResultPublished(studentId, classCode, examType, academicId) {
  return !!one(
    `SELECT id FROM report_publications
     WHERE student_id = ? AND class_code = ? AND exam_type = ? AND academic_id = ?`,
    studentId, classCode, examType, academicId
  );
}

// Only ever reads rows that belong to a PUBLISHED report (joins result_entries
// through report_publications so unpublished/in-progress teacher entries can
// never leak to a student).
function publishedRowsForClass(classCode, academicId, examType) {
  const params = [classCode, academicId];
  let examClause = '';
  if (examType) {
    examClause = 'AND rb.exam_type = ?';
    params.push(examType);
  }
  return all(
    `SELECT re.student_id AS studentId, rb.exam_type AS examType,
            s.id AS subjectId, s.name AS subjectName, u.name AS teacherName,
            re.ca_score AS ca, re.exam_score AS exam, re.total_score AS total,
            re.is_absent AS isAbsent
     FROM result_entries re
     JOIN result_batches rb ON rb.id = re.batch_id
     JOIN subjects s ON s.id = rb.subject_id
     JOIN users u ON u.id = rb.teacher_id
     JOIN report_publications rp
       ON rp.student_id = re.student_id
      AND rp.class_code = rb.class_code
      AND rp.exam_type = rb.exam_type
      AND rp.academic_id = rb.academic_id
     WHERE rb.class_code = ? AND rb.academic_id = ? AND re.is_excluded = 0 ${examClause}
     ORDER BY s.name`,
    ...params
  ).map(row => ({ ...row, isAbsent: !!row.isAbsent }));
}

// Ranks every classmate who has at least one published result this term,
// by their average percentage across all of their published subjects
// (optionally scoped to a single exam type). Used for class-position stats.
function classStandings(classCode, academicId, examType) {
  const rows = publishedRowsForClass(classCode, academicId, examType);
  const byStudent = new Map();
  rows.forEach(row => {
    if (row.isAbsent) return;
    const pct = (row.total / maxScoreForExamType(row.examType)) * 100;
    if (!byStudent.has(row.studentId)) byStudent.set(row.studentId, []);
    byStudent.get(row.studentId).push(pct);
  });
  return [...byStudent.entries()]
    .map(([studentId, pcts]) => ({
      studentId,
      avgPct: pcts.reduce((a, b) => a + b, 0) / pcts.length,
      subjectCount: pcts.length,
    }))
    .sort((a, b) => b.avgPct - a.avgPct);
}

function rankOf(standings, studentId) {
  const idx = standings.findIndex(s => s.studentId === studentId);
  if (idx === -1) return null;
  return { position: idx + 1, classSize: standings.length, avgPct: standings[idx].avgPct };
}

async function embedImageIfPresent(pdfDoc, relativePath) {
  const full = absoluteAssetPath(relativePath);
  if (!full || !fs.existsSync(full)) return null;
  // Copy into a standalone array: Node keeps small files inside a shared
  // buffer pool, and pdf-lib reads from the start of that pool rather than
  // the file's own offset ("SOI not found in JPEG" for small photos).
  const bytes = new Uint8Array(fs.readFileSync(full));
  if (full.toLowerCase().endsWith('.png')) return pdfDoc.embedPng(bytes);
  return pdfDoc.embedJpg(bytes);
}

// Everything a report sheet shows, gathered once. `allowEmpty` lets the
// on-screen bulk viewer show a pupil who has no scores yet (the PDF refuses).
function reportContext({ studentId, classCode, examType, allowEmpty = false }) {
  const academic = activeAcademic();
  const student = one(
    `SELECT s.*, c.label AS classLabel, u.grade
     FROM students s
     JOIN classes c ON c.code = s.class_code
     LEFT JOIN users u ON u.id = s.id
     WHERE s.id = ? AND s.class_code = ?`,
    studentId,
    classCode
  );
  if (!student) throw new Error('Student not found for selected class');

  const rows = classReportRows(classCode, examType, studentId);
  if (!rows.length && !allowEmpty) throw new Error(`No ${examType} results found for ${student.name}`);
  const skillRating = skillRatingForReport(student.id, classCode, examType);

  const countedRows = rows.filter(row => !row.isAbsent);
  const rowTotals = countedRows.map(row => Number(row.total || 0));
  const totalScore = rowTotals.reduce((sum, value) => sum + value, 0);
  const subjectMax = maxScoreForExamType(examType);
  const average = countedRows.length ? Math.round((totalScore / (countedRows.length * subjectMax)) * 100) : 0;

  // the class teacher's attendance for this term and exam when they've saved it;
  // otherwise the figures the report has always used
  const savedAttendance = one(
    'SELECT school_days AS schoolDays, days_absent AS daysAbsent FROM attendance_summaries WHERE academic_id = ? AND student_id = ? AND exam_type = ?',
    academic.id, student.id, examType
  );
  const computedSchoolDays = computeSchoolDays(academic.id);
  const schoolDays = savedAttendance ? savedAttendance.schoolDays
    : computedSchoolDays != null ? computedSchoolDays : Number(valueFromMeta('school_days', 102));
  const present = savedAttendance ? Math.max(0, schoolDays - savedAttendance.daysAbsent)
    : Math.round((Number(student.att || 0) / 100) * schoolDays);
  const absent = Math.max(0, schoolDays - present);
  // Form Teacher = the form teacher of the pupil's arm, else the class's class
  // teacher (one who has signed first); otherwise a subject teacher (never the
  // admin, who may have entered some scores).
  const formTeacher = one(
    `SELECT u.name AS teacherName, u.signature_path AS teacherSignaturePath
     FROM class_arms ca JOIN users u ON u.id = ca.form_teacher_id
     WHERE ca.id = ? AND u.role = 'teacher'`,
    student.class_arm_id || 0
  ) || one(
    `SELECT u.name AS teacherName, u.signature_path AS teacherSignaturePath
     FROM teacher_assignments ta JOIN users u ON u.id = ta.teacher_id
     WHERE ta.class_code = ? AND ta.teacher_type = 'class_teacher' AND u.role = 'teacher'
     ORDER BY (COALESCE(u.signature_path, '') = ''), ta.id LIMIT 1`,
    classCode
  ) || rows.find(row => row.teacherSignaturePath && row.teacherRole === 'teacher')
    || rows.find(row => row.teacherRole === 'teacher') || {};
  const { teacherComment, headComment } = resolveReportComments({
    academicId: academic.id, studentId: student.id, examType, average,
  });
  return {
    academic, student, rows, skillRating, totalScore, subjectMax, average,
    schoolDays, present, absent, formTeacher,
    teacherComment, headComment,
  };
}

// Once a class's result for an exam is published, teachers can't change
// anything that appears on it until the admin unpublishes.
const RESULT_LOCKED_MESSAGE = 'This result has been published, so it can no longer be changed. Ask the admin to unpublish it first.';

function resultIsPublished(classCode, examType) {
  const academic = activeAcademic();
  return !!(academic && one(
    'SELECT id FROM report_publications WHERE academic_id = ? AND class_code = ? AND exam_type = ? LIMIT 1',
    academic.id, classCode, examType
  ));
}

// Everything the Review Results broadsheet shows for one class + exam.
// Shared by the admin page and the class teacher's copy of it.
function broadsheetPayload(classCode, examType, classArmId = null) {
  const academic = activeAcademic();
  const students = classArmId
    ? all(
        `SELECT id, name, initials, gender, att, photo_path AS photoPath, parent_email AS parentEmail FROM students WHERE class_code = ? AND class_arm_id = ? ORDER BY name`,
        classCode, classArmId
      )
    : all(
        `SELECT id, name, initials, gender, att, photo_path AS photoPath, parent_email AS parentEmail FROM students WHERE class_code = ? ORDER BY name`,
        classCode
      );
  const batches = all(
    `SELECT rb.id, rb.subject_id AS subjectId,
            s.name AS subjectName, s.code AS subjectCode,
            u.name AS teacherName
     FROM result_batches rb
     JOIN subjects s ON s.id = rb.subject_id
     JOIN users u ON u.id = rb.teacher_id
     WHERE rb.class_code = ? AND rb.exam_type = ? AND rb.academic_id = ?`,
    classCode, examType, academic.id
  );
  const seen = new Set();
  const subjects = [];
  for (const b of batches) {
    if (!seen.has(b.subjectId)) { seen.add(b.subjectId); subjects.push({ id: b.subjectId, name: b.subjectName, code: b.subjectCode, teacherName: b.teacherName, batchId: b.id }); }
  }
  const scoreMatrix = {};
  for (const sub of subjects) {
    const entries = all(
      `SELECT student_id AS sid, ca_score AS ca, exam_score AS ex, total_score AS tot, is_absent AS isAbsent
       FROM result_entries WHERE batch_id = ? AND is_excluded = 0`,
      sub.batchId
    );
    for (const e of entries) {
      if (!scoreMatrix[e.sid]) scoreMatrix[e.sid] = {};
      // Absent entries are kept out of the matrix entirely so every average/
      // ranking calculation below (which only ever reads existing matrix
      // entries) naturally treats them the same as "no score yet" — never
      // counted, never dragging an average down.
      if (!e.isAbsent) scoreMatrix[e.sid][sub.id] = { ca: e.ca, ex: e.ex, tot: e.tot };
    }
  }
  const subjMax = maxScoreForExamType(examType);
  const studentData = students.map(st => {
    let grand = 0; let counted = 0;
    for (const sub of subjects) { const s = scoreMatrix[st.id]?.[sub.id]; if (s) { grand += s.tot; counted++; } }
    const maxPoss = counted * subjMax;
    return { ...st, grandTotal: grand, maxPossible: maxPoss, avgPct: maxPoss > 0 ? +(grand / maxPoss * 100).toFixed(2) : 0 };
  });
  const sorted = [...studentData].sort((a, b) => b.grandTotal - a.grandTotal);
  const posMap = {};
  sorted.forEach((s, i) => { posMap[s.id] = i + 1; });
  const rankedStudents = studentData.map(s => {
    const { teacherComment, headComment } = resolveReportComments({
      academicId: academic.id, studentId: s.id, examType, average: s.avgPct,
    });
    const saved = one(
      'SELECT teacher_comment AS teacherComment, head_comment AS headComment FROM report_comments WHERE academic_id = ? AND student_id = ? AND exam_type = ?',
      academic.id, s.id, examType
    ) || {};
    const suggestedComment = commentBankMatch(s.avgPct)
      || valueFromMeta('head_comment_default', 'Great work! Your diligence in your academics is impressive.');
    const dailyAttendance = attendanceCounts(s.id, 'daily');
    const lessonAttendance = attendanceCounts(s.id, 'lesson');
    return {
      ...s, position: posMap[s.id] || '—', teacherComment, headComment, suggestedComment, dailyAttendance, lessonAttendance,
      savedTeacherComment: saved.teacherComment || '', savedHeadComment: saved.headComment || '',
      // Class teacher's "Auto": same bank match, but the teacher's default wording.
      suggestedTeacherComment: commentBankMatch(s.avgPct)
        || valueFromMeta('teacher_comment_default', 'Well done! Your result is remarkable. Do not relent in your efforts.'),
    };
  });

  // Per-subject rank: where a student placed among classmates in just that
  // one subject, shown as a small badge under each subject's Total Score.
  const subjectRanks = {};
  for (const sub of subjects) {
    const withScores = students
      .map(st => ({ id: st.id, tot: scoreMatrix[st.id]?.[sub.id]?.tot }))
      .filter(s => s.tot != null)
      .sort((a, b) => b.tot - a.tot);
    const ranks = {};
    withScores.forEach((s, i) => { ranks[s.id] = i + 1; });
    subjectRanks[sub.id] = ranks;
  }
  const subjectStats = subjects.map(sub => {
    const scores = students.map(st => scoreMatrix[st.id]?.[sub.id]?.tot).filter(v => v != null);
    const total = scores.reduce((a, b) => a + b, 0);
    const avg = scores.length ? +(total / scores.length).toFixed(2) : 0;
    const max = scores.length ? Math.max(...scores) : 0;
    const uniqueSorted = [...new Set(scores)].sort((a, b) => b - a);
    const second = uniqueSorted[1] ?? null;
    return {
      ...sub,
      totalScore: total,
      studentCount: scores.length,
      average: avg,
      topStudents: students.filter(st => scoreMatrix[st.id]?.[sub.id]?.tot === max && max > 0).map(st => `${st.name} (${max})`),
      secondStudents: second != null ? students.filter(st => scoreMatrix[st.id]?.[sub.id]?.tot === second).map(st => `${st.name} (${second})`) : [],
    };
  });
  const grandTotalAvgs = +subjectStats.reduce((a, b) => a + b.average, 0).toFixed(2);
  const classScoreAvg  = subjects.length ? +(grandTotalAvgs / subjects.length).toFixed(2) : 0;
  const best = sorted[0] || null;
  return {
    academic, examType, subjMax, subjects, students: rankedStudents, scoreMatrix, subjectStats, subjectRanks,
    published: resultIsPublished(classCode, examType),
    schoolInfo: schoolInfoFromMeta(),
    stats: {
      activeStudents: students.length,
      grandTotalSubjectScoreAverages: grandTotalAvgs,
      classScoreAverage: classScoreAvg,
      bestStudent: best ? { name: best.name, grandTotal: `${best.grandTotal} / ${best.maxPossible}`, average: best.avgPct } : null,
    },
  };
}

function isClassTeacherOf(teacherId, classCode) {
  return !!one(
    `SELECT id FROM teacher_assignments WHERE teacher_id = ? AND class_code = ? AND teacher_type = 'class_teacher' LIMIT 1`,
    teacherId, classCode
  );
}

function schoolInfoFromMeta() {
  return {
    name: valueFromMeta('school_name', 'UNIQUE CHILDREN SCHOOL'),
    address: valueFromMeta('school_address', 'Block 12, Plot 350 Norus Close, Omole Estate Phase 1'),
    phone: valueFromMeta('school_phone', '08034106866'),
    email: valueFromMeta('school_email', 'info@uniquegroupofschools.com'),
    website: valueFromMeta('school_website', 'uniquegroupofschools.com'),
  };
}

function classSheets(classCode, examType, classArmId = null) {
  const students = classArmId
    ? all('SELECT id FROM students WHERE class_code = ? AND class_arm_id = ? ORDER BY name', classCode, classArmId)
    : all('SELECT id FROM students WHERE class_code = ? ORDER BY name', classCode);
  return students.map(st => reportSheetData(
    reportContext({ studentId: st.id, classCode, examType, allowEmpty: true }), examType
  ));
}

// Every pupil with results for this class + exam, merged into one PDF (null if none).
async function classResultsPdf(classCode, examType, classArmId = null) {
  const students = classArmId
    ? all('SELECT id FROM students WHERE class_code = ? AND class_arm_id = ? ORDER BY name', classCode, classArmId)
    : all('SELECT id FROM students WHERE class_code = ? ORDER BY name', classCode);
  const { PDFDocument } = loadPdfLib();
  const merged = await PDFDocument.create();
  for (const st of students) {
    if (!classReportRows(classCode, examType, st.id).length) continue;
    try {
      const doc = await PDFDocument.load(await generateReportPdf({ studentId: st.id, classCode, examType }));
      const pages = await merged.copyPages(doc, doc.getPageIndices());
      pages.forEach(p => merged.addPage(p));
    } catch (err) {
      console.error(`class-pdf: skipped ${st.id}: ${err.message}`);
    }
  }
  return merged.getPageCount() ? Buffer.from(await merged.save()) : null;
}

function reportHeadName() {
  return valueFromMeta('head_of_school_name', 'James Idoko Ajah');
}

// The report sheet's contents (names, scores, grades, comments…) for one
// pupil, in the shape report-sheet.js lays out. The PDF and the on-screen
// sheet are both drawn from that one layout.
function sheetDate(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3] };
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (m) return { y: +m[3], m: +m[2], d: +m[1] };
  return null;
}

function lagosNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return parts;
}

function reportNextTerm(academic) {
  const termNo = Number(String(academic.termLabel || '').match(/[123]/)?.[0] || 0);
  const names = { 1: 'FIRST TERM', 2: 'SECOND TERM', 3: 'THIRD TERM' };
  let session = sessionHeadingLabel(academic.sessionLabel);
  let next = termNo + 1;
  if (termNo === 3) {
    next = 1;
    const years = session.match(/^(\d{4})-(\d{4})$/);
    if (years) session = `${+years[1] + 1}-${+years[2] + 1}`;
  }
  // "Monday 14th of September 2026", from the next term's start date in Academics
  const nextTerm = one(
    `SELECT start_date AS startDate FROM academic_terms
     WHERE REPLACE(session_label, '/', '-') = ? AND term_label = ?`,
    session, `Term ${next}`
  );
  const start = sheetDate(nextTerm?.startDate);
  let begins = String(valueFromMeta('next_term_begins', '')).trim();
  if (start) {
    const date = new Date(Date.UTC(start.y, start.m - 1, start.d));
    const weekday = date.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
    const month = date.toLocaleDateString('en-GB', { month: 'long', timeZone: 'UTC' });
    const suffix = (start.d % 100 >= 11 && start.d % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[start.d % 10] || 'th');
    begins = `${weekday} ${start.d}${suffix} of ${month} ${start.y}`;
  }
  return {
    term: names[next] ? `${names[next]} of ${session} Academic Session.` : '',
    begins: begins ? (/[.!]$/.test(begins) ? begins : `${begins}.`) : '',
  };
}

// Result sheet watermark (Result Sheet Preferences): the school logo unless
// the admin uploads another picture or turns it off.
const DEFAULT_WATERMARK = 'report_assets/school-logo.png';
function reportWatermark() {
  const stored = valueFromMeta('report_watermark_path', '');
  if (stored === 'none') return { path: '', mode: 'none' };
  if (stored && absoluteAssetPath(stored)) return { path: stored, mode: 'custom' };
  return { path: DEFAULT_WATERMARK, mode: 'default' };
}

function reportSkillRows(skillRating) {
  return {
    affective: AFFECTIVE_SKILLS.map(([key, , label]) => ({ key, label, rating: skillRating?.affective?.[key] ?? '-' })),
    psychomotor: PSYCHOMOTOR_SKILLS.map(([key, , label]) => ({ key, label, rating: skillRating?.psychomotor?.[key] ?? '-' })),
  };
}

function reportSheetFields(ctx, examType) {
  const {
    academic, student, rows, skillRating, totalScore, subjectMax, schoolDays, present, absent, formTeacher,
    teacherComment, headComment,
  } = ctx;
  const isFinal = examType === 'Final Exam';
  const counted = rows.filter(row => !row.isAbsent);
  const maxScore = counted.length * subjectMax;
  const averageExact = maxScore ? (totalScore / maxScore) * 100 : 0;
  const overall = gradeForPct(averageExact);
  const school = schoolInfoFromMeta();
  const account = one('SELECT email, dob FROM users WHERE id = ?', student.id) || {};
  const dob = sheetDate(account.dob) || sheetDate(valueFromMeta(`student_dob_${student.id}`, ''));
  const now = lagosNow();
  let age = '';
  if (dob) {
    age = Number(now.year) - dob.y;
    if (Number(now.month) < dob.m || (Number(now.month) === dob.m && Number(now.day) < dob.d)) age -= 1;
  }
  const arm = student.class_arm_id ? one('SELECT name FROM class_arms WHERE id = ?', student.class_arm_id) : null;
  const classSize = arm
    ? one('SELECT COUNT(*) AS count FROM students WHERE class_code = ? AND class_arm_id = ?', student.class_code, student.class_arm_id).count
    : one('SELECT COUNT(*) AS count FROM students WHERE class_code = ?', student.class_code).count;
  const pad = v => String(v).padStart(2, '0');
  const assetOrEmpty = p => (p && absoluteAssetPath(p) ? p : '');
  const gender = String(student.gender || '').trim().toUpperCase();

  const columns = isFinal
    ? [{ label: 'Mid Term Test', max: '(30)' }, { label: 'Examination', max: '(70)' }, { label: 'Total Score', max: '(100)', bold: true }]
    : [{ label: 'Mid Term Test', max: `(${subjectMax})`, bold: true }];
  const shown = v => (v == null || v === '' ? '-' : v);
  const subjects = rows.map(row => {
    if (row.isAbsent) {
      return { subject: row.subjectName, cells: columns.map(() => 'ABS'), grade: '-', remark: 'Absent' };
    }
    const pct = row.total != null && subjectMax ? (Number(row.total) / subjectMax) * 100 : null;
    const band = pct == null ? null : gradeForPct(pct);
    return {
      subject: row.subjectName,
      cells: isFinal ? [shown(row.ca), shown(row.exam), shown(row.total)] : [shown(row.total)],
      grade: band ? band.grade : '-',
      remark: band ? band.remark : '-',
    };
  });

  return {
    school: { ...school, motto: valueFromMeta('school_motto', '-') },
    heading: `${termHeadingLabel(academic.termLabel)}, ${sessionHeadingLabel(academic.sessionLabel)} (${isFinal ? 'END OF TERM REPORT' : 'MID TERM REPORT'})`,
    info: {
      left: [
        ['Name:', String(student.name || '').toUpperCase()],
        ['Reg. No.:', student.reg_no || student.id],
        ['Gender:', gender === 'MALE' ? 'M' : gender === 'FEMALE' ? 'F' : gender],
        ['Age:', age === '' ? '' : String(age)],
        ['DOB:', dob ? `${pad(dob.d)}-${pad(dob.m)}-${dob.y}` : ''],
        ['Class:', `${student.classLabel}${arm ? ` - ${arm.name}` : ''}`.toUpperCase()],
        ['Email:', account.email || student.parent_email || ''],
      ],
      right: [
        ['Performance Grade:', counted.length ? `${overall.grade} (${overall.remark})` : '-'],
        ['Class Size:', String(classSize)],
        ['No. of Subjects:', String(rows.length)],
        ['Student Total Score:', `${totalScore} / ${maxScore}`],
        ['Student Average (%):', `${averageExact.toFixed(2)}%`],
        ['Result Summary:', counted.length ? overall.remark : '-', true],
      ],
    },
    photoPath: assetOrEmpty(student.photo_path) || 'report_assets/student-placeholder.png',
    watermarkPath: reportWatermark().path,
    columns,
    subjects,
    ...reportSkillRows(skillRating),
    attendance: [
      ['No. of School Days :', String(schoolDays)],
      ['No. of Days Present :', String(present)],
      ['No. of Days Absent :', String(absent)],
      ['% Attendance :', `${(schoolDays ? (present / schoolDays) * 100 : 0).toFixed(2)}%`],
    ],
    gradeKey: [...gradeScale].sort((a, b) => Number(b.min) - Number(a.min))
      .map(g => ({ range: `${g.min}-${g.max}:`, grade: g.grade, remark: g.remark })),
    chart: rows.map(row => {
      const pct = !row.isAbsent && row.total != null && subjectMax ? (Number(row.total) / subjectMax) * 100 : 0;
      return { subject: row.subjectName || '', value: pct, label: row.isAbsent || row.total == null ? '' : String(Math.round(pct)) };
    }),
    comments: {
      teacherComment,
      formTeacherName: String(formTeacher.teacherName || '').toUpperCase(),
      teacherSignaturePath: assetOrEmpty(formTeacher.teacherSignaturePath),
      headComment,
      headName: String(reportHeadName()).toUpperCase(),
      headSignaturePath: assetOrEmpty(valueFromMeta('head_signature_path', '')),
    },
    nextTerm: reportNextTerm(academic),
    printedAt: `${now.day}-${now.month}-${now.year} ${now.hour}:${now.minute} ${String(now.dayPeriod || '').toLowerCase()}`,
  };
}

// What the on-screen bulk viewer needs per pupil: who it is plus the drawn layout.
function reportSheetData(ctx, examType) {
  return {
    studentId: ctx.student.id,
    name: ctx.student.name,
    parentEmail: ctx.student.parent_email || '',
    hasResults: ctx.rows.length > 0,
    layout: layoutReportSheet(reportSheetFields(ctx, examType)),
  };
}

async function generateReportPdf({ studentId, classCode, examType }) {
  const { PDFDocument } = loadPdfLib();
  const layout = layoutReportSheet(reportSheetFields(reportContext({ studentId, classCode, examType }), examType));
  const pdfDoc = await PDFDocument.create();
  await drawLayoutPdf(pdfDoc, layout, async src => {
    try {
      return await embedImageIfPresent(pdfDoc, src);
    } catch {
      return null; // an unreadable photo or signature just leaves its box empty
    }
  });
  return Buffer.from(await pdfDoc.save());
}

async function sendParentEmail({ to, studentName, pdfPath, pdfBytes }) {
  const config = smtpConfigStatus();
  const host = process.env.SMTP_HOST;
  if (!config.configured) return { status: 'email_not_configured', error: `Email setup missing: ${config.missing.join(', ')}` };
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER || '';
  const pass = process.env.SMTP_PASS || '';
  const from = process.env.SMTP_FROM || user;
  if (!to || !from) return { status: 'missing_email_address', error: 'Parent or sender email is missing' };

  const boundary = `----ls-${crypto.randomBytes(8).toString('hex')}`;
  const pdf = (pdfBytes || fs.readFileSync(pdfPath)).toString('base64').replace(/(.{76})/g, '$1\r\n');
  const message = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${studentName} Result Report`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    `Dear Parent,\r\n\r\nPlease find attached the result report for ${studentName}.\r\n\r\nRegards,\r\nUnique Children School`,
    `--${boundary}`,
    'Content-Type: application/pdf',
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${studentName.replace(/[^a-z0-9]+/gi, '_')}_result.pdf"`,
    '',
    pdf,
    `--${boundary}--`,
    '',
  ].join('\r\n');

  try {
    await smtpSend({ host, port, user, pass, from, to, message });
    return { status: 'sent', error: '' };
  } catch (err) {
    return { status: 'email_failed', error: err.message };
  }
}

function smtpConfigStatus() {
  const host = cleanText(process.env.SMTP_HOST);
  const port = Number(process.env.SMTP_PORT || 587);
  const user = cleanText(process.env.SMTP_USER);
  const pass = cleanText(process.env.SMTP_PASS);
  const from = cleanText(process.env.SMTP_FROM || user);
  const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
  const missing = [];
  if (!host) missing.push('SMTP_HOST');
  if (!user) missing.push('SMTP_USER');
  if (!pass) missing.push('SMTP_PASS');
  if (!from) missing.push('SMTP_FROM');
  return {
    configured: missing.length === 0,
    host,
    port,
    secure,
    from,
    userConfigured: Boolean(user),
    missing,
  };
}

function smtpSend({ host, port, user, pass, from, to, message }) {
  return new Promise((resolve, reject) => {
    const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
    const socket = secure ? tls.connect(port, host) : net.connect(port, host);
    let buffer = '';
    const commands = [];
    const send = command => socket.write(`${command}\r\n`);
    const fail = err => {
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const enqueue = () => {
      commands.push(['EHLO localhost', false]);
      if (user && pass) {
        commands.push(['AUTH LOGIN', false]);
        commands.push([Buffer.from(user).toString('base64'), false]);
        commands.push([Buffer.from(pass).toString('base64'), false]);
      }
      commands.push([`MAIL FROM:<${from}>`, false]);
      commands.push([`RCPT TO:<${to}>`, false]);
      commands.push(['DATA', false]);
      commands.push([`${message}\r\n.`, true]);
      commands.push(['QUIT', true]);
    };
    socket.setTimeout(15000, () => fail(new Error('SMTP connection timed out')));
    socket.on('error', fail);
    socket.on('connect', enqueue);
    socket.on('data', chunk => {
      buffer += chunk.toString();
      if (!buffer.endsWith('\n')) return;
      const code = Number(buffer.slice(0, 3));
      if (code >= 400) return fail(new Error(buffer.trim()));
      buffer = '';
      const next = commands.shift();
      if (!next) return resolve();
      send(next[0]);
    });
  });
}

// Pupils' answers are written to disk together. Each save to disk costs several ms
// however little it holds, and the server can't answer anyone else meanwhile, so
// with a full hall answering one save each queued everyone up. Answers arriving
// within a few ms of each other now share one save; each pupil is told "saved"
// only once theirs is on disk.
const answerQueue = [];
let answerFlushTimer = null;
function saveAnswer(attemptId, questionId, selectedOption) {
  return new Promise((resolve, reject) => {
    answerQueue.push({ attemptId, questionId, selectedOption, resolve, reject });
    answerFlushTimer ||= setTimeout(flushAnswers, 10);
  });
}
function flushAnswers() {
  answerFlushTimer = null;
  // another change is part-way through its own transaction: come back in a moment
  if (db.isTransaction) { answerFlushTimer = setTimeout(flushAnswers, 10); return; }
  const batch = answerQueue.splice(0);
  const done = [];
  try {
    db.exec('BEGIN');
    const submitted = db.prepare('SELECT submitted_at AS submittedAt FROM cbt_attempts WHERE id = ?');
    const upsert = db.prepare(
      `INSERT INTO cbt_attempt_answers (attempt_id, question_id, selected_option) VALUES (?, ?, ?)
       ON CONFLICT(attempt_id, question_id) DO UPDATE SET selected_option = excluded.selected_option`
    );
    for (const a of batch) {
      try {
        // handed in (e.g. the paper was closed) since this answer arrived
        if (submitted.get(a.attemptId)?.submittedAt) { a.reject(Object.assign(new Error('Already submitted'), { submitted: true })); continue; }
        upsert.run(a.attemptId, a.questionId, a.selectedOption);
        done.push(a);
      } catch (err) {
        a.reject(err);
      }
    }
    db.exec('COMMIT');
    done.forEach(a => a.resolve());
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* nothing to undo */ }
    batch.forEach(a => a.reject(err)); // (no effect on ones already turned away above)
  }
}

// Marks a CBT attempt against the paper's current questions, stamps it
// submitted and records the score. Shared by the student Submit button, the
// exam computer closing a paper, and uploading offline (LAN) results.
function markCbtAttempt(scheduleSubjectId, studentId, attemptId, recordedBy, submittedAt = new Date().toISOString()) {
  const questions = paperQuestionRows(scheduleSubjectId, 'q.id, q.marks, q.options');
  const answered = new Map(
    all('SELECT question_id AS questionId, selected_option AS selectedOption FROM cbt_attempt_answers WHERE attempt_id = ?', attemptId)
      .map(a => [a.questionId, a.selectedOption])
  );
  let score = 0;
  let totalMarks = 0;
  let questionsAttempted = 0;
  questions.forEach(q => {
    totalMarks += Number(q.marks) || 0;
    const selected = answered.get(q.id);
    if (selected === undefined || selected === null) return;
    questionsAttempted += 1;
    let options = [];
    try { options = q.options ? JSON.parse(q.options) : []; } catch { options = []; }
    if (options[selected]?.correct) score += Number(q.marks) || 0;
  });
  const ownTransaction = !db.isTransaction;
  if (ownTransaction) db.exec('BEGIN');
  try {
    run('UPDATE cbt_attempts SET submitted_at = ? WHERE id = ?', submittedAt, attemptId);
    run(
      `INSERT INTO cbt_scores (schedule_subject_id, student_id, score, total_marks, questions_presented, questions_attempted, recorded_by, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(schedule_subject_id, student_id) DO UPDATE SET
         score = excluded.score, total_marks = excluded.total_marks,
         questions_presented = excluded.questions_presented, questions_attempted = excluded.questions_attempted,
         recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at`,
      scheduleSubjectId, studentId, score, totalMarks, questions.length, questionsAttempted, recordedBy, new Date().toISOString()
    );
    if (ownTransaction) db.exec('COMMIT');
  } catch (err) {
    if (ownTransaction) db.exec('ROLLBACK');
    throw err;
  }
  return { score, totalMarks, questionsPresented: questions.length, questionsAttempted };
}

// Accounts a sign-in name can mean: the account ID, a pupil's Reg. No., or an
// email address (the account's email, or a pupil's own student email).
// Only an email can match more than one account.
function findSignInAccounts(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return [];
  const byId = one('SELECT * FROM users WHERE id = ?', name.toUpperCase());
  if (byId) return [byId];
  const byUsername = one('SELECT * FROM users WHERE LOWER(username) = ?', name.toLowerCase());
  if (byUsername) return [byUsername];
  const byRegNo = one('SELECT id FROM students WHERE reg_no = ?', name);
  if (byRegNo) return [one('SELECT * FROM users WHERE id = ?', byRegNo.id)].filter(Boolean);
  if (!name.includes('@')) return [];
  const email = name.toLowerCase();
  const ids = new Set([
    ...all('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?', email).map(r => r.id),
    ...all('SELECT id FROM students WHERE LOWER(TRIM(student_email)) = ?', email).map(r => r.id),
  ]);
  return [...ids].map(id => one('SELECT * FROM users WHERE id = ?', id)).filter(Boolean);
}

// Simple in-memory brute-force protection for /api/login. Keyed by the
// login identifier (not IP) so repeated attempts against one account are
// throttled regardless of source. No external store needed at this scale.
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // window for counting failed attempts
const LOGIN_COOLDOWN_MS = 15 * 60 * 1000; // lockout duration once tripped
const loginAttempts = new Map(); // identifier -> { count, firstAttempt, lockedUntil }

function loginRateLimitStatus(identifier) {
  const key = String(identifier || '').toUpperCase();
  const entry = loginAttempts.get(key);
  const now = Date.now();
  if (entry && entry.lockedUntil && entry.lockedUntil > now) {
    const minutesLeft = Math.ceil((entry.lockedUntil - now) / 60000);
    return {
      allowed: false,
      message: `Too many failed login attempts. Please try again in ${minutesLeft} minute${minutesLeft === 1 ? '' : 's'}.`,
    };
  }
  return { allowed: true };
}

function recordFailedLogin(identifier) {
  const key = String(identifier || '').toUpperCase();
  const now = Date.now();
  let entry = loginAttempts.get(key);
  if (!entry || (entry.lockedUntil && entry.lockedUntil <= now) || now - entry.firstAttempt > LOGIN_WINDOW_MS) {
    entry = { count: 0, firstAttempt: now, lockedUntil: 0 };
  }
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    entry.lockedUntil = now + LOGIN_COOLDOWN_MS;
  }
  loginAttempts.set(key, entry);
}

function resetLoginAttempts(identifier) {
  loginAttempts.delete(String(identifier || '').toUpperCase());
}

async function handleApi(req, res, url) {
  if (financeAccess.refuseIfOutOfScope(sessionUser(req), req, res, url, sendJson)) return;
  if (await enrolment.handle(req, res, url)) return;
  if (await studentsMod.handle(req, res, url)) return;
  if (await termSetup.handle(req, res, url)) return;
  if (await finance.handle(req, res, url)) return;
  if (await security.handleAdmin(req, res, url)) return;
  if (await security.handleLoginSteps(req, res, url, publicUser)) return;
  if (req.method === 'POST' && url.pathname === '/api/login') {
    const body = await readJson(req);
    const id = String(body.id || '').trim().toUpperCase();
    const password = String(body.password || '');

    if (security.ipBlocked(req)) {
      return sendJson(res, 429, { error: 'Too many failed sign-in attempts from this network. Please try again in 30 minutes.' });
    }
    const rateLimit = loginRateLimitStatus(id);
    if (!rateLimit.allowed) {
      return sendJson(res, 429, { error: rateLimit.message });
    }

    // ID, pupil Reg. No. or email address; records-only staff (role 'staff') never sign in
    // on the exam server only pupils and admins sign in
    const candidates = findSignInAccounts(body.id).filter(u => u.role !== 'staff' && !(EXAM_MODE && u.role === 'teacher'));
    const passwordOk = await Promise.all(candidates.map(u => verifyPasswordAsync(password, u.password)));
    let matches = candidates.filter((u, i) => passwordOk[i]);
    // The portal picked on the sign-in page must match the account, checked before
    // anything else happens (e.g. a pupil's username and password typed into the
    // Staff login must not go on to "choose a new password" for that pupil)
    if (matches.length && ['admin', 'teacher', 'student'].includes(body.role)) {
      // accountants / bursary officers are staff, not admins: Staff login only
      const portalOf = u => (financeAccess.isFinanceUser(u) ? 'teacher' : u.role);
      const forRole = matches.filter(u => portalOf(u) === body.role);
      if (!forRole.length) {
        recordFailedLogin(id);
        security.audit(req, { id: matches[0].id, name: matches[0].name, role: matches[0].role }, `Sign-in refused (used the ${body.role} login)`, '', 'failed');
        const portal = { admin: 'Admin', teacher: 'Staff', student: 'Pupil' };
        const right = portal[portalOf(matches[0])];
        return sendJson(res, 403, { error: `These are not ${portal[body.role]} sign-in details. If this is ${right ? (right === 'Admin' ? 'an ' : 'a ') + right : 'a different'} account, go back and choose ${right || 'the right portal'}.` });
      }
      matches = forRole;
    }
    if (matches.length > 1) {
      return sendJson(res, 409, { error: 'This email address is used by more than one account. Please sign in with your ID instead.' });
    }
    const user = matches[0] || candidates[0];
    if (!matches.length) {
      recordFailedLogin(id);
      security.ipFailed(req);
      security.audit(req, user ? { id: user.id, name: user.name, role: user.role } : { id, name: null, role: null },
        'Wrong password at sign-in', user ? '' : 'Unknown ID', 'failed');
      return sendJson(res, 401, { error: 'Incorrect ID or password' });
    }
    if (!user.active) {
      recordFailedLogin(id);
      security.audit(req, user, 'Sign-in refused (account switched off)', '', 'failed');
      return sendJson(res, 403, { error: 'This account has been deactivated. Contact the school administrator.' });
    }
    resetLoginAttempts(id);
    // may ask for an emailed code (admins) and/or a new password first
    const step = await security.afterPassword(req, user, password, publicUser);
    return sendJson(res, step.status, step.body, step.headers || {});
  }

  if (req.method === 'POST' && url.pathname === '/api/logout') {
    const token = parseCookies(req)[COOKIE_NAME];
    const leaving = token && one('SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?', token);
    if (leaving) security.audit(req, leaving, 'Signed out');
    if (token) run('DELETE FROM sessions WHERE token = ?', token);
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${IS_PROD ? "; Secure" : ""}`,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/session') {
    const user = sessionUser(req);
    if (!user) return sendJson(res, 401, { authenticated: false });
    return sendJson(res, 200, {
      authenticated: true,
      user: publicUser(user),
      portal: `${user.role}-portal.html`,
    });
  }

  if (req.method === 'PUT' && url.pathname === '/api/account') {
    const user = requireUser(req, res);
    if (!user) return;
    const body = await readJson(req);
    const email = cleanText(body.email).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return sendJson(res, 400, { error: 'Enter a valid email address' });
    }
    if (email !== String(user.email || '').toLowerCase()) {
      if (!verifyPassword(String(body.currentPassword || ''), user.password)) {
        return sendJson(res, 400, { error: 'Enter your current password to change your email address', needPassword: true });
      }
      security.emailChanged(req, user, user.email, email);
    }
    run('UPDATE users SET email = ? WHERE id = ?', email, user.id);
    return sendJson(res, 200, { ok: true, user: publicUser(one('SELECT * FROM users WHERE id = ?', user.id)) });
  }

  if (req.method === 'PUT' && url.pathname === '/api/account/profile') {
    const user = requireUser(req, res);
    if (!user) return;
    const body = await readJson(req);
    const isStudent = user.role === 'student';
    const isoDate = (v, label) => {
      const d = cleanText(v);
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`${label} must be a valid date`);
      return d;
    };
    let dob, doa;
    try {
      dob = isoDate(body.dob, 'Date of birth');
      doa = isStudent ? '' : isoDate(body.dateOfAppointment, 'Date of appointment');
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    const name = cleanText(body.name).replace(/\s+/g, ' ');
    const gender = cleanText(body.gender);
    const bloodGroup = cleanText(body.bloodGroup);
    const email = cleanText(body.email).toLowerCase();
    const phone = cleanText(body.phone);
    if (!isStudent && !name) return sendJson(res, 400, { error: 'Name is required' });
    if (gender && !PROFILE_GENDERS.includes(gender)) return sendJson(res, 400, { error: 'Choose a valid gender' });
    if (bloodGroup && !PROFILE_BLOOD_GROUPS.includes(bloodGroup)) return sendJson(res, 400, { error: 'Choose a valid blood group' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'Enter a valid email address' });
    if (phone && !/^\+?[0-9 ()-]{7,20}$/.test(phone)) return sendJson(res, 400, { error: 'Enter a valid phone number' });
    // The email receives sign-in codes and reset links, so changing it needs the password
    const emailChanged = email !== String(user.email || '').toLowerCase();
    if (emailChanged && !verifyPassword(String(body.currentPassword || ''), user.password)) {
      return sendJson(res, 400, { error: body.currentPassword ? 'Current password is incorrect' : 'Enter your current password to change your email address', needPassword: true });
    }

    // Pupils' photos print on their result sheets, so only the school sets them
    // (Student Directory → Upload Photos / the pupil's record).
    if (isStudent && body.photoDataUrl) {
      return sendJson(res, 403, { error: 'Your photo is set by the school. Ask the school office to change it.' });
    }
    let photoPath = null;
    let signaturePath = null;
    try {
      if (body.photoDataUrl) photoPath = saveDataUrl(body.photoDataUrl, `photo-${user.id}`);
      if (body.signatureDataUrl) signaturePath = saveDataUrl(body.signatureDataUrl, `signature-${user.id}`);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    db.exec('BEGIN');
    try {
      run(
        `UPDATE users SET dob = ?, date_of_appointment = ?, religion = ?, blood_group = ?, address = ?, phone = ?, email = ?
         WHERE id = ?`,
        dob, doa, cleanText(body.religion), bloodGroup, cleanText(body.address), phone, email, user.id
      );
      if (signaturePath) run('UPDATE users SET signature_path = ? WHERE id = ?', signaturePath, user.id);
      if (signaturePath && user.role === 'admin' && !financeAccess.isFinanceUser(user)) setMeta('head_signature_path', signaturePath);
      if (isStudent) {
        // Name stays admin-controlled for pupils (it prints on official results).
        if (gender) run('UPDATE students SET gender = ? WHERE id = ?', gender === 'Female' ? 'F' : 'M', user.id);
        const [y, m, d] = dob ? dob.split('-') : [];
        setMeta(`student_dob_${user.id}`, dob ? `${d}/${m}/${y}` : '');
      } else {
        // "Mr. Emeka Obi" → greets as "Mr. Obi", avatar "EO".
        const parts = name.split(' ');
        const hasTitle = parts.length > 1 && STAFF_TITLES.includes(parts[0].replace(/\.$/, '').toLowerCase());
        const rest = hasTitle ? parts.slice(1) : parts;
        const firstName = hasTitle ? `${parts[0]} ${rest[rest.length - 1]}` : rest[0];
        const initials = (rest.length > 1 ? rest[0][0] + rest[rest.length - 1][0] : rest[0][0]).toUpperCase();
        run('UPDATE users SET name = ?, first_name = ?, initials = ?, gender = ? WHERE id = ?', name, firstName, initials, gender, user.id);
        if (photoPath) run('UPDATE users SET photo_path = ? WHERE id = ?', photoPath, user.id);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (emailChanged) security.emailChanged(req, user, user.email, email);
    return sendJson(res, 200, { ok: true, user: publicUser(one('SELECT * FROM users WHERE id = ?', user.id)) });
  }

  if (req.method === 'POST' && url.pathname === '/api/account/password') {
    const user = requireUser(req, res);
    if (!user) return;
    const body = await readJson(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '');
    if (!verifyPassword(currentPassword, user.password)) {
      return sendJson(res, 401, { error: 'Current password is incorrect' });
    }
    const problem = security.passwordProblem(newPassword, user);
    if (problem) return sendJson(res, 400, { error: problem });
    // keeps this session; signs the account out everywhere else
    security.setOwnPassword(user.id, newPassword, parseCookies(req)[COOKIE_NAME]);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/account/signature') {
    const user = requireUser(req, res);
    if (!user) return;
    const body = await readJson(req);
    if (user.role === 'student') return sendJson(res, 403, { error: 'Only staff can add a signature' });
    const dataUrl = cleanText(body.dataUrl);
    if (!dataUrl) return sendJson(res, 400, { error: 'Signature image is required' });
    let stored;
    try {
      stored = saveDataUrl(dataUrl, `signature-${user.id}`);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    run('UPDATE users SET signature_path = ? WHERE id = ?', stored, user.id);
    // The admin's signature is the Head of School signature on result sheets.
    if (user.role === 'admin' && !financeAccess.isFinanceUser(user)) setMeta('head_signature_path', stored);
    return sendJson(res, 200, { ok: true, signaturePath: stored });
  }

  if (req.method === 'POST' && url.pathname === '/api/forgot-password') {
    const body = await readJson(req);
    const id = String(body.id || '').trim().toUpperCase();
    const genericMessage = 'If that ID or email matches an account with an email address on file, a reset link has been sent to it.';
    if (!id) return sendJson(res, 400, { error: 'Enter your ID or email address' });

    if (security.ipBlocked(req)) return sendJson(res, 429, { error: 'Too many attempts from this network. Please try again later.' });
    const rateKey = `FORGOT-${id}`;
    const rateLimit = loginRateLimitStatus(rateKey);
    if (!rateLimit.allowed) {
      return sendJson(res, 429, { error: rateLimit.message });
    }

    // ID, Reg. No. or email; an email shared by several accounts gets the generic reply
    const found = findSignInAccounts(body.id);
    const user = found.length === 1 ? found[0] : null;
    if (!user || !user.email || user.role === 'staff') {
      recordFailedLogin(rateKey);
      return sendJson(res, 200, { ok: true, message: genericMessage });
    }
    resetLoginAttempts(rateKey);

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    run('UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?', token, expires, user.id);

    const config = smtpConfigStatus();
    if (config.configured) {
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const link = `${proto}://${req.headers.host}/reset-password?token=${token}`;
      const message = [
        `From: ${config.from}`,
        `To: ${user.email}`,
        "Subject: Reset your Unique Children's School password",
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        '',
        `Hello,\r\n\r\nA password reset was requested for account ${user.id}. Click the link below to set a new password. This link expires in 30 minutes.\r\n\r\n${link}\r\n\r\nIf you did not request this, you can safely ignore this email.\r\n\r\nRegards,\r\nUnique Children School`,
      ].join('\r\n');
      smtpSend({
        host: config.host, port: config.port,
        user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '',
        from: config.from, to: user.email, message,
      }).catch(() => {});
    }
    return sendJson(res, 200, { ok: true, message: genericMessage });
  }

  if (req.method === 'POST' && url.pathname === '/api/reset-password') {
    const body = await readJson(req);
    const token = String(body.token || '').trim();
    const newPassword = String(body.newPassword || '');
    if (!token) return sendJson(res, 400, { error: 'Missing reset token' });
    const user = one('SELECT * FROM users WHERE reset_token = ?', token);
    if (!user || !user.reset_token_expires || new Date(user.reset_token_expires) < new Date()) {
      return sendJson(res, 400, { error: 'This reset link is invalid or has expired. Request a new one.' });
    }
    const problem = security.passwordProblem(newPassword, user);
    if (problem) return sendJson(res, 400, { error: problem });
    security.setOwnPassword(user.id, newPassword);
    run('UPDATE users SET reset_token = NULL, reset_token_expires = NULL WHERE id = ?', user.id);
    security.audit(req, user, 'Reset password from emailed link');
    return sendJson(res, 200, { ok: true });
  }

  const accountStatusMatch = url.pathname.match(/^\/api\/admin\/account-status\/([^/]+)$/);
  if (req.method === 'PUT' && accountStatusMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const targetId = decodeURIComponent(accountStatusMatch[1]).trim().toUpperCase();
    const target = one('SELECT id, role FROM users WHERE id = ?', targetId);
    if (!target) return sendJson(res, 404, { error: 'Account not found' });
    if (targetId === admin.id) return sendJson(res, 400, { error: "You can't deactivate your own account" });
    const guard = adminGuard(admin, targetId);
    if (guard) return sendJson(res, 403, { error: guard });
    const body = await readJson(req);
    const active = body.active ? 1 : 0;
    run('UPDATE users SET active = ? WHERE id = ?', active, targetId);
    if (!active) run('DELETE FROM sessions WHERE user_id = ?', targetId);
    return sendJson(res, 200, { ok: true, active: !!active });
  }

  // ── ATTENDANCE ───────────────────────────────────────────────────────
  const ATTENDANCE_STATUSES = ['present', 'absent', 'late', 'permission'];

  if (req.method === 'POST' && url.pathname === '/api/admin/attendance/mark') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const date = cleanText(body.date);
    const personType = cleanText(body.personType);
    const sessionType = cleanText(body.sessionType) || 'daily';
    const classCode = cleanText(body.classCode).toUpperCase() || null;
    const subjectId = body.subjectId ? Number(body.subjectId) : null;
    const records = Array.isArray(body.records) ? body.records : [];

    if (!date) return sendJson(res, 400, { error: 'Date is required' });
    if (!['student', 'staff'].includes(personType)) return sendJson(res, 400, { error: 'Invalid person type' });
    if (!['daily', 'lesson', 'morning', 'afternoon'].includes(sessionType)) return sendJson(res, 400, { error: 'Invalid session type' });
    if (!records.length) return sendJson(res, 400, { error: 'No attendance records provided' });

    db.exec('BEGIN');
    try {
      run(
        `DELETE FROM attendance_records
         WHERE record_date = ? AND person_type = ? AND session_type = ? AND class_code IS ? AND subject_id IS ?`,
        date, personType, sessionType, classCode, subjectId
      );
      const insert = db.prepare(
        `INSERT INTO attendance_records (record_date, person_type, person_id, class_code, session_type, subject_id, status, marked_by, marked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const markedAt = new Date().toISOString();
      records.forEach(r => {
        const personId = cleanText(r.personId).toUpperCase();
        const status = cleanText(r.status).toLowerCase();
        if (!personId || !ATTENDANCE_STATUSES.includes(status)) return;
        insert.run(date, personType, personId, classCode, sessionType, subjectId, status, user.id, markedAt);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/attendance') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const personType = cleanText(url.searchParams.get('personType')) || 'student';
    const sessionType = cleanText(url.searchParams.get('sessionType')) || 'daily';
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const subjectIdParam = url.searchParams.get('subjectId');
    const from = cleanText(url.searchParams.get('from'));
    const to = cleanText(url.searchParams.get('to'));

    let sql = `SELECT record_date AS date, person_id AS personId, class_code AS classCode, subject_id AS subjectId, status
               FROM attendance_records WHERE person_type = ? AND session_type = ?`;
    const params = [personType, sessionType];
    if (classCode) { sql += ' AND class_code = ?'; params.push(classCode); }
    if (subjectIdParam) { sql += ' AND subject_id = ?'; params.push(Number(subjectIdParam)); }
    if (from) { sql += ' AND record_date >= ?'; params.push(from); }
    if (to) { sql += ' AND record_date <= ?'; params.push(to); }
    sql += ' ORDER BY record_date';
    return sendJson(res, 200, { records: all(sql, ...params) });
  }

  // ── CLASS TEACHER ATTENDANCE ─────────────────────────────────────────
  // The class teacher types how many days each pupil missed, for mid-term or
  // end of term; the report sheet prints these numbers. Only the
  // attendance_summaries table is written: no result, score or report data.
  if (url.pathname === '/api/teacher/attendance-summary') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const src = req.method === 'POST' ? await readJson(req) : Object.fromEntries(url.searchParams);
    const classCode = cleanText(src.classCode).toUpperCase();
    const examType = cleanText(src.examType);
    if (!classCode) return sendJson(res, 400, { error: 'Choose a class' });
    if (!EXAM_TYPES.includes(examType)) return sendJson(res, 400, { error: 'Choose mid-term or end of term' });
    if (!teacherContexts(user.id).some(c => c.teacherType === 'class_teacher' && c.classCode === classCode)) {
      return sendJson(res, 403, { error: 'Only the class teacher can fill in attendance for this class' });
    }
    const academic = activeAcademic();
    const students = studentRowsForClass(classCode).map(s => ({ id: s.id, name: s.name, classArmName: s.classArmName || '' }));

    if (req.method === 'GET') {
      const saved = all(
        `SELECT student_id AS studentId, school_days AS schoolDays, days_absent AS daysAbsent, updated_at AS updatedAt
         FROM attendance_summaries WHERE academic_id = ? AND exam_type = ? AND student_id IN (SELECT id FROM students WHERE class_code = ?)`,
        academic.id, examType, classCode
      );
      const today = isoDate(new Date());
      return sendJson(res, 200, {
        students,
        saved,
        // a suggestion from the school calendar: up to today for mid-term, the whole term for end of term
        suggestedSchoolDays: computeSchoolDays(academic.id, examType === 'Final Exam' ? null : today),
      });
    }

    if (req.method === 'POST') {
      const schoolDays = Number(src.schoolDays);
      if (!Number.isInteger(schoolDays) || schoolDays < 1 || schoolDays > 200) return sendJson(res, 400, { error: 'Days school opened must be a whole number from 1 to 200' });
      const inClass = new Set(students.map(s => s.id));
      const rows = [];
      for (const r of Array.isArray(src.records) ? src.records : []) {
        const studentId = cleanText(r.studentId).toUpperCase();
        if (!inClass.has(studentId)) continue;
        const daysAbsent = Number(r.daysAbsent);
        if (!Number.isInteger(daysAbsent) || daysAbsent < 0 || daysAbsent > schoolDays) {
          return sendJson(res, 400, { error: `Days absent must be a whole number from 0 to ${schoolDays}` });
        }
        rows.push({ studentId, daysAbsent });
      }
      if (!rows.length) return sendJson(res, 400, { error: 'No attendance to save' });
      const updatedAt = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        rows.forEach(r => run(
          `INSERT INTO attendance_summaries (academic_id, student_id, exam_type, school_days, days_absent, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(academic_id, student_id, exam_type) DO UPDATE SET
             school_days = excluded.school_days, days_absent = excluded.days_absent,
             updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          academic.id, r.studentId, examType, schoolDays, r.daysAbsent, user.id, updatedAt
        ));
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return sendJson(res, 200, { ok: true, saved: rows.length });
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/result-contexts') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    return sendJson(res, 200, {
      teacher: publicUser(user),
      academic: activeAcademic(),
      contexts: teacherContexts(user.id),
    });
  }

  const studentsMatch = url.pathname.match(/^\/api\/teacher\/result-contexts\/(\d+)\/students$/);
  if (req.method === 'GET' && studentsMatch) {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const assignment = assignmentForTeacher(studentsMatch[1], user.id);
    if (!assignment) return sendJson(res, 404, { error: 'Result context not found' });
    return sendJson(res, 200, {
      students: studentRowsForClass(assignment.class_code),
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/results') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const contextId = url.searchParams.get('contextId');
    const examType = url.searchParams.get('examType');
    if (!contextId || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Valid contextId and examType are required' });
    }
    const assignment = assignmentForTeacher(contextId, user.id);
    if (!assignment) return sendJson(res, 403, { error: 'This result context is not assigned to you' });
    return sendJson(res, 200, {
      result: { ...resultPayload(contextId, examType), published: resultIsPublished(assignment.class_code, examType) },
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/skills') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const contextId = url.searchParams.get('contextId');
    const examType = url.searchParams.get('examType');
    if (!contextId || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Valid contextId and examType are required' });
    }
    const assignment = assignmentForTeacher(contextId, user.id);
    if (!assignment) return sendJson(res, 403, { error: 'This class is not assigned to you' });
    if (assignment.teacher_type !== 'class_teacher') {
      return sendJson(res, 403, { error: 'Only class teachers can rate affective and psychomotor skills' });
    }
    return sendJson(res, 200, {
      ratings: skillRatingsForClass(assignment.class_code, examType),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/teacher/skills') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const contextId = Number(body.contextId);
    const examType = cleanText(body.examType);
    const studentId = cleanText(body.studentId).toUpperCase();
    if (!contextId || !validateExamType(examType) || !studentId) {
      return sendJson(res, 400, { error: 'Student, class context, and exam type are required' });
    }
    const assignment = assignmentForTeacher(contextId, user.id);
    if (!assignment) return sendJson(res, 403, { error: 'This class is not assigned to you' });
    if (assignment.teacher_type !== 'class_teacher') {
      return sendJson(res, 403, { error: 'Only class teachers can rate affective and psychomotor skills' });
    }
    const student = one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, assignment.class_code);
    if (!student) return sendJson(res, 400, { error: `Student ${studentId} is not in ${assignment.class_code}` });
    if (resultIsPublished(assignment.class_code, examType)) return sendJson(res, 409, { error: RESULT_LOCKED_MESSAGE });

    let values;
    try {
      values = SKILL_COLUMNS.map(([key, , label]) => {
        const group = AFFECTIVE_SKILLS.some(([skillKey]) => skillKey === key) ? body.affective : body.psychomotor;
        return normalizeSkillRating(group?.[key], label);
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    const academic = activeAcademic();
    const updatedAt = new Date().toISOString();
    const columnNames = SKILL_COLUMNS.map(([, column]) => column);
    const updateSql = columnNames.map(column => `${column} = excluded.${column}`).join(', ');
    run(
      `INSERT INTO student_skill_ratings
        (academic_id, student_id, class_code, exam_type, rated_by, updated_at, ${columnNames.join(', ')})
       VALUES (?, ?, ?, ?, ?, ?, ${columnNames.map(() => '?').join(', ')})
       ON CONFLICT(academic_id, student_id, class_code, exam_type) DO UPDATE SET
         rated_by = excluded.rated_by,
         updated_at = excluded.updated_at,
         ${updateSql}`,
      academic.id,
      studentId,
      assignment.class_code,
      examType,
      user.id,
      updatedAt,
      ...values
    );
    const row = one(
      `SELECT * FROM student_skill_ratings
       WHERE academic_id = ? AND student_id = ? AND class_code = ? AND exam_type = ?`,
      academic.id,
      studentId,
      assignment.class_code,
      examType
    );
    return sendJson(res, 200, { ok: true, rating: publicSkillRating(row) });
  }

  // ── CLASS TEACHER'S COMMENT (per student, per exam) ─────────────────────
  if (req.method === 'POST' && url.pathname === '/api/teacher/results') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const contextId = Number(body.contextId);
    const examType = String(body.examType || '');
    const replaceAll = Boolean(body.replaceAll);
    const incoming = Array.isArray(body.entries) ? body.entries : [];
    if (!contextId || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Valid contextId and examType are required' });
    }
    const assignment = assignmentForTeacher(contextId, user.id);
    if (!assignment) return sendJson(res, 403, { error: 'This result context is not assigned to you' });
    if (resultIsPublished(assignment.class_code, examType)) return sendJson(res, 409, { error: RESULT_LOCKED_MESSAGE });
    if (!incoming.length) return sendJson(res, 400, { error: 'At least one result entry is required' });

    let entries;
    try {
      entries = incoming.map(entry => {
        const studentId = String(entry.studentId || '').trim();
        const student = one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, assignment.class_code);
        if (!student) throw new Error(`Student ${studentId} is not in ${assignment.class_code}`);
        const ca = normalizeScore(entry.ca, 'CA score', examType === 'Mid-Term Exam' ? 40 : 30);
        let exam = null;
        if (examType === 'Final Exam') {
          exam = normalizeScore(entry.exam, 'Exam score', 70);
        }
        return {
          studentId,
          ca,
          exam,
          total: examType === 'Final Exam' ? ca + exam : ca,
        };
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    const academic = activeAcademic();
    const savedAt = new Date().toISOString();
    db.exec('BEGIN');
    try {
      const existing = one(
        'SELECT id FROM result_batches WHERE academic_id = ? AND assignment_id = ? AND exam_type = ?',
        academic.id,
        contextId,
        examType
      );
      let batchId;
      if (existing) {
        batchId = existing.id;
        run('UPDATE result_batches SET saved_at = ?, teacher_id = ?, vetted_at = NULL, vetted_by = NULL WHERE id = ?', savedAt, user.id, batchId);
      } else {
        const inserted = run(
          `INSERT INTO result_batches (academic_id, assignment_id, teacher_id, class_code, subject_id, exam_type, saved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          academic.id,
          contextId,
          user.id,
          assignment.class_code,
          assignment.subject_id,
          examType,
          savedAt
        );
        batchId = Number(inserted.lastInsertRowid);
      }

      if (replaceAll) run('DELETE FROM result_entries WHERE batch_id = ?', batchId);
      entries.forEach(entry => run(
        `INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(batch_id, student_id) DO UPDATE SET
           ca_score = excluded.ca_score,
           exam_score = excluded.exam_score,
           total_score = excluded.total_score`,
        batchId,
        entry.studentId,
        entry.ca,
        entry.exam,
        entry.total
      ));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return sendJson(res, 200, {
      ok: true,
      result: resultPayload(contextId, examType),
    });
  }

  // Toggle Absent / Excluded for one student on a teacher's own result batch.
  // Same semantics and mutual exclusivity as the admin gradebook version, just
  // scoped through assignmentForTeacher instead of a free-form classCode.
  if (req.method === 'PUT' && url.pathname === '/api/teacher/gradebook/entries/flag') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const contextId = Number(body.contextId);
    const examType = cleanText(body.examType);
    const studentId = cleanText(body.studentId).toUpperCase();
    const field = cleanText(body.field);
    const value = !!body.value;
    if (!contextId || !validateExamType(examType) || !studentId || !['absent', 'excluded'].includes(field)) {
      return sendJson(res, 400, { error: 'Context, exam type, student, and a valid field are required' });
    }
    const assignment = assignmentForTeacher(contextId, user.id);
    if (!assignment) return sendJson(res, 403, { error: 'This result context is not assigned to you' });
    if (!one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, assignment.class_code)) {
      return sendJson(res, 400, { error: 'Student is not in this class' });
    }
    const academic = activeAcademic();
    if (resultIsPublished(assignment.class_code, examType)) return sendJson(res, 409, { error: RESULT_LOCKED_MESSAGE });

    const existingBatch = one(
      'SELECT id FROM result_batches WHERE academic_id = ? AND assignment_id = ? AND exam_type = ?',
      academic.id, contextId, examType
    );
    let batchId;
    if (existingBatch) {
      batchId = existingBatch.id;
    } else {
      const inserted = run(
        `INSERT INTO result_batches (academic_id, assignment_id, teacher_id, class_code, subject_id, exam_type, saved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        academic.id, contextId, user.id, assignment.class_code, assignment.subject_id, examType, new Date().toISOString()
      );
      batchId = Number(inserted.lastInsertRowid);
    }

    const column = field === 'absent' ? 'is_absent' : 'is_excluded';
    const otherColumn = field === 'absent' ? 'is_excluded' : 'is_absent';
    const existingEntry = one('SELECT id FROM result_entries WHERE batch_id = ? AND student_id = ?', batchId, studentId);
    if (existingEntry) {
      run(
        `UPDATE result_entries SET ${column} = ?, ${otherColumn} = CASE WHEN ? THEN 0 ELSE ${otherColumn} END WHERE id = ?`,
        value ? 1 : 0, value ? 1 : 0, existingEntry.id
      );
    } else {
      run(
        `INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score, ${column}) VALUES (?, ?, 0, NULL, 0, ?)`,
        batchId, studentId, value ? 1 : 0
      );
    }
    return sendJson(res, 200, { ok: true, result: resultPayload(contextId, examType) });
  }

  // Result Checker (teacher): read-only lookup of ALREADY-PUBLISHED results —
  // the same finished document a parent received — restricted to classes the
  // teacher is assigned to in some capacity. Never exposes unpublished/
  // in-progress scores from a batch the teacher doesn't own.
  if (req.method === 'GET' && url.pathname === '/api/teacher/result-checker/student') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const studentId = cleanText(url.searchParams.get('studentId')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    if (!studentId || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Student and exam type are required' });
    }
    const student = one('SELECT id, name, class_code AS classCode FROM students WHERE id = ?', studentId);
    if (!student) return sendJson(res, 404, { error: 'Student not found' });
    const teacherClasses = all('SELECT DISTINCT class_code FROM teacher_assignments WHERE teacher_id = ?', user.id).map(r => r.class_code);
    if (!teacherClasses.includes(student.classCode)) {
      return sendJson(res, 403, { error: "You are not assigned to this student's class" });
    }
    const academic = activeAcademic();
    const published = one(
      'SELECT published_at AS publishedAtIso FROM report_publications WHERE student_id = ? AND class_code = ? AND exam_type = ? AND academic_id = ?',
      studentId, student.classCode, examType, academic.id
    );
    if (!published) return sendJson(res, 200, { published: false, studentName: student.name });
    const rows = classReportRows(student.classCode, examType, studentId);
    return sendJson(res, 200, {
      published: true,
      studentName: student.name,
      publishedAt: formatSavedAt(published.publishedAtIso),
      rows,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/result-checker/class') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    const classArmId = url.searchParams.get('classArmId') ? Number(url.searchParams.get('classArmId')) : null;
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    const teacherClasses = all('SELECT DISTINCT class_code FROM teacher_assignments WHERE teacher_id = ?', user.id).map(r => r.class_code);
    if (!teacherClasses.includes(classCode)) {
      return sendJson(res, 403, { error: 'You are not assigned to this class' });
    }
    const academic = activeAcademic();
    const max = maxScoreForExamType(examType);
    const students = (classArmId
      ? all('SELECT id, name FROM students WHERE class_code = ? AND class_arm_id = ? ORDER BY name', classCode, classArmId)
      : all('SELECT id, name FROM students WHERE class_code = ? ORDER BY name', classCode)
    ).map(st => {
      const published = one(
        'SELECT published_at AS publishedAtIso FROM report_publications WHERE student_id = ? AND class_code = ? AND exam_type = ? AND academic_id = ?',
        st.id, classCode, examType, academic.id
      );
      if (!published) return { studentId: st.id, name: st.name, published: false };
      const rows = classReportRows(classCode, examType, st.id);
      const countedRows = rows.filter(r => !r.isAbsent);
      const totalScore = countedRows.reduce((sum, r) => sum + (r.total || 0), 0);
      const avgPct = countedRows.length ? Math.round((totalScore / (countedRows.length * max)) * 100) : 0;
      return { studentId: st.id, name: st.name, published: true, subjectCount: rows.length, avgPct };
    });
    return sendJson(res, 200, { classCode, examType, students });
  }

  // ── STUDENT PORTAL ROUTES ──
  // Every route below requires a valid student session and always filters by
  // the session's own user.id - a student id is never accepted from the
  // client (query/body), so a student can never request another student's
  // data. Results are only ever read via report_publications, so a teacher's
  // unpublished/in-progress scores are never exposed here.

  if (req.method === 'GET' && url.pathname === '/api/student/dashboard') {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });
    const academic = activeAcademic();

    const subjectsCount = one(
      'SELECT COUNT(DISTINCT subject_id) AS n FROM teacher_assignments WHERE class_code = ?',
      student.classCode
    ).n;

    const standings = classStandings(student.classCode, academic.id, null);
    const mine = rankOf(standings, student.id);
    const overall = mine ? gradeForPct(mine.avgPct) : null;

    const publishedExamTypes = all(
      `SELECT DISTINCT exam_type AS examType FROM report_publications
       WHERE student_id = ? AND class_code = ? AND academic_id = ?`,
      student.id, student.classCode, academic.id
    ).map(r => r.examType);

    return sendJson(res, 200, {
      student: {
        id: student.id,
        name: student.name,
        initials: student.initials,
        classCode: student.classCode,
        classLabel: student.classLabel,
      },
      academic,
      attendanceRate: student.att,
      subjectsCount,
      hasPublishedResults: !!mine,
      overallGrade: overall ? overall.grade : null,
      overallPct: mine ? Math.round(mine.avgPct) : null,
      classPosition: mine ? mine.position : null,
      classSize: mine ? mine.classSize : null,
      publishedExamTypes,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/student/courses') {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });
    const academic = activeAcademic();

    const subjects = all(
      `SELECT DISTINCT s.id, s.name, u.name AS teacherName
       FROM teacher_assignments ta
       JOIN subjects s ON s.id = ta.subject_id
       JOIN users u ON u.id = ta.teacher_id
       WHERE ta.class_code = ?
       ORDER BY s.name`,
      student.classCode
    );

    const publishedRows = publishedRowsForClass(student.classCode, academic.id, null)
      .filter(row => row.studentId === student.id);
    // Prefer the most authoritative published exam per subject: Final > Mid-Term > CA.
    const priority = { 'Final Exam': 2, 'Mid-Term Exam': 1 };
    const bestBySubject = new Map();
    publishedRows.forEach(row => {
      const current = bestBySubject.get(row.subjectId);
      if (!current || priority[row.examType] > priority[current.examType]) {
        bestBySubject.set(row.subjectId, row);
      }
    });

    const courses = subjects.map(subject => {
      const row = bestBySubject.get(subject.id);
      if (!row) {
        return {
          subjectId: subject.id,
          subjectName: subject.name,
          teacherName: subject.teacherName,
          published: false,
        };
      }
      const max = maxScoreForExamType(row.examType);
      const pct = Math.round((row.total / max) * 100);
      const { grade, remark } = gradeForPct(pct);
      return {
        subjectId: subject.id,
        subjectName: subject.name,
        teacherName: subject.teacherName,
        published: true,
        examType: row.examType,
        ca: row.ca,
        exam: row.exam,
        total: row.total,
        max,
        pct,
        grade,
        remark,
      };
    });

    const standings = classStandings(student.classCode, academic.id, null);
    const mine = rankOf(standings, student.id);
    const publishedCourses = courses.filter(c => c.published);
    const best = publishedCourses.length
      ? publishedCourses.reduce((a, b) => (b.pct > a.pct ? b : a))
      : null;
    const worst = publishedCourses.length
      ? publishedCourses.reduce((a, b) => (b.pct < a.pct ? b : a))
      : null;

    return sendJson(res, 200, {
      academic,
      classLabel: student.classLabel,
      courses,
      summary: {
        overallPct: mine ? Math.round(mine.avgPct) : null,
        classPosition: mine ? mine.position : null,
        classSize: mine ? mine.classSize : null,
        bestSubject: best ? best.subjectName : null,
        needsAttention: worst ? worst.subjectName : null,
        subjectsPassed: publishedCourses.filter(c => c.total >= c.max * 0.4).length,
        subjectsPublished: publishedCourses.length,
        subjectsTotal: courses.length,
      },
    });
  }

  // ── CBT online or at school ──────────────────────────────────────────
  // "Allow CBT exams online" (Offline CBT (LAN) page, super admins): off by default,
  // so a paper set to Live online by mistake still can't be written at home. Exam
  // servers always run exams, whatever it says.
  if (url.pathname === '/api/admin/cbt/online-setting') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const canChange = ['owner', 'super'].includes(adminLevel(user));
    if (req.method === 'GET') return sendJson(res, 200, { allowed: cbtOnlineAllowed(), canChange, changedAt: valueFromMeta('cbt_online_changed_at', ''), changedBy: valueFromMeta('cbt_online_changed_by', '') });
    if (req.method === 'PUT') {
      if (!canChange) return sendJson(res, 403, { error: 'Only a super admin can change where exams are written' });
      const allowed = !!(await readJson(req)).allowed;
      setMeta('cbt_online_allowed', allowed ? '1' : '');
      setMeta('cbt_online_changed_at', new Date().toISOString());
      setMeta('cbt_online_changed_by', user.name || user.id);
      security.audit(req, user, allowed ? 'Allowed CBT exams online' : 'Stopped CBT exams online');
      return sendJson(res, 200, { ok: true, allowed });
    }
  }

  // ── STUDENT: CBT (take scheduled computer-based tests) ──────────────
  // Only Multiple Choice questions are ever served here — Fill-in-the-Gap
  // and Theory questions exist in the bank for paper-based use but have no
  // auto-grading path, so they're excluded from the online exam entirely.
  if (req.method === 'GET' && url.pathname === '/api/student/cbt/exams') {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });

    const rows = all(`
      SELECT ss.id, ss.duration_minutes AS durationMinutes, ss.exam_date AS examDate,
             ss.exam_time AS examTime, ss.status,
             sub.id AS subjectId, sub.name AS subjectName,
             sc.title AS scheduleTitle, sc.session_label AS sessionLabel, sc.term_label AS termLabel,
             (SELECT COUNT(*) FROM cbt_questions q WHERE ${paperQuestionSql()}) AS questionCount,
             (SELECT COALESCE(SUM(q.marks), 0) FROM cbt_questions q WHERE ${paperQuestionSql()}) AS paperMarks,
             a.id AS attemptId, a.started_at AS startedAt, a.submitted_at AS submittedAt,
             sc2.score, sc2.total_marks AS totalMarks
      FROM cbt_schedule_subjects ss
      JOIN subjects sub ON sub.id = ss.subject_id
      JOIN cbt_schedules sc ON sc.id = ss.schedule_id
      LEFT JOIN cbt_attempts a ON a.schedule_subject_id = ss.id AND a.student_id = ?
      LEFT JOIN cbt_scores sc2 ON sc2.schedule_subject_id = ss.id AND sc2.student_id = ?
      WHERE ss.class_code = ? AND ss.mode = 'Computer Based' AND ss.visible_to_students = 1
      ORDER BY ss.id DESC
    `, student.id, student.id, student.classCode);

    // Admin "Instruction Sets" that apply to this pupil: for their class (or
    // all classes) and for this subject (or all subjects).
    const instructionSets = all(
      `SELECT title, instructions, subject_id AS subjectId FROM cbt_instruction_sets
       WHERE class_code IS NULL OR class_code = ? ORDER BY id`,
      student.classCode
    );
    const exams = rows.map(row => ({
      id: row.id,
      instructions: instructionSets
        .filter(set => set.subjectId == null || set.subjectId === row.subjectId)
        .map(set => ({ title: set.title, text: set.instructions })),
      paperMarks: row.paperMarks,
      subjectName: row.subjectName,
      scheduleTitle: row.scheduleTitle,
      sessionLabel: row.sessionLabel,
      termLabel: row.termLabel,
      durationMinutes: row.durationMinutes,
      examDate: row.examDate,
      examTime: row.examTime,
      status: row.status,
      questionCount: row.questionCount,
      attemptStatus: row.submittedAt ? 'submitted' : row.startedAt ? 'in_progress' : 'not_started',
      score: row.submittedAt ? row.score : null,
      totalMarks: row.submittedAt ? row.totalMarks : null,
    }));
    return sendJson(res, 200, { student: { id: student.id, name: student.name, classLabel: student.classLabel }, exams, onlineAllowed: cbtOnlineAllowed() });
  }

  const cbtStartMatch = url.pathname.match(/^\/api\/student\/cbt\/exams\/(\d+)\/start$/);
  if (req.method === 'POST' && cbtStartMatch) {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });
    const scheduleSubjectId = Number(cbtStartMatch[1]);
    const ss = one(
      `SELECT id, class_code AS classCode, subject_id AS subjectId, duration_minutes AS durationMinutes, status
       FROM cbt_schedule_subjects WHERE id = ? AND mode = 'Computer Based' AND visible_to_students = 1`,
      scheduleSubjectId
    );
    if (!ss || ss.classCode !== student.classCode) return sendJson(res, 404, { error: 'Exam not found' });

    let attempt = one('SELECT id, started_at AS startedAt, submitted_at AS submittedAt FROM cbt_attempts WHERE schedule_subject_id = ? AND student_id = ?', scheduleSubjectId, student.id);
    if (attempt?.submittedAt) return sendJson(res, 409, { error: 'You have already submitted this exam' });
    if (!attempt) {
      // online exams switched off: no new paper starts here (one already started can finish)
      if (!cbtOnlineAllowed()) return sendJson(res, 403, { error: CBT_AT_SCHOOL, atSchool: true });
      if (ss.status !== 'live') return sendJson(res, 400, { error: 'This exam is not currently open' });
      const inserted = run(
        'INSERT INTO cbt_attempts (schedule_subject_id, student_id, started_at) VALUES (?, ?, ?)',
        scheduleSubjectId, student.id, new Date().toISOString()
      );
      attempt = { id: Number(inserted.lastInsertRowid), startedAt: new Date().toISOString(), submittedAt: null };
    }

    const questions = paperQuestionRows(scheduleSubjectId).map(q => {
      let options = [];
      try { options = q.options ? JSON.parse(q.options) : []; } catch { options = []; }
      return { id: q.id, questionText: q.questionText, marks: q.marks, options: options.map(o => o.text) };
    });
    const answers = all('SELECT question_id AS questionId, selected_option AS selectedOption FROM cbt_attempt_answers WHERE attempt_id = ?', attempt.id);
    const deadline = new Date(new Date(attempt.startedAt).getTime() + ss.durationMinutes * 60000).toISOString();

    return sendJson(res, 200, {
      attemptId: attempt.id,
      startedAt: attempt.startedAt,
      durationMinutes: ss.durationMinutes,
      deadline,
      serverTime: new Date().toISOString(), // the exam is timed by this clock, not the device's
      questions,
      answers,
    });
  }

  const cbtAnswerMatch = url.pathname.match(/^\/api\/student\/cbt\/exams\/(\d+)\/answer$/);
  if (req.method === 'POST' && cbtAnswerMatch) {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });
    const scheduleSubjectId = Number(cbtAnswerMatch[1]);
    const body = await readJson(req);
    const questionId = Number(body.questionId);
    const selectedOption = body.selectedOption === null || body.selectedOption === undefined ? null : Number(body.selectedOption);

    const ss = one('SELECT duration_minutes AS durationMinutes FROM cbt_schedule_subjects WHERE id = ?', scheduleSubjectId);
    if (!ss) return sendJson(res, 404, { error: 'Exam not found' });
    const attempt = one('SELECT id, started_at AS startedAt, submitted_at AS submittedAt FROM cbt_attempts WHERE schedule_subject_id = ? AND student_id = ?', scheduleSubjectId, student.id);
    if (!attempt) return sendJson(res, 400, { error: 'Start the exam before answering' });
    if (attempt.submittedAt) return sendJson(res, 409, { error: 'This exam has already been submitted' });
    const deadline = new Date(attempt.startedAt).getTime() + ss.durationMinutes * 60000;
    // answers picked before time ran out may arrive a little late after a network blip
    if (Date.now() > deadline + 120000) return sendJson(res, 410, { error: 'Time is up for this exam' });
    if (!one('SELECT id FROM cbt_questions WHERE id = ?', questionId)) {
      return sendJson(res, 400, { error: 'Question not found' });
    }
    try {
      await saveAnswer(attempt.id, questionId, selectedOption);
    } catch (err) {
      if (err.submitted) return sendJson(res, 409, { error: 'This exam has already been submitted' });
      throw err;
    }
    return sendJson(res, 200, { ok: true });
  }

  const cbtSubmitMatch = url.pathname.match(/^\/api\/student\/cbt\/exams\/(\d+)\/submit$/);
  if (req.method === 'POST' && cbtSubmitMatch) {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });
    const scheduleSubjectId = Number(cbtSubmitMatch[1]);
    const ss = one('SELECT class_code AS classCode, subject_id AS subjectId FROM cbt_schedule_subjects WHERE id = ?', scheduleSubjectId);
    if (!ss) return sendJson(res, 404, { error: 'Exam not found' });
    const attempt = one('SELECT id, submitted_at AS submittedAt FROM cbt_attempts WHERE schedule_subject_id = ? AND student_id = ?', scheduleSubjectId, student.id);
    if (!attempt) return sendJson(res, 400, { error: 'You have not started this exam' });
    if (attempt.submittedAt) return sendJson(res, 409, { error: 'This exam has already been submitted' });

    const result = markCbtAttempt(scheduleSubjectId, student.id, attempt.id, student.id);
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (req.method === 'GET' && url.pathname === '/api/student/results') {
    const user = requireUser(req, res, 'student');
    if (!user) return;
    const examType = cleanText(url.searchParams.get('examType') || 'Mid-Term Exam');
    if (!validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Valid examType is required' });
    }
    const student = studentRecord(user.id);
    if (!student) return sendJson(res, 404, { error: 'Student record not found' });
    const academic = activeAcademic();

    if (!isResultPublished(student.id, student.classCode, examType, academic.id)) {
      return sendJson(res, 200, { published: false, examType, academic });
    }

    const pub = one(
      `SELECT published_at AS publishedAtIso FROM report_publications
       WHERE student_id = ? AND class_code = ? AND exam_type = ? AND academic_id = ?`,
      student.id, student.classCode, examType, academic.id
    );
    const max = maxScoreForExamType(examType);
    const rawRows = classReportRows(student.classCode, examType, student.id);
    const rows = rawRows.map(row => {
      if (row.isAbsent) {
        return {
          subjectName: row.subjectName,
          teacherName: row.teacherName,
          ca: null,
          exam: null,
          total: null,
          max,
          pct: null,
          grade: 'ABS',
          remark: 'Absent',
          isAbsent: true,
        };
      }
      const pct = Math.round((row.total / max) * 100);
      const { grade, remark } = gradeForPct(pct);
      return {
        subjectName: row.subjectName,
        teacherName: row.teacherName,
        ca: row.ca,
        exam: row.exam,
        total: row.total,
        max,
        pct,
        grade,
        remark,
        isAbsent: false,
      };
    });
    const countedRows = rows.filter(r => !r.isAbsent);
    const totalScore = countedRows.reduce((sum, r) => sum + r.total, 0);
    const totalMax = countedRows.length * max;
    const avgPct = countedRows.length ? Math.round((totalScore / totalMax) * 100) : 0;
    const overall = gradeForPct(avgPct);
    const highest = countedRows.length ? countedRows.reduce((a, b) => (b.pct > a.pct ? b : a)) : null;

    const standings = classStandings(student.classCode, academic.id, examType);
    const mine = rankOf(standings, student.id);

    return sendJson(res, 200, {
      published: true,
      examType,
      academic,
      publishedAt: formatSavedAt(pub.publishedAtIso),
      rows,
      totals: { score: totalScore, max: totalMax, pct: avgPct, grade: overall.grade, remark: overall.remark },
      classPosition: mine ? mine.position : null,
      classSize: mine ? mine.classSize : null,
      highestSubject: highest ? { subjectName: highest.subjectName, total: highest.total } : null,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/result-setup') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const payload = adminSetupPayload();
    return sendJson(res, 200, financeAccess.isFinanceUser(user) ? financeAccess.trimSetupForFinance(payload) : payload);
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/skills') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType') || 'Mid-Term Exam');
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    return sendJson(res, 200, {
      ratings: skillRatingsForClass(classCode, examType),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/skills') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType || 'Mid-Term Exam');
    const studentId = cleanText(body.studentId).toUpperCase();
    if (!classCode || !validateExamType(examType) || !studentId) {
      return sendJson(res, 400, { error: 'Student, class, and exam type are required' });
    }
    const student = one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, classCode);
    if (!student) return sendJson(res, 400, { error: `Student ${studentId} is not in ${classCode}` });

    let values;
    try {
      values = SKILL_COLUMNS.map(([key, , label]) => {
        const group = AFFECTIVE_SKILLS.some(([skillKey]) => skillKey === key) ? body.affective : body.psychomotor;
        return normalizeSkillRating(group?.[key], label);
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    const academic = activeAcademic();
    const updatedAt = new Date().toISOString();
    const columnNames = SKILL_COLUMNS.map(([, column]) => column);
    const updateSql = columnNames.map(column => `${column} = excluded.${column}`).join(', ');
    run(
      `INSERT INTO student_skill_ratings
        (academic_id, student_id, class_code, exam_type, rated_by, updated_at, ${columnNames.join(', ')})
       VALUES (?, ?, ?, ?, ?, ?, ${columnNames.map(() => '?').join(', ')})
       ON CONFLICT(academic_id, student_id, class_code, exam_type) DO UPDATE SET
         rated_by = excluded.rated_by,
         updated_at = excluded.updated_at,
         ${updateSql}`,
      academic.id,
      studentId,
      classCode,
      examType,
      user.id,
      updatedAt,
      ...values
    );
    const row = one(
      `SELECT * FROM student_skill_ratings
       WHERE academic_id = ? AND student_id = ? AND class_code = ? AND exam_type = ?`,
      academic.id,
      studentId,
      classCode,
      examType
    );
    return sendJson(res, 200, { ok: true, rating: publicSkillRating(row) });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/gradebook') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    const gradebook = adminGradebook(classCode, examType);
    if (!gradebook) return sendJson(res, 400, { error: 'No active academic term' });
    return sendJson(res, 200, { gradebook });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/gradebook/scores') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    const incoming = Array.isArray(body.entries) ? body.entries : [];
    if (!classCode || !validateExamType(examType) || !incoming.length) {
      return sendJson(res, 400, { error: 'Class, exam type, and score entries are required' });
    }
    const academic = activeAcademic();
    if (!academic) return sendJson(res, 400, { error: 'No active academic term' });
    const published = one(
      `SELECT id FROM report_publications
       WHERE academic_id = ? AND class_code = ? AND exam_type = ? LIMIT 1`,
      academic.id, classCode, examType
    );
    if (published) return sendJson(res, 409, { error: 'Unpublish this result before editing student scores' });

    const batches = all(
      `SELECT id, subject_id AS subjectId
       FROM result_batches
       WHERE academic_id = ? AND class_code = ? AND exam_type = ?`,
      academic.id, classCode, examType
    );
    const batchMap = new Map(batches.map(batch => [Number(batch.id), batch]));
    const subjectIds = new Set(all('SELECT id FROM subjects').map(row => row.id));
    const studentIds = new Set(all('SELECT id FROM students WHERE class_code = ?', classCode).map(row => row.id));
    const caMax = examType === 'Final Exam' ? 30 : 40;
    const examMax = 70;
    const cleanScore = (value, fieldName, max) => {
      if (value === null || value === undefined || value === '') return null;
      return normalizeScore(value, fieldName, max);
    };
    const cleaned = [];
    try {
      incoming.forEach(entry => {
        const batchId = Number(entry.batchId) || null;
        const subjectId = Number(entry.subjectId) || null;
        const studentId = cleanText(entry.studentId).toUpperCase();
        if (batchId ? !batchMap.get(batchId) : !subjectIds.has(subjectId)) {
          throw new Error('One or more score rows do not belong to this class and exam');
        }
        if (!studentIds.has(studentId)) throw new Error(`Student ${studentId} is not in this class`);
        const ca = cleanScore(entry.ca, 'CA score', caMax);
        const exam = examType === 'Final Exam' ? cleanScore(entry.exam, 'Exam score', examMax) : null;
        const total = ca === null || (examType === 'Final Exam' && exam === null)
          ? null
          : ca + (examType === 'Final Exam' ? exam : 0);
        cleaned.push({ batchId, subjectId, studentId, ca, exam, total });
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    db.exec('BEGIN');
    try {
      cleaned.forEach(entry => {
        if (!entry.batchId) entry.batchId = batchForAdminEntry(academic, classCode, entry.subjectId, examType, user.id);
      });
      cleaned.forEach(entry => run(
        `INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(batch_id, student_id) DO UPDATE SET
           ca_score = excluded.ca_score,
           exam_score = excluded.exam_score,
           total_score = excluded.total_score`,
        entry.batchId, entry.studentId, entry.ca, entry.exam, entry.total
      ));
      run(
        `UPDATE result_batches
         SET saved_at = ?, vetted_at = NULL, vetted_by = NULL
         WHERE academic_id = ? AND class_code = ? AND exam_type = ?`,
        new Date().toISOString(), academic.id, classCode, examType
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true, gradebook: adminGradebook(classCode, examType) });
  }

  // Toggle a student's Absent / Excluded flag for one subject batch. Absent
  // means they missed this exam (score locked, shown as "ABS", left out of
  // class average and ranking). Excluded means they don't take this subject
  // at all (removed from this subject's gradebook rows and report card).
  // The two are mutually exclusive — setting one clears the other.
  if (req.method === 'PUT' && url.pathname === '/api/admin/gradebook/entries/flag') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    let batchId = Number(body.batchId);
    const studentId = cleanText(body.studentId).toUpperCase();
    const field = cleanText(body.field);
    const value = !!body.value;
    if (!studentId || !['absent', 'excluded'].includes(field)) {
      return sendJson(res, 400, { error: 'Student and a valid field are required' });
    }
    // A subject with no scores yet: start its batch (as entering a first score does)
    if (!batchId) {
      const classCode = cleanText(body.classCode).toUpperCase();
      const examType = cleanText(body.examType);
      const subjectId = Number(body.subjectId);
      const current = activeAcademic();
      if (!current || !classCode || !validateExamType(examType) || !one('SELECT id FROM subjects WHERE id = ?', subjectId)) {
        return sendJson(res, 400, { error: 'Class, exam and subject are required' });
      }
      if (resultIsPublished(classCode, examType)) return sendJson(res, 409, { error: 'Unpublish this result before editing student scores' });
      if (!one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, classCode)) {
        return sendJson(res, 400, { error: 'Student is not in this class' });
      }
      batchId = batchForAdminEntry(current, classCode, subjectId, examType, user.id);
    }
    const batch = one(
      'SELECT class_code AS classCode, exam_type AS examType, academic_id AS academicId FROM result_batches WHERE id = ?',
      batchId
    );
    if (!batch) return sendJson(res, 404, { error: 'Result batch not found' });
    const academic = activeAcademic();
    if (!academic || academic.id !== batch.academicId) {
      return sendJson(res, 400, { error: 'This batch is not part of the active academic term' });
    }
    const published = one(
      `SELECT id FROM report_publications WHERE academic_id = ? AND class_code = ? AND exam_type = ? LIMIT 1`,
      academic.id, batch.classCode, batch.examType
    );
    if (published) return sendJson(res, 409, { error: 'Unpublish this result before editing student scores' });
    if (!one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, batch.classCode)) {
      return sendJson(res, 400, { error: 'Student is not in this class' });
    }

    const column = field === 'absent' ? 'is_absent' : 'is_excluded';
    const otherColumn = field === 'absent' ? 'is_excluded' : 'is_absent';
    const existing = one('SELECT id FROM result_entries WHERE batch_id = ? AND student_id = ?', batchId, studentId);
    if (existing) {
      run(
        `UPDATE result_entries SET ${column} = ?, ${otherColumn} = CASE WHEN ? THEN 0 ELSE ${otherColumn} END WHERE id = ?`,
        value ? 1 : 0, value ? 1 : 0, existing.id
      );
    } else {
      run(
        `INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score, ${column})
         VALUES (?, ?, 0, NULL, 0, ?)`,
        batchId, studentId, value ? 1 : 0
      );
    }
    run('UPDATE result_batches SET vetted_at = NULL, vetted_by = NULL WHERE id = ?', batchId);
    return sendJson(res, 200, { ok: true, gradebook: adminGradebook(batch.classCode, batch.examType) });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/reports/publish') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    const requestedIds = Array.isArray(body.studentIds) ? body.studentIds.map(id => cleanText(id).toUpperCase()).filter(Boolean) : [];
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    const batches = classBatches(classCode, examType);
    if (!batches.length) {
      return sendJson(res, 400, { error: 'No teacher results have been submitted for that class and exam' });
    }
    const students = all(
      `SELECT id, name, parent_email AS parentEmail
       FROM students
       WHERE class_code = ?
       ${requestedIds.length ? `AND id IN (${requestedIds.map(() => '?').join(',')})` : ''}
       ORDER BY name`,
      classCode,
      ...requestedIds
    );
    if (!students.length) return sendJson(res, 400, { error: 'No students found to publish' });

    const academic = activeAcademic();
    const published = [];
    const skipped = [];
    for (const student of students) {
      if (!classReportRows(classCode, examType, student.id).length) {
        skipped.push({ studentId: student.id, studentName: student.name, reason: 'No results recorded for this exam' });
        continue;
      }
      let pdfBytes;
      try {
        pdfBytes = await generateReportPdf({ studentId: student.id, classCode, examType });
      } catch (err) {
        skipped.push({ studentId: student.id, studentName: student.name, reason: err.message });
        continue;
      }
      const safeName = `${student.id}-${examType}`.replace(/[^a-z0-9-]+/gi, '_');
      const fileName = `${safeName}-${Date.now()}.pdf`;
      const pdfPath = path.join(REPORT_DIR, fileName);
      fs.writeFileSync(pdfPath, pdfBytes);

      const mail = student.parentEmail
        ? await sendParentEmail({ to: student.parentEmail, studentName: student.name, pdfPath })
        : { status: 'missing_parent_email', error: 'Parent email is not set' };
      const inserted = run(
        `INSERT INTO report_publications
          (academic_id, student_id, class_code, exam_type, pdf_path, parent_email, email_status, email_error, published_by, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        academic.id,
        student.id,
        classCode,
        examType,
        path.relative(DATA_DIR, pdfPath).replace(/\\/g, '/'),
        student.parentEmail || '',
        mail.status,
        mail.error || '',
        user.id,
        new Date().toISOString()
      );
      published.push({
        id: Number(inserted.lastInsertRowid),
        studentId: student.id,
        studentName: student.name,
        emailStatus: mail.status,
        emailError: mail.error || '',
      });
    }
    if (!published.length) {
      return sendJson(res, 400, { error: `No reports could be published — ${skipped.length} student${skipped.length === 1 ? '' : 's'} had no recorded results for ${examType}` });
    }
    return sendJson(res, 200, { ok: true, published, skipped, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/reports/unpublish') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    const academic = activeAcademic();
    const rows = all(
      'SELECT id, pdf_path AS pdfPath FROM report_publications WHERE academic_id = ? AND class_code = ? AND exam_type = ?',
      academic.id, classCode, examType
    );
    rows.forEach(row => {
      const abs = absoluteAssetPath(row.pdfPath);
      if (abs && fs.existsSync(abs)) {
        try { fs.unlinkSync(abs); } catch (err) {}
      }
    });
    run('DELETE FROM report_publications WHERE academic_id = ? AND class_code = ? AND exam_type = ?', academic.id, classCode, examType);
    return sendJson(res, 200, { ok: true, unpublishedCount: rows.length, setup: adminSetupPayload() });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/reports/preview') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const studentId = cleanText(url.searchParams.get('studentId')).toUpperCase();
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    if (!studentId || !classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Student, class, and exam type are required' });
    }
    const student = one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, classCode);
    if (!student) return sendJson(res, 404, { error: 'Student not found in this class' });
    let pdfBytes;
    try {
      pdfBytes = await generateReportPdf({ studentId, classCode, examType });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Could not generate report preview' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${studentId}-${examType.replace(/[^a-z0-9]+/gi, '_')}-preview.pdf"`,
      'Content-Length': pdfBytes.length,
    });
    return res.end(pdfBytes);
  }

  // Class Result Checker → "Send to Email": generates the pupil's report and
  // emails it to the parent on file, or to any address the admin types in.
  if (req.method === 'POST' && url.pathname === '/api/admin/reports/email') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const studentId = cleanText(body.studentId).toUpperCase();
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    if (!studentId || !classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Student, class, and exam type are required' });
    }
    const student = one('SELECT id, name, parent_email AS parentEmail FROM students WHERE id = ? AND class_code = ?', studentId, classCode);
    if (!student) return sendJson(res, 404, { error: 'Student not found in this class' });
    const to = cleanText(body.to || student.parentEmail).toLowerCase();
    if (!to) return sendJson(res, 400, { error: 'No parent email on file for this pupil' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return sendJson(res, 400, { error: 'Enter a valid email address' });
    let pdfBytes;
    try {
      pdfBytes = await generateReportPdf({ studentId, classCode, examType });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Could not generate report' });
    }
    const mail = await sendParentEmail({ to, studentName: student.name, pdfBytes });
    if (mail.status !== 'sent') return sendJson(res, 502, { error: mail.error || 'Email could not be sent' });
    return sendJson(res, 200, { ok: true, to });
  }

  // Class Result Checker bulk view: every pupil in the class (with or without
  // scores yet) as on-screen report sheet data.
  if (req.method === 'GET' && url.pathname === '/api/admin/reports/class-sheets') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    const classArmId = Number(url.searchParams.get('classArmId')) || null;
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    if (!activeAcademic()) return sendJson(res, 400, { error: 'No active academic term' });
    return sendJson(res, 200, { sheets: classSheets(classCode, examType, classArmId) });
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/reports/class-sheets') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    const classArmId = Number(url.searchParams.get('classArmId')) || null;
    if (!classCode || !validateExamType(examType)) return sendJson(res, 400, { error: 'Class and exam type are required' });
    if (!isClassTeacherOf(user.id, classCode)) return sendJson(res, 403, { error: 'You are not the class teacher for this class' });
    if (!activeAcademic()) return sendJson(res, 400, { error: 'No active academic term' });
    return sendJson(res, 200, { sheets: classSheets(classCode, examType, classArmId) });
  }

  // Class Result Checker → "Print all Results": every pupil's report in one PDF.
  if (req.method === 'GET' && url.pathname === '/api/admin/reports/class-pdf') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    const classArmId = Number(url.searchParams.get('classArmId')) || null;
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    const pdfBytes = await classResultsPdf(classCode, examType, classArmId);
    if (!pdfBytes) return sendJson(res, 404, { error: 'No results recorded for this class and exam' });
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${classCode}-${examType.replace(/[^a-z0-9]+/gi, '_')}-results.pdf"`,
      'Content-Length': pdfBytes.length,
    });
    return res.end(pdfBytes);
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/reports/class-pdf') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    const classArmId = Number(url.searchParams.get('classArmId')) || null;
    if (!classCode || !validateExamType(examType)) return sendJson(res, 400, { error: 'Class and exam type are required' });
    if (!isClassTeacherOf(user.id, classCode)) return sendJson(res, 403, { error: 'You are not the class teacher for this class' });
    const pdfBytes = await classResultsPdf(classCode, examType, classArmId);
    if (!pdfBytes) return sendJson(res, 404, { error: 'No results recorded for this class and exam' });
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${classCode}-${examType.replace(/[^a-z0-9]+/gi, '_')}-results.pdf"`,
      'Content-Length': pdfBytes.length,
    });
    return res.end(pdfBytes);
  }

  // Grading scale + comments bank, read-only, for the class teacher's
  // Review Results and Class Comments pages.
  if (req.method === 'GET' && url.pathname === '/api/teacher/grade-scale') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    return sendJson(res, 200, { gradeScale });
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/comment-bank') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    return sendJson(res, 200, {
      comments: all('SELECT id, min_score AS min, max_score AS max, comment AS text FROM comment_bank ORDER BY min_score DESC'),
    });
  }

  // Class Comments page: save many pupils' class-teacher comments at once.
  if (req.method === 'POST' && url.pathname === '/api/teacher/class-comments') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    const items = Array.isArray(body.comments) ? body.comments : [];
    if (!classCode || !validateExamType(examType)) return sendJson(res, 400, { error: 'Class and exam type are required' });
    if (!isClassTeacherOf(user.id, classCode)) return sendJson(res, 403, { error: 'You are not the class teacher for this class' });
    if (resultIsPublished(classCode, examType)) return sendJson(res, 409, { error: RESULT_LOCKED_MESSAGE });
    if (!items.length) return sendJson(res, 400, { error: 'No comments to save' });
    const academic = activeAcademic();
    if (!academic) return sendJson(res, 400, { error: 'No active academic term' });
    const updatedAt = new Date().toISOString();
    db.exec('BEGIN');
    try {
      for (const item of items) {
        const studentId = cleanText(item.studentId).toUpperCase();
        if (!one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, classCode)) {
          throw new Error(`Student ${studentId} is not in ${classCode}`);
        }
        const comment = cleanText(item.comment).slice(0, 500);
        run(
          `INSERT INTO report_comments (academic_id, student_id, class_code, exam_type, teacher_comment, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(academic_id, student_id, class_code, exam_type) DO UPDATE SET
             teacher_comment = excluded.teacher_comment, updated_at = excluded.updated_at`,
          academic.id, studentId, classCode, examType, comment || null, updatedAt
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      return sendJson(res, 400, { error: err.message });
    }
    return sendJson(res, 200, { ok: true, saved: items.length, updatedAt: formatSavedAt(updatedAt) });
  }

  // Same preview as the admin route above, but scoped to a teacher who is
  // registered as the CLASS TEACHER for this class — not just any teacher
  // with a subject in it, since this is the full multi-subject report.
  if (req.method === 'GET' && url.pathname === '/api/teacher/reports/preview') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const studentId = cleanText(url.searchParams.get('studentId')).toUpperCase();
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    if (!studentId || !classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Student, class, and exam type are required' });
    }
    const isClassTeacher = one(
      `SELECT id FROM teacher_assignments WHERE teacher_id = ? AND class_code = ? AND teacher_type = 'class_teacher' LIMIT 1`,
      user.id, classCode
    );
    if (!isClassTeacher) return sendJson(res, 403, { error: 'You are not the class teacher for this class' });
    const student = one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, classCode);
    if (!student) return sendJson(res, 404, { error: 'Student not found in this class' });
    let pdfBytes;
    try {
      pdfBytes = await generateReportPdf({ studentId, classCode, examType });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || 'Could not generate report preview' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="${studentId}-${examType.replace(/[^a-z0-9]+/gi, '_')}-preview.pdf"`,
      'Content-Length': pdfBytes.length,
    });
    return res.end(pdfBytes);
  }

  // ── TEACHER: CBT QUESTION AUTHORING ─────────────────────────────────
  // A teacher may add/edit/delete any multiple-choice CBT question (whoever
  // added it) for a class+subject they're assigned to (class_teacher or subject_teacher —
  // either grants access). Questions go live immediately (no vetting step).
  if (req.method === 'GET' && url.pathname === '/api/teacher/cbt/context') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    // requireUser returns the database row from sessionUser, which uses the
    // snake_case users.teacher_type column rather than publicUser's camelCase.
    const rows = user.teacher_type === 'class_teacher'
      ? all(
        `SELECT DISTINCT ta.class_code AS classCode, c.label AS classLabel,
                ta.subject_id AS subjectId, s.name AS subjectName,
                ta.teacher_type AS teacherType
         FROM teacher_assignments ta
         JOIN classes c ON c.code = ta.class_code
         JOIN class_subjects cs ON cs.class_code = ta.class_code AND cs.subject_id = ta.subject_id
         JOIN subjects s ON s.id = cs.subject_id
         WHERE ta.teacher_id = ? AND ta.teacher_type = 'class_teacher'
         ORDER BY c.label, s.name`,
        user.id
      )
      : all(
        `SELECT DISTINCT ta.class_code AS classCode, c.label AS classLabel,
                ta.subject_id AS subjectId, s.name AS subjectName,
                ta.teacher_type AS teacherType
         FROM teacher_assignments ta
         JOIN classes c ON c.code = ta.class_code
         JOIN subjects s ON s.id = ta.subject_id
         WHERE ta.teacher_id = ? AND ta.teacher_type = 'subject_teacher'
         ORDER BY c.label, s.name`,
        user.id
      ).filter(row => !isClassTeacherSubject(row.classCode, row.subjectId));
    return sendJson(res, 200, { context: rows });
  }

  function teacherOwnsCbtContext(teacherId, classCode, subjectId) {
    const teacher = one('SELECT teacher_type AS teacherType FROM users WHERE id = ? AND role = ?', teacherId, 'teacher');
    const assignment = one(
      'SELECT id, teacher_type AS teacherType FROM teacher_assignments WHERE teacher_id = ? AND class_code = ? AND subject_id = ? LIMIT 1',
      teacherId, classCode, subjectId
    );
    return !!teacher && !!assignment && teacher.teacherType === assignment.teacherType &&
      (teacher.teacherType !== 'subject_teacher' || !isClassTeacherSubject(classCode, subjectId));
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/cbt/gradebook') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const subjectId = Number(url.searchParams.get('subjectId'));
    if (!classCode || !subjectId || !teacherOwnsCbtContext(user.id, classCode, subjectId)) {
      return sendJson(res, 403, { error: 'Choose a class and subject assigned to you' });
    }
    const schedules = all(
      `SELECT ss.id AS scheduleSubjectId, ss.class_code AS classCode, ss.subject_id AS subjectId,
              ss.exam_date AS examDate, ss.exam_time AS examTime, ss.mode, ss.status,
              cs.id AS scheduleId, cs.title AS scheduleTitle, cs.session_label AS sessionLabel,
              cs.term_label AS termLabel, cs.for_exam AS forExam,
              COUNT(sc.id) AS scoreCount
       FROM cbt_schedule_subjects ss
       JOIN cbt_schedules cs ON cs.id = ss.schedule_id
       LEFT JOIN cbt_scores sc ON sc.schedule_subject_id = ss.id
       WHERE ss.class_code = ? AND ss.subject_id = ?
       GROUP BY ss.id ORDER BY ss.exam_date DESC, ss.id DESC`,
      classCode, subjectId
    ).map(schedule => ({
      ...schedule,
      scores: all(
        `SELECT cs.student_id AS studentId, st.name AS studentName, cs.score,
                cs.total_marks AS totalMarks, cs.questions_presented AS questionsPresented,
                cs.questions_attempted AS questionsAttempted
         FROM cbt_scores cs JOIN students st ON st.id = cs.student_id
         WHERE cs.schedule_subject_id = ? ORDER BY st.name`,
        schedule.scheduleSubjectId
      ),
    }));
    return sendJson(res, 200, { schedules });
  }

  if (req.method === 'POST' && url.pathname === '/api/teacher/cbt/scores/upload-to-gradebook') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const scheduleSubjectId = Number(body.scheduleSubjectId);
    const examType = cleanText(body.examType);
    if (!scheduleSubjectId || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Scheduled CBT subject and exam type are required' });
    }
    const subjectRow = one(
      'SELECT class_code AS classCode, subject_id AS subjectId FROM cbt_schedule_subjects WHERE id = ?',
      scheduleSubjectId
    );
    if (!subjectRow || !teacherOwnsCbtContext(user.id, subjectRow.classCode, subjectRow.subjectId)) {
      return sendJson(res, 403, { error: 'You are not assigned to this CBT class and subject' });
    }
    if (resultIsPublished(subjectRow.classCode, examType)) {
      return sendJson(res, 409, { error: 'These results are published. Ask the admin to unpublish them before uploading CBT scores.' });
    }
    const assignment = one(
      'SELECT id FROM teacher_assignments WHERE teacher_id = ? AND class_code = ? AND subject_id = ?',
      user.id, subjectRow.classCode, subjectRow.subjectId
    );
    const division = one(
      'SELECT max_mark AS maxMark FROM score_divisions WHERE class_code = ? AND exam_type = ? AND enabled = 1 ORDER BY sort_order LIMIT 1',
      subjectRow.classCode, examType
    );
    const targetMax = division?.maxMark || 100;
    const academic = activeAcademic();
    if (!academic) return sendJson(res, 400, { error: 'No active academic session/term is set' });
    const scores = all(
      'SELECT student_id AS studentId, score, total_marks AS totalMarks FROM cbt_scores WHERE schedule_subject_id = ?',
      scheduleSubjectId
    );
    if (!scores.length) return sendJson(res, 400, { error: 'No CBT scores recorded yet for this subject' });

    db.exec('BEGIN');
    try {
      let batch = one(
        'SELECT id FROM result_batches WHERE academic_id = ? AND assignment_id = ? AND exam_type = ?',
        academic.id, assignment.id, examType
      );
      if (!batch) {
        const inserted = run(
          `INSERT INTO result_batches (academic_id, assignment_id, teacher_id, class_code, subject_id, exam_type, saved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          academic.id, assignment.id, user.id, subjectRow.classCode, subjectRow.subjectId, examType, new Date().toISOString()
        );
        batch = { id: inserted.lastInsertRowid };
      }
      const upsert = db.prepare(`
        INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score)
        VALUES (?, ?, 0, ?, ?)
        ON CONFLICT(batch_id, student_id) DO UPDATE SET
          exam_score = excluded.exam_score,
          total_score = ca_score + excluded.exam_score
      `);
      scores.forEach(score => {
        const rescaled = Math.round((score.score / score.totalMarks) * targetMax);
        upsert.run(batch.id, score.studentId, rescaled, rescaled);
      });
      db.exec('COMMIT');
      return sendJson(res, 200, { ok: true, uploaded: scores.length, batchId: batch.id });
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/teacher/cbt/questions') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const subjectId = Number(url.searchParams.get('subjectId'));
    if (!classCode || !subjectId) return sendJson(res, 400, { error: 'Class and subject are required' });
    if (!teacherOwnsCbtContext(user.id, classCode, subjectId)) {
      return sendJson(res, 403, { error: 'You are not assigned to this class/subject' });
    }
    const filter = bankFilterSql(url.searchParams);
    const rows = all(
      `SELECT q.id, q.question_text AS questionText, q.marks, q.options, q.archived,
              q.session_label AS sessionLabel, q.term_label AS termLabel, q.exam_type AS examType,
              q.created_by AS createdBy, u.name AS createdByName, q.created_at AS createdAt
       FROM cbt_questions q
       LEFT JOIN users u ON u.id = q.created_by
       WHERE q.class_code = ? AND q.subject_id = ? AND q.question_type = 'Multiple Choice Question'${filter.sql}
       ORDER BY q.created_at DESC`,
      classCode, subjectId, ...filter.args
    ).map(r => ({
      ...r,
      options: (() => { try { return r.options ? JSON.parse(r.options) : []; } catch { return []; } })(),
      isMine: r.createdBy === user.id,
    }));
    return sendJson(res, 200, { questions: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/teacher/cbt/questions') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const subjectId = Number(body.subjectId);
    const questionText = cleanText(body.questionText);
    const marks = Number(body.marks) || 1;
    const options = Array.isArray(body.options)
      ? body.options.map(o => ({ text: cleanText(o.text), correct: !!o.correct })).filter(o => o.text)
      : [];
    if (!classCode || !subjectId || !questionText) {
      return sendJson(res, 400, { error: 'Class, subject, and question text are required' });
    }
    if (!teacherOwnsCbtContext(user.id, classCode, subjectId)) {
      return sendJson(res, 403, { error: 'You are not assigned to this class/subject' });
    }
    if (!options.length || options.length > 6) {
      return sendJson(res, 400, { error: 'Add 1 to 6 answer options' });
    }
    if (!options.some(o => o.correct)) {
      return sendJson(res, 400, { error: 'Mark one option as the correct answer' });
    }
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    run(
      `INSERT INTO cbt_questions (class_code, subject_id, question_type, question_text, marks, options, vetted, created_by, created_at, session_label, term_label, exam_type)
       VALUES (?, ?, 'Multiple Choice Question', ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      classCode, subjectId, questionText, marks, JSON.stringify(options), user.id, new Date().toISOString(),
      bank.sessionLabel, bank.termLabel, bank.examType
    );
    return sendJson(res, 200, { ok: true });
  }

  // "Add Many Questions": save a whole pasted/uploaded paper at once. All or
  // nothing — any invalid question rejects the batch with its number.
  if (req.method === 'POST' && url.pathname === '/api/teacher/cbt/questions/bulk') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const subjectId = Number(body.subjectId);
    const questions = Array.isArray(body.questions) ? body.questions : [];
    if (!classCode || !subjectId) return sendJson(res, 400, { error: 'Class and subject are required' });
    if (!teacherOwnsCbtContext(user.id, classCode, subjectId)) {
      return sendJson(res, 403, { error: 'You are not assigned to this class/subject' });
    }
    if (!questions.length) return sendJson(res, 400, { error: 'No questions to add' });
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    if (questions.length > 200) return sendJson(res, 400, { error: 'Add at most 200 questions at a time' });
    const cleaned = [];
    for (const [i, q] of questions.entries()) {
      const questionText = cleanText(q.questionText);
      const marks = Math.max(1, Math.min(100, Number(q.marks) || 1));
      const options = Array.isArray(q.options)
        ? q.options.map(o => ({ text: cleanText(o.text), correct: !!o.correct })).filter(o => o.text)
        : [];
      const problem = !questionText ? 'has no question text'
        : options.length < 2 || options.length > 6 ? 'needs 2 to 6 answer options'
        : options.filter(o => o.correct).length !== 1 ? 'needs exactly one correct answer'
        : '';
      if (problem) return sendJson(res, 400, { error: `Question ${i + 1} ${problem}` });
      cleaned.push({ questionText, marks, options });
    }
    const now = new Date().toISOString();
    db.exec('BEGIN');
    try {
      cleaned.forEach(q => run(
        `INSERT INTO cbt_questions (class_code, subject_id, question_type, question_text, marks, options, vetted, created_by, created_at, session_label, term_label, exam_type)
         VALUES (?, ?, 'Multiple Choice Question', ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        classCode, subjectId, q.questionText, q.marks, JSON.stringify(q.options), user.id, now,
        bank.sessionLabel, bank.termLabel, bank.examType
      ));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true, added: cleaned.length });
  }

  // Pull questions into another bank of the same class and subject (copies; originals stay)
  if (req.method === 'POST' && url.pathname === '/api/teacher/cbt/questions/copy') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number).filter(Number.isFinite))] : [];
    if (!ids.length) return sendJson(res, 400, { error: 'Select at least one question' });
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    const questions = all(`SELECT * FROM cbt_questions WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
    if (questions.some(q => !teacherOwnsCbtContext(user.id, q.class_code, q.subject_id))) {
      return sendJson(res, 403, { error: 'You can only copy questions for your own classes and subjects' });
    }
    return sendJson(res, 200, { ok: true, ...copyQuestionsToBank(questions, bank, user.id) });
  }

  // Word (.docx) upload for "Add Many Questions": returns the document's text,
  // one paragraph per line, for the teacher to review before saving.
  if (req.method === 'POST' && url.pathname === '/api/teacher/cbt/extract-text') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const body = await readJson(req);
    const match = cleanText(body.fileDataUrl).match(/^data:[^;]*;base64,(.+)$/);
    if (!match) return sendJson(res, 400, { error: 'Upload a Word (.docx) file' });
    let xml;
    try {
      xml = readZipEntries(Buffer.from(match[1], 'base64'), ['word/document.xml']).get('word/document.xml')?.toString('utf8');
    } catch (err) {
      return sendJson(res, 400, { error: 'Could not read this file — save it as a Word (.docx) document and try again' });
    }
    if (!xml) return sendJson(res, 400, { error: 'This does not look like a Word (.docx) document' });
    const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    // <w:p/> is an empty paragraph (a blank line) — keep it as one.
    const lines = (xml.match(/<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) || []).map(p => decode(
      p.replace(/<w:tab\/>/g, ' ').replace(/<w:br\/>/g, '\n').replace(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g, '\u0000$1\u0000')
        .split('\u0000').filter((_, i) => i % 2 === 1).join('')
    ));
    return sendJson(res, 200, { text: lines.join('\n') });
  }

  const teacherCbtQuestionMatch = url.pathname.match(/^\/api\/teacher\/cbt\/questions\/(\d+)$/);
  if (req.method === 'PUT' && teacherCbtQuestionMatch) {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const id = Number(teacherCbtQuestionMatch[1]);
    const existing = one('SELECT created_by AS createdBy, class_code AS classCode, subject_id AS subjectId FROM cbt_questions WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Question not found' });
    if (!teacherOwnsCbtContext(user.id, existing.classCode, existing.subjectId)) return sendJson(res, 403, { error: 'You are no longer assigned to this class and subject' });
    const body = await readJson(req);
    const questionText = cleanText(body.questionText);
    const marks = Number(body.marks) || 1;
    const options = Array.isArray(body.options)
      ? body.options.map(o => ({ text: cleanText(o.text), correct: !!o.correct })).filter(o => o.text)
      : [];
    if (!questionText) return sendJson(res, 400, { error: 'Question text is required' });
    if (!options.length || options.length > 6) return sendJson(res, 400, { error: 'Add 1 to 6 answer options' });
    if (!options.some(o => o.correct)) return sendJson(res, 400, { error: 'Mark one option as the correct answer' });
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    run(
      'UPDATE cbt_questions SET question_text = ?, marks = ?, options = ?, session_label = ?, term_label = ?, exam_type = ? WHERE id = ?',
      questionText, marks, JSON.stringify(options), bank.sessionLabel, bank.termLabel, bank.examType, id
    );
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'DELETE' && teacherCbtQuestionMatch) {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const id = Number(teacherCbtQuestionMatch[1]);
    const existing = one('SELECT created_by AS createdBy, class_code AS classCode, subject_id AS subjectId FROM cbt_questions WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Question not found' });
    if (!teacherOwnsCbtContext(user.id, existing.classCode, existing.subjectId)) return sendJson(res, 403, { error: 'You are no longer assigned to this class and subject' });
    run('DELETE FROM cbt_questions WHERE id = ?', id);
    return sendJson(res, 200, { ok: true });
  }

  const reportMatch = url.pathname.match(/^\/api\/admin\/reports\/(\d+)\/pdf$/);
  if (req.method === 'GET' && reportMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const publication = one('SELECT * FROM report_publications WHERE id = ?', Number(reportMatch[1]));
    if (!publication) return sendJson(res, 404, { error: 'Published report not found' });
    const pdfPath = absoluteAssetPath(publication.pdf_path);
    if (!pdfPath || !fs.existsSync(pdfPath)) return sendJson(res, 404, { error: 'Report PDF file not found' });
    const data = fs.readFileSync(pdfPath);
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${url.searchParams.get('inline') ? 'inline' : 'attachment'}; filename="${publication.student_id}-${publication.exam_type.replace(/[^a-z0-9]+/gi, '_')}.pdf"`,
      'Content-Length': data.length,
    });
    return res.end(data);
  }

  // Result sheet watermark: upload a picture, go back to the school logo, or none.
  if (req.method === 'POST' && url.pathname === '/api/admin/watermark') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const action = cleanText(body.action);
    if (action === 'upload') {
      const dataUrl = cleanText(body.dataUrl);
      if (!dataUrl) return sendJson(res, 400, { error: 'Choose a picture for the watermark' });
      try {
        setMeta('report_watermark_path', saveDataUrl(dataUrl, 'watermark'));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    } else if (action === 'default') {
      setMeta('report_watermark_path', '');
    } else if (action === 'none') {
      setMeta('report_watermark_path', 'none');
    } else {
      return sendJson(res, 400, { error: 'Unknown watermark action' });
    }
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/signatures') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const dataUrl = cleanText(body.dataUrl);
    const role = cleanText(body.role);
    // Name-only change for the Head of School, or removing a signature
    if (!dataUrl && role === 'head' && body.headName && !body.remove) {
      setMeta('head_of_school_name', cleanText(body.headName));
      return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
    }
    if (body.remove) {
      if (role === 'head') setMeta('head_signature_path', '');
      else run("UPDATE users SET signature_path = NULL WHERE id = ? AND role = 'teacher'", cleanText(body.teacherId).toUpperCase());
      return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
    }
    if (!dataUrl) return sendJson(res, 400, { error: 'Signature image is required' });
    const stored = saveDataUrl(dataUrl, role === 'head' ? 'head-signature' : 'teacher-signature');
    if (role === 'head') {
      setMeta('head_signature_path', stored);
      if (body.headName) setMeta('head_of_school_name', cleanText(body.headName));
    } else {
      const teacherId = cleanText(body.teacherId).toUpperCase();
      const teacher = one('SELECT id FROM users WHERE id = ? AND role = ?', teacherId, 'teacher');
      if (!teacher) return sendJson(res, 400, { error: 'Teacher account not found' });
      run('UPDATE users SET signature_path = ? WHERE id = ?', stored, teacherId);
    }
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  // Bulk pupil photos (Student Directory → Upload Photos, or clicking a
  // pupil's circle). The browser shrinks each photo first; up to 10 a request.
  if (req.method === 'POST' && url.pathname === '/api/admin/students/photos') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const photos = Array.isArray(body.photos) ? body.photos.slice(0, 10) : [];
    if (!photos.length) return sendJson(res, 400, { error: 'No photos to upload' });
    const saved = [];
    const failed = [];
    for (const p of photos) {
      const studentId = cleanText(p.studentId).toUpperCase();
      if (!one('SELECT id FROM students WHERE id = ?', studentId)) {
        failed.push({ studentId, error: 'Pupil not found' });
        continue;
      }
      try {
        const photoPath = saveDataUrl(p.photoDataUrl, `student-${studentId}`);
        if (!photoPath) throw new Error('No image');
        run('UPDATE students SET photo_path = ? WHERE id = ?', photoPath, studentId);
        saved.push({ studentId, photoPath });
      } catch (err) {
        failed.push({ studentId, error: err.message });
      }
    }
    return sendJson(res, 200, { saved, failed });
  }

  const studentAssetsMatch = url.pathname.match(/^\/api\/admin\/students\/([^/]+)\/assets$/);
  if (req.method === 'POST' && studentAssetsMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const studentId = decodeURIComponent(studentAssetsMatch[1]).trim().toUpperCase();
    const student = one('SELECT id FROM students WHERE id = ?', studentId);
    if (!student) return sendJson(res, 404, { error: 'Student not found' });
    const body = await readJson(req);

    let photoPath = null;
    try {
      if (body.photoDataUrl) photoPath = saveDataUrl(body.photoDataUrl, `student-${studentId}`);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    if (Object.prototype.hasOwnProperty.call(body, 'parentEmail')) {
      run('UPDATE students SET parent_email = ? WHERE id = ?', cleanText(body.parentEmail).toLowerCase(), studentId);
    }
    if (photoPath) {
      run('UPDATE students SET photo_path = ? WHERE id = ?', photoPath, studentId);
    }

    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  const studentUpdateMatch = url.pathname.match(/^\/api\/admin\/students\/([^/]+)$/);
  if (req.method === 'PUT' && studentUpdateMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const studentId = decodeURIComponent(studentUpdateMatch[1]).trim().toUpperCase();
    const existing = one('SELECT id FROM students WHERE id = ?', studentId);
    if (!existing) return sendJson(res, 404, { error: 'Student not found' });
    const body = await readJson(req);
    const name = cleanText(body.name);
    const password = cleanText(body.password);
    const gender = cleanText(body.gender).toUpperCase();
    const classCode = cleanText(body.classCode).toUpperCase();
    const initials = cleanText(body.initials).toUpperCase() || initialsFromName(name);
    const firstName = cleanText(body.firstName) || firstNameFromName(name);
    const parentEmail = cleanText(body.parentEmail).toLowerCase();

    if (!name || !classCode) {
      return sendJson(res, 400, { error: 'Student name and class are required' });
    }
    if (!['F', 'M'].includes(gender)) {
      return sendJson(res, 400, { error: 'Choose the pupil\'s gender (Male or Female)' });
    }
    const cls = one('SELECT code FROM classes WHERE code = ?', classCode);
    if (!cls) return sendJson(res, 400, { error: 'Class does not exist' });
    if (formTeacherId && !one("SELECT id FROM users WHERE id = ? AND role = 'teacher' AND teacher_type = 'class_teacher'", formTeacherId)) {
      return sendJson(res, 400, { error: 'A class form teacher must have the Class Teacher role' });
    }

    const classArmId = body.classArmId ? Number(body.classArmId) : null;
    if (classArmId) {
      const arm = one('SELECT id FROM class_arms WHERE id = ? AND class_code = ?', classArmId, classCode);
      if (!arm) return sendJson(res, 400, { error: 'Selected class arm does not belong to this class' });
    }

    let avg;
    let att;
    let photoPath = null;
    try {
      avg = normalizePercent(body.avg, 0);
      att = normalizePercent(body.att, 100);
      photoPath = body.photoDataUrl ? saveDataUrl(body.photoDataUrl, `student-${studentId}`) : null;
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    db.exec('BEGIN');
    try {
      run(
        `UPDATE users
         SET name = ?, first_name = ?, initials = ?, grade = ?${password ? ', password = ?' : ''}
         WHERE id = ? AND role = 'student'`,
        ...(password
          ? [name, firstName, initials, `Class ${classCode}`, hashPassword(password), studentId]
          : [name, firstName, initials, `Class ${classCode}`, studentId])
      );
      run(
        `UPDATE students
         SET name = ?, initials = ?, gender = ?, avg = ?, att = ?, class_code = ?, parent_email = ?, class_arm_id = ?
             ${photoPath ? ', photo_path = ?' : ''}
         WHERE id = ?`,
        ...(photoPath
          ? [name, initials, gender, avg, att, classCode, parentEmail, classArmId, photoPath, studentId]
          : [name, initials, gender, avg, att, classCode, parentEmail, classArmId, studentId])
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'DELETE' && studentUpdateMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const studentId = decodeURIComponent(studentUpdateMatch[1]).trim().toUpperCase();
    const existing = one('SELECT id FROM students WHERE id = ?', studentId);
    if (!existing) return sendJson(res, 404, { error: 'Student not found' });

    db.exec('BEGIN');
    try {
      run('DELETE FROM result_entries WHERE student_id = ?', studentId);
      run('DELETE FROM report_publications WHERE student_id = ?', studentId);
      run('DELETE FROM student_skill_ratings WHERE student_id = ?', studentId);
      run("DELETE FROM attendance_records WHERE person_type = 'student' AND person_id = ?", studentId);
      run('DELETE FROM cbt_scores WHERE student_id = ?', studentId);
      // the admission application stays on file; it just no longer points at a student
      run('UPDATE admission_applications SET converted_student_id = NULL WHERE converted_student_id = ?', studentId);
      run('DELETE FROM sessions WHERE user_id = ?', studentId);
      run('DELETE FROM students WHERE id = ?', studentId);
      run("DELETE FROM users WHERE id = ? AND role = 'student'", studentId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/students') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const id = cleanText(body.id).toUpperCase() || makeStudentIdGenerator()();
    const name = cleanText(body.name);
    const password = DEFAULT_STUDENT_PASSWORD;
    const gender = cleanText(body.gender).toUpperCase() || 'F';
    const classCode = cleanText(body.classCode).toUpperCase();
    const initials = cleanText(body.initials).toUpperCase() || initialsFromName(name);
    const firstName = cleanText(body.firstName) || firstNameFromName(name);
    const parentEmail = cleanText(body.parentEmail).toLowerCase();

    if (!name || !classCode) {
      return sendJson(res, 400, { error: 'Name and class are required' });
    }
    if (!['F', 'M'].includes(gender)) {
      return sendJson(res, 400, { error: 'Student gender must be F or M' });
    }
    const cls = one('SELECT code, label FROM classes WHERE code = ?', classCode);
    if (!cls) return sendJson(res, 400, { error: 'Class does not exist' });

    const classArmId = body.classArmId ? Number(body.classArmId) : null;
    if (!classArmId && classHasArms(classCode)) return sendJson(res, 400, { error: 'Class arm is required' });
    if (classArmId) {
      const arm = one('SELECT id FROM class_arms WHERE id = ? AND class_code = ?', classArmId, classCode);
      if (!arm) return sendJson(res, 400, { error: 'Selected class arm does not belong to this class' });
    }

    let avg;
    let att;
    let photoPath = null;
    try {
      avg = normalizePercent(body.avg, 0);
      att = normalizePercent(body.att, 100);
      photoPath = body.photoDataUrl ? saveDataUrl(body.photoDataUrl, `student-${id}`) : null;
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }

    db.exec('BEGIN');
    try {
      run(
        `INSERT INTO users (id, role, password, name, first_name, initials, grade)
         VALUES (?, 'student', ?, ?, ?, ?, ?)`,
        id,
        hashPassword(password),
        name,
        firstName,
        initials,
        `Class ${classCode}`
      );
      run(
        'INSERT INTO students (id, name, initials, gender, avg, att, class_code, parent_email, photo_path, class_arm_id, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        name,
        initials,
        gender,
        avg,
        att,
        classCode,
        parentEmail,
        photoPath,
        classArmId,
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'A student or user with that ID already exists' });
      }
      throw err;
    }

    return sendJson(res, 201, {
      ok: true,
      setup: adminSetupPayload(),
    });
  }

  // ── STUDENT TAGS ─────────────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/student-tags') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const rows = all(`
      SELECT t.id, t.name, t.color, t.created_at AS createdAt,
             (SELECT COUNT(*) FROM student_tag_assignments a WHERE a.tag_id = t.id) AS studentCount
      FROM student_tags t
      ORDER BY t.name
    `);
    return sendJson(res, 200, { tags: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/student-tags') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const name = cleanText(body.name);
    const color = cleanText(body.color) || null;
    if (!name) return sendJson(res, 400, { error: 'Tag name is required' });
    try {
      run('INSERT INTO student_tags (name, color, created_at) VALUES (?, ?, ?)', name, color, new Date().toISOString());
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) return sendJson(res, 409, { error: 'A tag with that name already exists' });
      throw err;
    }
    return sendJson(res, 200, { ok: true });
  }

  const studentTagByIdMatch = url.pathname.match(/^\/api\/admin\/student-tags\/(\d+)$/);
  if (req.method === 'GET' && studentTagByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(studentTagByIdMatch[1]);
    const tag = one('SELECT id, name, color FROM student_tags WHERE id = ?', id);
    if (!tag) return sendJson(res, 404, { error: 'Tag not found' });
    const students = all(`
      SELECT st.id, st.name, st.class_code AS classCode, c.label AS classLabel
      FROM student_tag_assignments a
      JOIN students st ON st.id = a.student_id
      LEFT JOIN classes c ON c.code = st.class_code
      WHERE a.tag_id = ?
      ORDER BY st.name
    `, id);
    return sendJson(res, 200, { tag: { ...tag, students } });
  }
  if (req.method === 'DELETE' && studentTagByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM student_tags WHERE id = ?', Number(studentTagByIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  const studentTagAssignMatch = url.pathname.match(/^\/api\/admin\/student-tags\/(\d+)\/students$/);
  if (req.method === 'POST' && studentTagAssignMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const tagId = Number(studentTagAssignMatch[1]);
    const body = await readJson(req);
    const studentId = cleanText(body.studentId).toUpperCase();
    if (!studentId) return sendJson(res, 400, { error: 'Student is required' });
    if (!one('SELECT id FROM student_tags WHERE id = ?', tagId)) return sendJson(res, 404, { error: 'Tag not found' });
    if (!one('SELECT id FROM students WHERE id = ?', studentId)) return sendJson(res, 400, { error: 'Student does not exist' });
    run(
      `INSERT INTO student_tag_assignments (tag_id, student_id, assigned_at) VALUES (?, ?, ?)
       ON CONFLICT(tag_id, student_id) DO NOTHING`,
      tagId, studentId, new Date().toISOString()
    );
    return sendJson(res, 200, { ok: true });
  }

  const studentTagUnassignMatch = url.pathname.match(/^\/api\/admin\/student-tags\/(\d+)\/students\/([^/]+)$/);
  if (req.method === 'DELETE' && studentTagUnassignMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const tagId = Number(studentTagUnassignMatch[1]);
    const studentId = decodeURIComponent(studentTagUnassignMatch[2]).toUpperCase();
    run('DELETE FROM student_tag_assignments WHERE tag_id = ? AND student_id = ?', tagId, studentId);
    return sendJson(res, 200, { ok: true });
  }

  // ── CLASS ALLOCATION / TRANSFER / GRADUATION ────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/students/by-class') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const status = cleanText(url.searchParams.get('status')) || 'active';
    if (!classCode) return sendJson(res, 400, { error: 'Class is required' });
    const rows = all(
      `SELECT st.id, st.name, st.initials, st.class_code AS classCode, st.status, st.photo_path AS photoPath,
              st.class_arm_id AS classArmId, ca.name AS classArmName
       FROM students st LEFT JOIN class_arms ca ON ca.id = st.class_arm_id
       WHERE st.class_code = ? AND st.status = ? ORDER BY st.name`,
      classCode, status
    );
    return sendJson(res, 200, { students: rows });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/students/by-status') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const status = cleanText(url.searchParams.get('status')) || 'graduated';
    const rows = all(`
      SELECT st.id, st.name, st.initials, st.class_code AS classCode, c.label AS classLabel, st.status
      FROM students st
      LEFT JOIN classes c ON c.code = st.class_code
      WHERE st.status = ?
      ORDER BY st.name
    `, status);
    return sendJson(res, 200, { students: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/students/promote') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const toClassCode = cleanText(body.toClassCode).toUpperCase();
    const studentIds = Array.isArray(body.studentIds) ? body.studentIds.map(id => cleanText(id).toUpperCase()).filter(Boolean) : [];
    if (!toClassCode || !studentIds.length) {
      return sendJson(res, 400, { error: 'Destination class and at least one student are required' });
    }
    if (!one('SELECT code FROM classes WHERE code = ?', toClassCode)) {
      return sendJson(res, 400, { error: 'Destination class does not exist' });
    }
    // The arm must belong to the new class (keeping the old arm would point at
    // the previous class's arm). Required when the new class has arms.
    const toArmId = Number(body.toArmId) || null;
    if (toArmId && !one('SELECT id FROM class_arms WHERE id = ? AND class_code = ?', toArmId, toClassCode)) {
      return sendJson(res, 400, { error: 'That class arm does not belong to the destination class' });
    }
    if (!toArmId && classHasArms(toClassCode)) {
      return sendJson(res, 400, { error: 'Choose the class arm in the new class' });
    }
    const placeholders = studentIds.map(() => '?').join(',');
    run(`UPDATE students SET class_code = ?, class_arm_id = ? WHERE id IN (${placeholders}) AND status = 'active'`, toClassCode, toArmId, ...studentIds);
    run(`UPDATE users SET grade = ? WHERE id IN (${placeholders}) AND role = 'student'`, `Class ${toClassCode}`, ...studentIds);
    studentIds.forEach(id => studentsMod.recordHistory(id));
    return sendJson(res, 200, { ok: true, moved: studentIds.length });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/students/graduate') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const studentIds = Array.isArray(body.studentIds) ? body.studentIds.map(id => cleanText(id).toUpperCase()).filter(Boolean) : [];
    const status = cleanText(body.status) === 'left' ? 'left' : 'graduated';
    if (!studentIds.length) return sendJson(res, 400, { error: 'Select at least one student' });
    const placeholders = studentIds.map(() => '?').join(',');
    run(`UPDATE students SET status = ? WHERE id IN (${placeholders})`, status, ...studentIds);
    run(`UPDATE users SET active = 0 WHERE id IN (${placeholders}) AND role = 'student'`, ...studentIds);
    studentIds.forEach(id => studentsMod.recordHistory(id, status));
    return sendJson(res, 200, { ok: true, updated: studentIds.length });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/students/reinstate') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const studentIds = Array.isArray(body.studentIds) ? body.studentIds.map(id => cleanText(id).toUpperCase()).filter(Boolean) : [];
    const classCode = cleanText(body.classCode).toUpperCase();
    if (!studentIds.length || !classCode) return sendJson(res, 400, { error: 'Class and at least one student are required' });
    if (!one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'Class does not exist' });
    }
    const placeholders = studentIds.map(() => '?').join(',');
    // arm from the old class no longer applies — set it again on the pupil's record
    run(`UPDATE students SET status = 'active', class_code = ?, class_arm_id = NULL WHERE id IN (${placeholders})`, classCode, ...studentIds);
    run(`UPDATE users SET active = 1, grade = ? WHERE id IN (${placeholders}) AND role = 'student'`, `Class ${classCode}`, ...studentIds);
    studentIds.forEach(id => studentsMod.recordHistory(id));
    return sendJson(res, 200, { ok: true, reinstated: studentIds.length });
  }

  // ── ENROLLMENT HISTORY / STUDENTS REGISTRY ──────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/students/enrollment-history') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const clauses = [];
    const params = [];
    if (classCode) { clauses.push('st.class_code = ?'); params.push(classCode); }
    const rows = all(`
      SELECT st.id, st.name, st.gender, st.class_code AS classCode, c.label AS classLabel,
             st.status, st.enrolled_at AS enrolledAt
      FROM students st
      LEFT JOIN classes c ON c.code = st.class_code
      ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
      ORDER BY st.enrolled_at IS NULL, st.enrolled_at DESC
    `, ...params);
    return sendJson(res, 200, { students: rows });
  }

  // ── COMMUNICATION BOOK ───────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/communication-book') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const studentId = cleanText(url.searchParams.get('studentId')).toUpperCase();
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const clauses = [];
    const params = [];
    if (studentId) { clauses.push('cb.student_id = ?'); params.push(studentId); }
    if (classCode) { clauses.push('st.class_code = ?'); params.push(classCode); }
    const rows = all(`
      SELECT cb.id, cb.student_id AS studentId, st.name AS studentName, st.class_code AS classCode, c.label AS classLabel,
             cb.category, cb.message, cb.created_at AS createdAt, u.name AS addedBy
      FROM communication_book cb
      JOIN students st ON st.id = cb.student_id
      LEFT JOIN classes c ON c.code = st.class_code
      LEFT JOIN users u ON u.id = cb.created_by
      ${clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''}
      ORDER BY cb.created_at DESC
    `, ...params);
    return sendJson(res, 200, { entries: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/communication-book') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const studentId = cleanText(body.studentId).toUpperCase();
    const category = cleanText(body.category) || null;
    const message = cleanText(body.message);
    if (!studentId || !message) return sendJson(res, 400, { error: 'Student and message are required' });
    if (!one('SELECT id FROM students WHERE id = ?', studentId)) {
      return sendJson(res, 400, { error: 'Student does not exist' });
    }
    run(
      'INSERT INTO communication_book (student_id, category, message, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
      studentId, category, message, user.id, new Date().toISOString()
    );
    return sendJson(res, 200, { ok: true });
  }

  const commBookByIdMatch = url.pathname.match(/^\/api\/admin\/communication-book\/(\d+)$/);
  if (req.method === 'DELETE' && commBookByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM communication_book WHERE id = ?', Number(commBookByIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  // ── EXTRACURRICULAR GROUPS ───────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/extracurricular-groups') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const rows = all(`
      SELECT g.id, g.name, g.description, g.teacher_in_charge_id AS teacherInChargeId, u.name AS teacherInChargeName,
             g.created_at AS createdAt,
             (SELECT COUNT(*) FROM extracurricular_members m WHERE m.group_id = g.id) AS memberCount
      FROM extracurricular_groups g
      LEFT JOIN users u ON u.id = g.teacher_in_charge_id
      ORDER BY g.name
    `);
    return sendJson(res, 200, { groups: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/extracurricular-groups') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const name = cleanText(body.name);
    const description = cleanText(body.description) || null;
    const teacherInChargeId = cleanText(body.teacherInChargeId) || null;
    if (!name) return sendJson(res, 400, { error: 'Group name is required' });
    try {
      run(
        'INSERT INTO extracurricular_groups (name, description, teacher_in_charge_id, created_at) VALUES (?, ?, ?, ?)',
        name, description, teacherInChargeId, new Date().toISOString()
      );
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) return sendJson(res, 409, { error: 'A group with that name already exists' });
      throw err;
    }
    return sendJson(res, 200, { ok: true });
  }

  const ecgByIdMatch = url.pathname.match(/^\/api\/admin\/extracurricular-groups\/(\d+)$/);
  if (req.method === 'GET' && ecgByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(ecgByIdMatch[1]);
    const group = one('SELECT id, name, description, teacher_in_charge_id AS teacherInChargeId FROM extracurricular_groups WHERE id = ?', id);
    if (!group) return sendJson(res, 404, { error: 'Group not found' });
    const members = all(`
      SELECT st.id, st.name, st.class_code AS classCode, c.label AS classLabel
      FROM extracurricular_members m
      JOIN students st ON st.id = m.student_id
      LEFT JOIN classes c ON c.code = st.class_code
      WHERE m.group_id = ?
      ORDER BY st.name
    `, id);
    return sendJson(res, 200, { group: { ...group, members } });
  }
  if (req.method === 'DELETE' && ecgByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM extracurricular_groups WHERE id = ?', Number(ecgByIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  const ecgMembersMatch = url.pathname.match(/^\/api\/admin\/extracurricular-groups\/(\d+)\/members$/);
  if (req.method === 'POST' && ecgMembersMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const groupId = Number(ecgMembersMatch[1]);
    const body = await readJson(req);
    const studentId = cleanText(body.studentId).toUpperCase();
    if (!studentId) return sendJson(res, 400, { error: 'Student is required' });
    if (!one('SELECT id FROM extracurricular_groups WHERE id = ?', groupId)) return sendJson(res, 404, { error: 'Group not found' });
    if (!one('SELECT id FROM students WHERE id = ?', studentId)) return sendJson(res, 400, { error: 'Student does not exist' });
    run(
      `INSERT INTO extracurricular_members (group_id, student_id, joined_at) VALUES (?, ?, ?)
       ON CONFLICT(group_id, student_id) DO NOTHING`,
      groupId, studentId, new Date().toISOString()
    );
    return sendJson(res, 200, { ok: true });
  }

  const ecgMemberUnassignMatch = url.pathname.match(/^\/api\/admin\/extracurricular-groups\/(\d+)\/members\/([^/]+)$/);
  if (req.method === 'DELETE' && ecgMemberUnassignMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const groupId = Number(ecgMemberUnassignMatch[1]);
    const studentId = decodeURIComponent(ecgMemberUnassignMatch[2]).toUpperCase();
    run('DELETE FROM extracurricular_members WHERE group_id = ? AND student_id = ?', groupId, studentId);
    return sendJson(res, 200, { ok: true });
  }

  // ── ADMISSION APPLICATIONS ──────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/admissions') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const rows = all(`
      SELECT aa.id, aa.applicant_name AS applicantName, aa.gender, aa.class_code AS classCode, c.label AS classLabel,
             aa.parent_name AS parentName, aa.parent_phone AS parentPhone, aa.parent_email AS parentEmail,
             aa.status, aa.notes, aa.submitted_at AS submittedAt,
             aa.reviewed_by AS reviewedBy, aa.reviewed_at AS reviewedAt, aa.converted_student_id AS convertedStudentId
      FROM admission_applications aa
      LEFT JOIN classes c ON c.code = aa.class_code
      ORDER BY aa.submitted_at DESC
    `);
    const summary = rows.reduce((acc, r) => {
      acc.total += 1;
      acc[r.status] = (acc[r.status] || 0) + 1;
      if (r.convertedStudentId) acc.converted += 1;
      return acc;
    }, { total: 0, pending: 0, approved: 0, rejected: 0, converted: 0 });
    return sendJson(res, 200, { applications: rows, summary });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/admissions') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const applicantName = cleanText(body.applicantName);
    const gender = cleanText(body.gender).toUpperCase();
    const classCode = cleanText(body.classCode).toUpperCase();
    const parentName = cleanText(body.parentName);
    const parentPhone = cleanText(body.parentPhone);
    const parentEmail = cleanText(body.parentEmail).toLowerCase();
    const notes = cleanText(body.notes);

    if (!applicantName) return sendJson(res, 400, { error: 'Applicant name is required' });
    if (gender && !['F', 'M'].includes(gender)) return sendJson(res, 400, { error: 'Gender must be F or M' });
    if (classCode && !one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'Class does not exist' });
    }

    const inserted = run(
      `INSERT INTO admission_applications (applicant_name, gender, class_code, parent_name, parent_phone, parent_email, status, notes, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      applicantName, gender || null, classCode || null, parentName || null, parentPhone || null,
      parentEmail || null, notes || null, new Date().toISOString()
    );
    return sendJson(res, 201, { ok: true, id: inserted.lastInsertRowid });
  }

  const admissionMatch = url.pathname.match(/^\/api\/admin\/admissions\/(\d+)$/);
  if (req.method === 'PUT' && admissionMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const appId = Number(admissionMatch[1]);
    const application = one('SELECT id FROM admission_applications WHERE id = ?', appId);
    if (!application) return sendJson(res, 404, { error: 'Application not found' });
    const body = await readJson(req);
    const status = cleanText(body.status).toLowerCase();
    if (!['pending', 'approved', 'rejected'].includes(status)) {
      return sendJson(res, 400, { error: 'Status must be pending, approved, or rejected' });
    }
    const notes = cleanText(body.notes);
    run(
      'UPDATE admission_applications SET status = ?, notes = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?',
      status, notes || null, user.id, new Date().toISOString(), appId
    );
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'DELETE' && admissionMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM admission_applications WHERE id = ?', Number(admissionMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  const admissionConvertMatch = url.pathname.match(/^\/api\/admin\/admissions\/(\d+)\/convert$/);
  if (req.method === 'POST' && admissionConvertMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const appId = Number(admissionConvertMatch[1]);
    const application = one('SELECT * FROM admission_applications WHERE id = ?', appId);
    if (!application) return sendJson(res, 404, { error: 'Application not found' });
    if (application.converted_student_id) return sendJson(res, 409, { error: 'Application already converted to a student' });

    const body = await readJson(req);
    const id = cleanText(body.id).toUpperCase();
    const gender = cleanText(body.gender || application.gender).toUpperCase();
    const classCode = cleanText(body.classCode || application.class_code).toUpperCase();
    const name = application.applicant_name;
    const initials = cleanText(body.initials).toUpperCase() || initialsFromName(name);
    const firstName = firstNameFromName(name);
    const parentEmail = cleanText(body.parentEmail || application.parent_email).toLowerCase();

    if (!id) return sendJson(res, 400, { error: 'Student ID is required' });
    if (!['F', 'M'].includes(gender)) return sendJson(res, 400, { error: 'Applicant gender must be F or M before converting' });
    if (!classCode || !one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'A valid class is required before converting' });
    }

    db.exec('BEGIN');
    try {
      run(
        `INSERT INTO users (id, role, password, name, first_name, initials, grade) VALUES (?, 'student', ?, ?, ?, ?, ?)`,
        id, hashPassword(DEFAULT_STUDENT_PASSWORD), name, firstName, initials, `Class ${classCode}`
      );
      run(
        `INSERT INTO students (id, name, initials, gender, avg, att, class_code, parent_email) VALUES (?, ?, ?, ?, 0, 100, ?, ?)`,
        id, name, initials, gender, classCode, parentEmail || null
      );
      run(
        `UPDATE admission_applications SET status = 'approved', converted_student_id = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?`,
        id, user.id, new Date().toISOString(), appId
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'A student or user with that ID already exists' });
      }
      throw err;
    }
    return sendJson(res, 200, { ok: true, studentId: id, setup: adminSetupPayload() });
  }

  // ── GRADING SYSTEM ───────────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/grade-scale') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    return sendJson(res, 200, { gradeScale });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/grade-scale') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const rows = Array.isArray(body.gradeScale) ? body.gradeScale : [];
    if (!rows.length) return sendJson(res, 400, { error: 'At least one grade band is required' });
    const cleaned = [];
    for (const row of rows) {
      const grade = cleanText(row.grade);
      const min = Number(row.min);
      const max = Number(row.max);
      const remark = cleanText(row.remark);
      const gradePoint = Number(row.gradePoint);
      if (!grade || !Number.isFinite(min) || !Number.isFinite(max)) {
        return sendJson(res, 400, { error: 'Each grade band needs a grade, min score, and max score' });
      }
      cleaned.push({ grade, min, max, remark, gradePoint: Number.isFinite(gradePoint) ? gradePoint : 0 });
    }
    cleaned.sort((a, b) => b.min - a.min);
    gradeScale = cleaned;
    setMeta('grade_scale', JSON.stringify(cleaned));
    return sendJson(res, 200, { ok: true, gradeScale });
  }

  // ── COMMENTS BANK (grade-range fallback comments) ──────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/comment-bank') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    return sendJson(res, 200, {
      comments: all('SELECT id, min_score AS min, max_score AS max, comment AS text FROM comment_bank ORDER BY min_score DESC'),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/comment-bank') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const min = Number(body.min);
    const max = Number(body.max);
    const text = cleanText(body.text);
    if (!text || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
      return sendJson(res, 400, { error: 'Valid comment text and score range are required' });
    }
    const inserted = run('INSERT INTO comment_bank (min_score, max_score, comment) VALUES (?, ?, ?)', min, max, text);
    return sendJson(res, 201, { ok: true, id: Number(inserted.lastInsertRowid) });
  }

  const commentBankIdMatch = url.pathname.match(/^\/api\/admin\/comment-bank\/(\d+)$/);
  if (req.method === 'PUT' && commentBankIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(commentBankIdMatch[1]);
    const body = await readJson(req);
    const min = Number(body.min);
    const max = Number(body.max);
    const text = cleanText(body.text);
    if (!text || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
      return sendJson(res, 400, { error: 'Valid comment text and score range are required' });
    }
    run('UPDATE comment_bank SET min_score = ?, max_score = ?, comment = ? WHERE id = ?', min, max, text, id);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'DELETE' && commentBankIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM comment_bank WHERE id = ?', Number(commentBankIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  // ── HEAD OF SCHOOL COMMENT (per student, per exam) ──────────────────────
  if (req.method === 'PUT' && url.pathname === '/api/admin/report-comments') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const studentId = cleanText(body.studentId).toUpperCase();
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    const comment = cleanText(body.comment);
    if (!studentId || !classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Student, class, and exam type are required' });
    }
    const student = one('SELECT id FROM students WHERE id = ? AND class_code = ?', studentId, classCode);
    if (!student) return sendJson(res, 400, { error: 'Student not found in this class' });
    const academic = activeAcademic();
    const updatedAt = new Date().toISOString();
    run(
      `INSERT INTO report_comments (academic_id, student_id, class_code, exam_type, head_comment, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(academic_id, student_id, class_code, exam_type) DO UPDATE SET
         head_comment = excluded.head_comment, updated_at = excluded.updated_at`,
      academic.id, studentId, classCode, examType, comment || null, updatedAt
    );
    return sendJson(res, 200, { ok: true, comment, updatedAt: formatSavedAt(updatedAt) });
  }

  // ── SKILL LABELS (Affective / Psychomotor display name + description) ──
  if (req.method === 'GET' && url.pathname === '/api/admin/skill-labels') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const stored = valueFromMeta('skill_labels', '');
    let overrides = {};
    if (stored) { try { overrides = JSON.parse(stored); } catch (err) {} }
    const build = list => list.map(([key, , defaultLabel]) => ({
      key,
      label: overrides[key]?.label || defaultLabel,
      description: overrides[key]?.description || '',
    }));
    return sendJson(res, 200, { affective: build(AFFECTIVE_SKILLS), psychomotor: build(PSYCHOMOTOR_SKILLS) });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/skill-labels') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const rows = Array.isArray(body.skills) ? body.skills : [];
    const validKeys = new Set(SKILL_COLUMNS.map(([key]) => key));
    const stored = valueFromMeta('skill_labels', '');
    let overrides = {};
    if (stored) { try { overrides = JSON.parse(stored); } catch (err) {} }
    rows.forEach(r => {
      const key = cleanText(r.key);
      if (!validKeys.has(key)) return;
      overrides[key] = { label: cleanText(r.label), description: cleanText(r.description) };
    });
    setMeta('skill_labels', JSON.stringify(overrides));
    return sendJson(res, 200, { ok: true });
  }

  // ── SCORE DIVISIONS ──────────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/score-divisions') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    let rows = all(
      'SELECT id, name, max_mark AS maxMark, enabled, sort_order AS sortOrder FROM score_divisions WHERE class_code = ? AND exam_type = ? ORDER BY sort_order',
      classCode, examType
    );
    if (!rows.length) {
      // No custom breakdown saved yet — fall back to the real scoring split
      // used by results entry (maxScoreForExamType), so the display is
      // never inconsistent with what teachers actually enter.
      rows = examType === 'Final Exam'
        ? [
            { id: null, name: 'Continuous Assessment', maxMark: 30, enabled: 1, sortOrder: 0 },
            { id: null, name: 'Examination', maxMark: 70, enabled: 1, sortOrder: 1 },
          ]
        : [{ id: null, name: 'Mid-Term Score', maxMark: 40, enabled: 1, sortOrder: 0 }];
    }
    return sendJson(res, 200, { divisions: rows.map(r => ({ ...r, enabled: !!r.enabled })) });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/score-divisions') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const examType = cleanText(body.examType);
    const rows = Array.isArray(body.divisions) ? body.divisions : [];
    if (!classCode || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Class and exam type are required' });
    }
    if (!rows.length) return sendJson(res, 400, { error: 'At least one division is required' });
    db.exec('BEGIN');
    try {
      run('DELETE FROM score_divisions WHERE class_code = ? AND exam_type = ?', classCode, examType);
      const insert = db.prepare(
        'INSERT INTO score_divisions (class_code, exam_type, name, max_mark, enabled, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
      );
      rows.forEach((r, i) => {
        const name = cleanText(r.name);
        const maxMark = Number(r.maxMark);
        if (!name || !Number.isFinite(maxMark)) return;
        insert.run(classCode, examType, name, maxMark, r.enabled ? 1 : 0, i);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true });
  }

  // ── EXAM TIMETABLE ──────────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/exam-schedule') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const rows = all(`
      SELECT es.id, es.title, es.class_code AS classCode, c.label AS classLabel,
             es.subject_id AS subjectId, s.name AS subjectName,
             es.exam_date AS examDate, es.start_time AS startTime, es.end_time AS endTime, es.venue
      FROM exam_schedule es
      JOIN classes c ON c.code = es.class_code
      LEFT JOIN subjects s ON s.id = es.subject_id
      ORDER BY es.exam_date, es.start_time
    `);
    return sendJson(res, 200, { schedule: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/exam-schedule') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const title = cleanText(body.title);
    const classCode = cleanText(body.classCode).toUpperCase();
    const subjectId = body.subjectId ? Number(body.subjectId) : null;
    const examDate = cleanText(body.examDate);
    const startTime = cleanText(body.startTime);
    const endTime = cleanText(body.endTime);
    const venue = cleanText(body.venue);

    if (!title || !classCode || !examDate) {
      return sendJson(res, 400, { error: 'Exam title, class, and date are required' });
    }
    if (!one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'Class does not exist' });
    }
    run(
      `INSERT INTO exam_schedule (title, class_code, subject_id, exam_date, start_time, end_time, venue, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      title, classCode, subjectId, examDate, startTime || null, endTime || null, venue || null, user.id, new Date().toISOString()
    );
    return sendJson(res, 200, { ok: true });
  }

  const examScheduleMatch = url.pathname.match(/^\/api\/admin\/exam-schedule\/(\d+)$/);
  if (req.method === 'DELETE' && examScheduleMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM exam_schedule WHERE id = ?', Number(examScheduleMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  // ── E-CLASS: CBT QUESTION BANK ──────────────────────────────────────
  const CBT_QUESTION_TYPES = ['Multiple Choice Question', 'Fill in the Gap / Subjective', 'Explanatory Answer / Theory'];

  if (req.method === 'GET' && url.pathname === '/api/admin/cbt/questions') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const subjectId = Number(url.searchParams.get('subjectId'));
    if (!classCode || !subjectId) return sendJson(res, 400, { error: 'Class and subject are required' });
    const filter = bankFilterSql(url.searchParams);
    const rows = all(`
      SELECT q.id, q.question_text AS questionText, q.question_type AS questionType, q.marks,
             q.options, q.helper_hint AS helperHint, q.tags, q.answer_explanation AS answerExplanation,
             q.vetted, q.taken_before AS takenBefore, q.archived,
             q.session_label AS sessionLabel, q.term_label AS termLabel, q.exam_type AS examType,
             q.created_at AS createdAt, u.name AS addedBy
      FROM cbt_questions q
      LEFT JOIN users u ON u.id = q.created_by
      WHERE q.class_code = ? AND q.subject_id = ?${filter.sql}
      ORDER BY q.created_at DESC
    `, classCode, subjectId, ...filter.args);
    const questions = rows.map(r => {
      let options = [];
      try { options = r.options ? JSON.parse(r.options) : []; } catch { options = []; }
      return { ...r, options, optionCount: options.length };
    });
    return sendJson(res, 200, { questions });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/questions') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const subjectId = Number(body.subjectId);
    const questionType = cleanText(body.questionType) || 'Multiple Choice Question';
    const questionText = cleanText(body.questionText);
    const marks = Number(body.marks) || 1;
    const helperHint = cleanText(body.helperHint);
    const tags = cleanText(body.tags);
    const answerExplanation = cleanText(body.answerExplanation);
    const options = Array.isArray(body.options)
      ? body.options.map(o => ({ text: cleanText(o.text), correct: !!o.correct })).filter(o => o.text)
      : [];
    if (!classCode || !subjectId || !questionText) {
      return sendJson(res, 400, { error: 'Class, subject, and question text are required' });
    }
    if (!CBT_QUESTION_TYPES.includes(questionType)) {
      return sendJson(res, 400, { error: 'Invalid question type' });
    }
    if (questionType === 'Multiple Choice Question') {
      if (!options.length || options.length > 6) {
        return sendJson(res, 400, { error: 'Multiple choice questions need 1 to 6 options' });
      }
      if (!options.some(o => o.correct)) {
        return sendJson(res, 400, { error: 'Mark at least one option as the correct answer' });
      }
    }
    if (!one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'Class does not exist' });
    }
    if (!one('SELECT id FROM subjects WHERE id = ?', subjectId)) {
      return sendJson(res, 400, { error: 'Subject does not exist' });
    }
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    run(
      `INSERT INTO cbt_questions (class_code, subject_id, question_type, question_text, marks, options, helper_hint, tags, answer_explanation, vetted, created_by, created_at, session_label, term_label, exam_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
      classCode, subjectId, questionType, questionText, marks,
      options.length ? JSON.stringify(options) : null,
      helperHint || null, tags || null, answerExplanation || null,
      user.id, new Date().toISOString(), bank.sessionLabel, bank.termLabel, bank.examType
    );
    return sendJson(res, 200, { ok: true });
  }

  const cbtQuestionByIdMatch = url.pathname.match(/^\/api\/admin\/cbt\/questions\/(\d+)$/);
  if (req.method === 'PUT' && cbtQuestionByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(cbtQuestionByIdMatch[1]);
    if (!one('SELECT id FROM cbt_questions WHERE id = ?', id)) {
      return sendJson(res, 404, { error: 'Question not found' });
    }
    const body = await readJson(req);
    const questionType = cleanText(body.questionType) || 'Multiple Choice Question';
    const questionText = cleanText(body.questionText);
    const marks = Number(body.marks) || 1;
    const helperHint = cleanText(body.helperHint);
    const tags = cleanText(body.tags);
    const answerExplanation = cleanText(body.answerExplanation);
    const options = Array.isArray(body.options)
      ? body.options.map(o => ({ text: cleanText(o.text), correct: !!o.correct })).filter(o => o.text)
      : [];
    if (!questionText) return sendJson(res, 400, { error: 'Question text is required' });
    if (!CBT_QUESTION_TYPES.includes(questionType)) return sendJson(res, 400, { error: 'Invalid question type' });
    if (questionType === 'Multiple Choice Question' && (!options.length || !options.some(o => o.correct))) {
      return sendJson(res, 400, { error: 'Multiple choice questions need options with a correct answer marked' });
    }
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    run(
      `UPDATE cbt_questions SET question_type = ?, question_text = ?, marks = ?, options = ?, helper_hint = ?, tags = ?, answer_explanation = ?,
         session_label = ?, term_label = ?, exam_type = ?
       WHERE id = ?`,
      questionType, questionText, marks, options.length ? JSON.stringify(options) : null,
      helperHint || null, tags || null, answerExplanation || null,
      bank.sessionLabel, bank.termLabel, bank.examType, id
    );
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'DELETE' && cbtQuestionByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM cbt_questions WHERE id = ?', Number(cbtQuestionByIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  const cbtQuestionVetMatch = url.pathname.match(/^\/api\/admin\/cbt\/questions\/(\d+)\/vet$/);
  if (req.method === 'PUT' && cbtQuestionVetMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(cbtQuestionVetMatch[1]);
    const existing = one('SELECT vetted FROM cbt_questions WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Question not found' });
    run('UPDATE cbt_questions SET vetted = ? WHERE id = ?', existing.vetted ? 0 : 1, id);
    return sendJson(res, 200, { ok: true });
  }

  // The sessions, terms and exams a question bank can be for (admins and teachers)
  if (req.method === 'GET' && url.pathname === '/api/cbt/question-banks') {
    const user = requireUser(req, res);
    if (!user) return;
    if (!['admin', 'teacher'].includes(user.role)) return sendJson(res, 403, { error: 'Not allowed' });
    return sendJson(res, 200, { terms: questionBankTerms(), examTypes: EXAM_TYPES, current: activeAcademic() || null });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/questions/copy') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(Number).filter(Number.isFinite))] : [];
    if (!ids.length) return sendJson(res, 400, { error: 'Select at least one question' });
    const { bank, error: bankError } = readQuestionBank(body);
    if (bankError) return sendJson(res, 400, { error: bankError });
    const questions = all(`SELECT * FROM cbt_questions WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids);
    return sendJson(res, 200, { ok: true, ...copyQuestionsToBank(questions, bank, user.id) });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/questions/bulk') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [];
    const action = cleanText(body.action);
    if (!ids.length || !['archive', 'unarchive', 'delete'].includes(action)) {
      return sendJson(res, 400, { error: 'Select at least one question and a valid action' });
    }
    const placeholders = ids.map(() => '?').join(',');
    if (action === 'archive') run(`UPDATE cbt_questions SET archived = 1 WHERE id IN (${placeholders})`, ...ids);
    if (action === 'unarchive') run(`UPDATE cbt_questions SET archived = 0 WHERE id IN (${placeholders})`, ...ids);
    if (action === 'delete') run(`DELETE FROM cbt_questions WHERE id IN (${placeholders})`, ...ids);
    return sendJson(res, 200, { ok: true });
  }

  // ── E-CLASS: CBT INSTRUCTION SETS ───────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/cbt/instruction-sets') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const rows = all(`
      SELECT ins.id, ins.title, ins.instructions, ins.class_code AS classCode, c.label AS classLabel,
             ins.subject_id AS subjectId, s.name AS subjectName, ins.created_at AS createdAt
      FROM cbt_instruction_sets ins
      LEFT JOIN classes c ON c.code = ins.class_code
      LEFT JOIN subjects s ON s.id = ins.subject_id
      ORDER BY ins.created_at DESC
    `);
    return sendJson(res, 200, { instructionSets: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/instruction-sets') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const title = cleanText(body.title);
    const instructions = cleanText(body.instructions);
    const classCode = cleanText(body.classCode).toUpperCase() || null;
    const subjectId = body.subjectId ? Number(body.subjectId) : null;
    if (!title || !instructions) return sendJson(res, 400, { error: 'Title and instructions are required' });
    if (classCode && !one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'Class does not exist' });
    }
    run(
      `INSERT INTO cbt_instruction_sets (title, class_code, subject_id, instructions, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      title, classCode, subjectId, instructions, user.id, new Date().toISOString()
    );
    return sendJson(res, 200, { ok: true });
  }

  const cbtInstructionMatch = url.pathname.match(/^\/api\/admin\/cbt\/instruction-sets\/(\d+)$/);
  if (req.method === 'DELETE' && cbtInstructionMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM cbt_instruction_sets WHERE id = ?', Number(cbtInstructionMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  // ── E-CLASS: CBT SCHEDULES ──────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/cbt/schedules') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const sessionLabel = cleanText(url.searchParams.get('session'));
    const forExam = cleanText(url.searchParams.get('forExam'));
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const archived = url.searchParams.get('archived') === '1' ? 1 : 0;
    const clauses = ['s.archived = ?'];
    const params = [archived];
    if (sessionLabel) { clauses.push('s.session_label = ?'); params.push(sessionLabel); }
    if (forExam) { clauses.push('s.for_exam = ?'); params.push(forExam); }
    if (classCode) {
      clauses.push('EXISTS (SELECT 1 FROM cbt_schedule_classes sc WHERE sc.schedule_id = s.id AND sc.class_code = ?)');
      params.push(classCode);
    }
    const rows = all(`
      SELECT s.id, s.title, s.session_label AS sessionLabel, s.term_label AS termLabel, s.for_exam AS forExam,
             s.archived,
             (SELECT COUNT(DISTINCT sc.class_code) FROM cbt_schedule_classes sc WHERE sc.schedule_id = s.id) AS classCount,
             COALESCE(
               (SELECT ss.mode FROM cbt_schedule_subjects ss WHERE ss.schedule_id = s.id GROUP BY ss.mode ORDER BY COUNT(*) DESC LIMIT 1),
               s.mode
             ) AS mode,
             (SELECT MIN(ss.exam_date) FROM cbt_schedule_subjects ss WHERE ss.schedule_id = s.id AND ss.exam_date IS NOT NULL) AS startDate
      FROM cbt_schedules s
      WHERE ${clauses.join(' AND ')}
      ORDER BY s.id DESC
    `, ...params);
    return sendJson(res, 200, { schedules: rows });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/schedules') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const title = cleanText(body.title);
    const sessionLabel = cleanText(body.sessionLabel);
    const termLabel = cleanText(body.termLabel);
    const forExam = cleanText(body.forExam);
    const mode = cleanText(body.mode) || 'Computer Based';
    const startDate = cleanText(body.startDate);
    const classCodes = Array.isArray(body.classCodes)
      ? [...new Set(body.classCodes.map(c => cleanText(c).toUpperCase()).filter(Boolean))]
      : [];
    if (!title || !sessionLabel || !termLabel || !startDate || !classCodes.length) {
      return sendJson(res, 400, { error: 'Title, session, term, start date, and at least one class are required' });
    }
    // each schedule uses one question bank: the term's Mid-Term Exam or its Final Exam
    if (!EXAM_TYPES.includes(forExam)) return sendJson(res, 400, { error: 'Choose the exam: Mid-Term Exam or Final Exam' });
    for (const code of classCodes) {
      if (!one('SELECT code FROM classes WHERE code = ?', code)) {
        return sendJson(res, 400, { error: `Class ${code} does not exist` });
      }
    }
    db.exec('BEGIN');
    try {
      const result = run(
        `INSERT INTO cbt_schedules (title, session_label, term_label, for_exam, mode, start_date, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        title, sessionLabel, termLabel, forExam || null, mode, startDate, user.id, new Date().toISOString()
      );
      const scheduleId = result.lastInsertRowid;
      const insertClass = db.prepare('INSERT INTO cbt_schedule_classes (schedule_id, class_code) VALUES (?, ?)');
      classCodes.forEach(code => insertClass.run(scheduleId, code));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true });
  }

  const cbtScheduleByIdMatch = url.pathname.match(/^\/api\/admin\/cbt\/schedules\/(\d+)$/);
  if (req.method === 'GET' && cbtScheduleByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(cbtScheduleByIdMatch[1]);
    const schedule = one(`
      SELECT id, title, session_label AS sessionLabel, term_label AS termLabel, for_exam AS forExam,
             mode, start_date AS startDate, archived
      FROM cbt_schedules WHERE id = ?
    `, id);
    if (!schedule) return sendJson(res, 404, { error: 'Schedule not found' });
    const classes = all(`
      SELECT sc.class_code AS classCode, c.label AS classLabel
      FROM cbt_schedule_classes sc JOIN classes c ON c.code = sc.class_code
      WHERE sc.schedule_id = ? ORDER BY c.code
    `, id);
    return sendJson(res, 200, { schedule: { ...schedule, classes } });
  }
  if (req.method === 'DELETE' && cbtScheduleByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM cbt_schedules WHERE id = ?', Number(cbtScheduleByIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  const cbtScheduleArchiveMatch = url.pathname.match(/^\/api\/admin\/cbt\/schedules\/(\d+)\/archive$/);
  if (req.method === 'PUT' && cbtScheduleArchiveMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(cbtScheduleArchiveMatch[1]);
    const existing = one('SELECT archived FROM cbt_schedules WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Schedule not found' });
    run('UPDATE cbt_schedules SET archived = ? WHERE id = ?', existing.archived ? 0 : 1, id);
    return sendJson(res, 200, { ok: true });
  }

  // ── E-CLASS: CBT SCHEDULE SUBJECTS (per-class, per-subject exam entries) ──
  const cbtScheduleSubjectsMatch = url.pathname.match(/^\/api\/admin\/cbt\/schedules\/(\d+)\/subjects$/);
  if (req.method === 'GET' && cbtScheduleSubjectsMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const scheduleId = Number(cbtScheduleSubjectsMatch[1]);
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const classArmId = url.searchParams.get('classArmId') ? Number(url.searchParams.get('classArmId')) : null;
    const mode = cleanText(url.searchParams.get('mode'));
    const clauses = ['ss.schedule_id = ?'];
    const params = [scheduleId];
    if (classCode) { clauses.push('ss.class_code = ?'); params.push(classCode); }
    if (classArmId) { clauses.push('ss.class_arm_id = ?'); params.push(classArmId); }
    if (mode && mode !== 'All') { clauses.push('ss.mode = ?'); params.push(mode); }
    const rows = all(`
      SELECT ss.id, ss.class_code AS classCode, c.label AS classLabel,
             ss.class_arm_id AS classArmId, ca.name AS classArmName,
             ss.subject_id AS subjectId, sub.name AS subjectName,
             ss.duration_minutes AS durationMinutes, ss.exam_date AS examDate, ss.exam_time AS examTime,
             ss.supervisor_id AS supervisorId, u.name AS supervisorName,
             ss.mode, ss.venue, ss.visible_to_students AS visibleToStudents, ss.status,
             sc.title AS scheduleTitle, sc.session_label AS sessionLabel, sc.term_label AS termLabel,
             (SELECT COUNT(*) FROM cbt_scores WHERE schedule_subject_id = ss.id) AS submissionCount,
             (SELECT COUNT(*) FROM students st WHERE st.class_code = ss.class_code) AS candidateCount,
             (SELECT COUNT(*) FROM cbt_questions q WHERE ${paperBankSql()} AND q.archived = 0) AS questionCount
      FROM cbt_schedule_subjects ss
      JOIN cbt_schedules sc ON sc.id = ss.schedule_id
      JOIN classes c ON c.code = ss.class_code
      LEFT JOIN class_arms ca ON ca.id = ss.class_arm_id
      JOIN subjects sub ON sub.id = ss.subject_id
      LEFT JOIN users u ON u.id = ss.supervisor_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY ss.id DESC
    `, ...params);
    return sendJson(res, 200, { subjects: rows });
  }

  if (req.method === 'POST' && cbtScheduleSubjectsMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const scheduleId = Number(cbtScheduleSubjectsMatch[1]);
    if (!one('SELECT id FROM cbt_schedules WHERE id = ?', scheduleId)) {
      return sendJson(res, 404, { error: 'Schedule not found' });
    }
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const classArmIds = Array.isArray(body.classArmIds) ? body.classArmIds.map(Number).filter(Number.isFinite) : [];
    const subjectIds = Array.isArray(body.subjectIds) ? body.subjectIds.map(Number).filter(Number.isFinite) : [];
    const durationMinutes = Number(body.durationMinutes);
    const examDate = cleanText(body.examDate) || null;
    const examTime = cleanText(body.examTime) || null;
    const supervisorId = cleanText(body.supervisorId) || null;
    const mode = cleanText(body.mode) || 'Computer Based';
    const venue = cleanText(body.venue) || null;
    const visibleToStudents = body.visibleToStudents === false || body.visibleToStudents === 'No' ? 0 : 1;
    if (!classCode || !subjectIds.length || !durationMinutes) {
      return sendJson(res, 400, { error: 'Class, subject(s), and duration are required' });
    }
    if (!['Computer Based', 'Paper Based', 'Others'].includes(mode)) {
      return sendJson(res, 400, { error: 'Invalid examination mode' });
    }
    if (!one('SELECT code FROM classes WHERE code = ?', classCode)) {
      return sendJson(res, 400, { error: 'Class does not exist' });
    }
    // A class with no arms configured schedules at the whole-class level (arm = null).
    const armTargets = classArmIds.length ? classArmIds : [null];
    db.exec('BEGIN');
    try {
      run('INSERT OR IGNORE INTO cbt_schedule_classes (schedule_id, class_code) VALUES (?, ?)', scheduleId, classCode);
      const insert = db.prepare(
        `INSERT INTO cbt_schedule_subjects
         (schedule_id, class_code, class_arm_id, subject_id, duration_minutes, exam_date, exam_time, supervisor_id, mode, venue, visible_to_students, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const now = new Date().toISOString();
      // a subject already on this schedule for this class (and arm) isn't added a second time
      const already = db.prepare('SELECT id FROM cbt_schedule_subjects WHERE schedule_id = ? AND class_code = ? AND class_arm_id IS ? AND subject_id = ?');
      const skipped = [];
      let added = 0;
      armTargets.forEach(armId => {
        subjectIds.forEach(subjectId => {
          if (already.get(scheduleId, classCode, armId, subjectId)) {
            skipped.push(one('SELECT name FROM subjects WHERE id = ?', subjectId)?.name || `Subject ${subjectId}`);
            return;
          }
          insert.run(scheduleId, classCode, armId, subjectId, durationMinutes, examDate, examTime, supervisorId, mode, venue, visibleToStudents, user.id, now);
          added++;
        });
      });
      db.exec('COMMIT');
      const skippedNames = [...new Set(skipped)];
      return sendJson(res, 200, { ok: true, added, skipped: skippedNames,
        note: skippedNames.length ? `Already on this schedule for this class, so not added again: ${skippedNames.join(', ')}.` : '' });
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const cbtScheduleSubjectByIdMatch = url.pathname.match(/^\/api\/admin\/cbt\/schedule-subjects\/(\d+)$/);
  if (req.method === 'PUT' && cbtScheduleSubjectByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(cbtScheduleSubjectByIdMatch[1]);
    if (!one('SELECT id FROM cbt_schedule_subjects WHERE id = ?', id)) {
      return sendJson(res, 404, { error: 'Exam entry not found' });
    }
    const body = await readJson(req);
    const durationMinutes = Number(body.durationMinutes);
    const examDate = cleanText(body.examDate) || null;
    const examTime = cleanText(body.examTime) || null;
    const supervisorId = cleanText(body.supervisorId) || null;
    const mode = cleanText(body.mode) || 'Computer Based';
    const venue = cleanText(body.venue) || null;
    const visibleToStudents = body.visibleToStudents === false || body.visibleToStudents === 'No' ? 0 : 1;
    if (!durationMinutes) return sendJson(res, 400, { error: 'Duration is required' });
    if (!['Computer Based', 'Paper Based', 'Others'].includes(mode)) {
      return sendJson(res, 400, { error: 'Invalid examination mode' });
    }
    run(
      `UPDATE cbt_schedule_subjects SET duration_minutes = ?, exam_date = ?, exam_time = ?, supervisor_id = ?, mode = ?, venue = ?, visible_to_students = ?
       WHERE id = ?`,
      durationMinutes, examDate, examTime, supervisorId, mode, venue, visibleToStudents, id
    );
    return sendJson(res, 200, { ok: true });
  }
  if (req.method === 'DELETE' && cbtScheduleSubjectByIdMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM cbt_schedule_subjects WHERE id = ?', Number(cbtScheduleSubjectByIdMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  const cbtScheduleSubjectStatusMatch = url.pathname.match(/^\/api\/admin\/cbt\/schedule-subjects\/(\d+)\/status$/);
  if (req.method === 'PUT' && cbtScheduleSubjectStatusMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(cbtScheduleSubjectStatusMatch[1]);
    const body = await readJson(req);
    const status = cleanText(body.status);
    if (!['upcoming', 'live', 'closed'].includes(status)) {
      return sendJson(res, 400, { error: 'Invalid status' });
    }
    if (!one('SELECT id FROM cbt_schedule_subjects WHERE id = ?', id)) {
      return sendJson(res, 404, { error: 'Exam entry not found' });
    }
    run('UPDATE cbt_schedule_subjects SET status = ? WHERE id = ?', status, id);
    // opened online while online exams are switched off: it saves, but say pupils can't write it here
    const warning = status === 'live' && !cbtOnlineAllowed()
      ? 'Online exams are switched off, so pupils can\'t write this on the portal. Open it on the exam server, or switch online exams on (E-Class › CBT › Offline CBT (LAN)).'
      : '';
    return sendJson(res, 200, { ok: true, warning });
  }

  // ── E-CLASS: CBT SCORES ─────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/cbt/subject-options') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const classArmId = url.searchParams.get('classArmId') ? Number(url.searchParams.get('classArmId')) : null;
    const sessionLabel = cleanText(url.searchParams.get('session'));
    const termLabel = cleanText(url.searchParams.get('term'));
    if (!classCode) return sendJson(res, 400, { error: 'Class is required' });
    const clauses = ['ss.class_code = ?'];
    const params = [classCode];
    if (classArmId) { clauses.push('ss.class_arm_id = ?'); params.push(classArmId); }
    if (sessionLabel) { clauses.push('sc.session_label = ?'); params.push(sessionLabel); }
    if (termLabel) { clauses.push('sc.term_label = ?'); params.push(termLabel); }
    const rows = all(`
      SELECT ss.id, sub.name AS subjectName, sc.title AS scheduleTitle
      FROM cbt_schedule_subjects ss
      JOIN subjects sub ON sub.id = ss.subject_id
      JOIN cbt_schedules sc ON sc.id = ss.schedule_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY sub.name
    `, ...params);
    return sendJson(res, 200, { options: rows });
  }

  // Read-only grid (students x subjects) of actual CBT submissions for a
  // class within one CBT schedule — auto-filled, nothing typed in here.
  if (req.method === 'GET' && url.pathname === '/api/admin/cbt/gradebook') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const scheduleId = Number(url.searchParams.get('scheduleId'));
    if (!classCode || !scheduleId) return sendJson(res, 400, { error: 'Class and CBT schedule are required' });
    const subjectRows = all(
      `SELECT DISTINCT css.id AS scheduleSubjectId, css.subject_id AS subjectId, s.name AS subjectName, css.status
       FROM cbt_schedule_subjects css
       JOIN subjects s ON s.id = css.subject_id
       WHERE css.schedule_id = ? AND css.class_code = ?
       ORDER BY s.name`,
      scheduleId, classCode
    );
    const students = all('SELECT id, name FROM students WHERE class_code = ? ORDER BY name', classCode);
    const scoreMatrix = {};
    for (const sub of subjectRows) {
      const rows = all(
        'SELECT student_id AS studentId, score, total_marks AS totalMarks FROM cbt_scores WHERE schedule_subject_id = ?',
        sub.scheduleSubjectId
      );
      rows.forEach(r => {
        if (!scoreMatrix[r.studentId]) scoreMatrix[r.studentId] = {};
        scoreMatrix[r.studentId][sub.subjectId] = { score: r.score, totalMarks: r.totalMarks };
      });
    }
    return sendJson(res, 200, { subjects: subjectRows, students, scoreMatrix });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/cbt/scores') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const scheduleSubjectId = Number(url.searchParams.get('scheduleSubjectId'));
    if (!scheduleSubjectId) return sendJson(res, 400, { error: 'A scheduled CBT subject is required' });
    const subjectRow = one('SELECT class_code AS classCode FROM cbt_schedule_subjects WHERE id = ?', scheduleSubjectId);
    if (!subjectRow) return sendJson(res, 404, { error: 'Scheduled CBT subject not found' });
    const rows = all(`
      SELECT st.id AS studentId, st.name, st.initials,
             sc.id AS scoreId, sc.score, sc.total_marks AS totalMarks,
             sc.questions_presented AS questionsPresented, sc.questions_attempted AS questionsAttempted,
             sc.recorded_at AS recordedAt,
             at.submitted_at AS submittedAt
      FROM students st
      LEFT JOIN cbt_scores sc ON sc.student_id = st.id AND sc.schedule_subject_id = ?
      LEFT JOIN cbt_attempts at ON at.student_id = st.id AND at.schedule_subject_id = ?
      WHERE st.class_code = ?
      ORDER BY st.name
    `, scheduleSubjectId, scheduleSubjectId, subjectRow.classCode);
    return sendJson(res, 200, { scores: rows });
  }

  // Admin override: a student's exam is normally locked forever after they
  // submit (one attempt per student per exam). This clears just that one
  // student's attempt for just this one exam so they can sit it again — for
  // a specific documented reason (tech issue, illness, etc.), not a general
  // retake policy.
  const cbtRetakeMatch = url.pathname.match(/^\/api\/admin\/cbt\/schedule-subjects\/(\d+)\/students\/([^/]+)\/retake$/);
  if (req.method === 'POST' && cbtRetakeMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const scheduleSubjectId = Number(cbtRetakeMatch[1]);
    const studentId = decodeURIComponent(cbtRetakeMatch[2]).toUpperCase();
    const attempt = one('SELECT id FROM cbt_attempts WHERE schedule_subject_id = ? AND student_id = ?', scheduleSubjectId, studentId);
    if (!attempt) return sendJson(res, 404, { error: 'This student has no attempt on this exam to reset' });
    run('DELETE FROM cbt_attempts WHERE id = ?', attempt.id);
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/scores') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const scheduleSubjectId = Number(body.scheduleSubjectId);
    const studentId = cleanText(body.studentId).toUpperCase();
    const score = Number(body.score);
    const totalMarks = Number(body.totalMarks) || 100;
    const questionsPresented = body.questionsPresented ? Number(body.questionsPresented) : null;
    const questionsAttempted = body.questionsAttempted ? Number(body.questionsAttempted) : null;
    if (!scheduleSubjectId || !studentId || !Number.isFinite(score)) {
      return sendJson(res, 400, { error: 'Scheduled subject, student, and score are required' });
    }
    if (score < 0 || score > totalMarks) {
      return sendJson(res, 400, { error: `Score must be between 0 and ${totalMarks}` });
    }
    if (!one('SELECT id FROM cbt_schedule_subjects WHERE id = ?', scheduleSubjectId)) {
      return sendJson(res, 400, { error: 'Scheduled CBT subject does not exist' });
    }
    if (!one('SELECT id FROM students WHERE id = ?', studentId)) {
      return sendJson(res, 400, { error: 'Student does not exist' });
    }
    run(`
      INSERT INTO cbt_scores (schedule_subject_id, student_id, score, total_marks, questions_presented, questions_attempted, recorded_by, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(schedule_subject_id, student_id) DO UPDATE SET
        score = excluded.score, total_marks = excluded.total_marks,
        questions_presented = excluded.questions_presented, questions_attempted = excluded.questions_attempted,
        recorded_by = excluded.recorded_by, recorded_at = excluded.recorded_at
    `, scheduleSubjectId, studentId, score, totalMarks, questionsPresented, questionsAttempted, user.id, new Date().toISOString());
    return sendJson(res, 200, { ok: true });
  }

  const cbtScoreMatch = url.pathname.match(/^\/api\/admin\/cbt\/scores\/(\d+)$/);
  if (req.method === 'DELETE' && cbtScoreMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM cbt_scores WHERE id = ?', Number(cbtScoreMatch[1]));
    return sendJson(res, 200, { ok: true });
  }

  // Upload CBT scores into the Results Grade Book, rescaled to a score division's max
  // mark. Only ever writes exam_score (never ca_score), so it can't silently clobber
  // a teacher's continuous-assessment entries.
  if (req.method === 'POST' && url.pathname === '/api/admin/cbt/scores/upload-to-gradebook') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const scheduleSubjectId = Number(body.scheduleSubjectId);
    const examType = cleanText(body.examType);
    const rescaleTotal = body.rescaleTotal ? Number(body.rescaleTotal) : null;
    if (!scheduleSubjectId || !validateExamType(examType)) {
      return sendJson(res, 400, { error: 'Scheduled CBT subject and exam type are required' });
    }
    const subjectRow = one(
      'SELECT class_code AS classCode, subject_id AS subjectId FROM cbt_schedule_subjects WHERE id = ?',
      scheduleSubjectId
    );
    if (!subjectRow) return sendJson(res, 404, { error: 'Scheduled CBT subject not found' });
    const assignment = one(
      'SELECT id, teacher_id AS teacherId FROM teacher_assignments WHERE class_code = ? AND subject_id = ? LIMIT 1',
      subjectRow.classCode, subjectRow.subjectId
    );
    if (!assignment) {
      return sendJson(res, 400, { error: 'No teacher is assigned to this class/subject yet — assign one in Result Settings first' });
    }
    const division = one(
      'SELECT name, max_mark AS maxMark FROM score_divisions WHERE class_code = ? AND exam_type = ? AND enabled = 1 ORDER BY sort_order LIMIT 1',
      subjectRow.classCode, examType
    );
    const targetMax = rescaleTotal || division?.maxMark || 100;
    const academic = activeAcademic();
    if (!academic) return sendJson(res, 400, { error: 'No active academic session/term is set' });

    const scores = all(
      'SELECT student_id AS studentId, score, total_marks AS totalMarks FROM cbt_scores WHERE schedule_subject_id = ?',
      scheduleSubjectId
    );
    if (!scores.length) return sendJson(res, 400, { error: 'No CBT scores recorded yet for this subject' });

    let batchId;
    db.exec('BEGIN');
    try {
      const existingBatch = one(
        'SELECT id FROM result_batches WHERE academic_id = ? AND assignment_id = ? AND exam_type = ?',
        academic.id, assignment.id, examType
      );
      if (existingBatch) {
        batchId = existingBatch.id;
      } else {
        const created = run(
          `INSERT INTO result_batches (academic_id, assignment_id, teacher_id, class_code, subject_id, exam_type, saved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          academic.id, assignment.id, assignment.teacherId, subjectRow.classCode, subjectRow.subjectId, examType, new Date().toISOString()
        );
        batchId = created.lastInsertRowid;
      }
      const upsert = db.prepare(`
        INSERT INTO result_entries (batch_id, student_id, ca_score, exam_score, total_score)
        VALUES (?, ?, 0, ?, ?)
        ON CONFLICT(batch_id, student_id) DO UPDATE SET
          exam_score = excluded.exam_score,
          total_score = ca_score + excluded.exam_score
      `);
      scores.forEach(s => {
        const rescaled = Math.round((s.score / s.totalMarks) * targetMax);
        upsert.run(batchId, s.studentId, rescaled, rescaled);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true, uploaded: scores.length, batchId });
  }

  const staffUpdateMatch = url.pathname.match(/^\/api\/admin\/staff\/([^/]+)$/);
  if (req.method === 'PUT' && staffUpdateMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const staffId = decodeURIComponent(staffUpdateMatch[1]).trim().toUpperCase();
    const existing = one("SELECT id, role, teacher_type AS teacherType, photo_path AS photoPath, COALESCE(password_unset, 0) AS noPassword FROM users WHERE id = ? AND role IN ('teacher', 'admin', 'staff')", staffId);
    if (!existing) return sendJson(res, 404, { error: 'Staff member not found' });
    const form = readStaffForm(await readJson(req));
    if (form.error) return sendJson(res, 400, { error: form.error });
    const { role, teacherType, name, firstName, initials, profile } = form;
    let newStaffId = form.id || staffId;
    // non-teaching staff (e.g. an Accountant / Bursary Officer) are staff, not admins or teachers: STF- ID
    if (isNonTeachingStaff(role, form.staffType) && NOT_STAFF_ID.test(newStaffId)) newStaffId = nextStaffUserId('staff');
    // only a new ID is checked, so older records with other IDs can still be saved
    if (newStaffId !== staffId && !/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(newStaffId)) return sendJson(res, 400, { error: 'Staff ID may only use letters, numbers and dashes' });
    if (newStaffId !== staffId && one('SELECT id FROM users WHERE id = ?', newStaffId)) {
      return sendJson(res, 409, { error: 'That staff ID is already in use' });
    }
    if (staffId === user.id && role !== 'admin') {
      return sendJson(res, 400, { error: 'You cannot remove admin access from your own account' });
    }
    // an Accountant / Bursary account is limited to Finance, so it can't be the owner's or your own
    if (form.staffType === 'accountant' && (staffId === user.id || staffId === ownerAdminId())) {
      return sendJson(res, 400, { error: staffId === user.id ? 'You cannot change your own account to Accountant / Bursary Officer' : 'The school owner account cannot be an Accountant / Bursary Officer' });
    }
    if (staffId !== user.id) {
      const guard = adminGuard(user, staffId);
      if (guard) return sendJson(res, 403, { error: guard });
    }
    if (role === 'admin' && form.staffType !== 'accountant' && existing.role !== 'admin' && adminLevel(user) === 'admin') {
      return sendJson(res, 403, { error: 'Only a super admin can make someone an administrator' });
    }
    const wasOwner = staffId === ownerAdminId();
    // Moving a records-only staff member to a sign-in type needs a password.
    let password = form.password;
    let generatedPassword = null;
    if (role === 'staff') password = '';
    else if (form.autoPassword) password = generatedPassword = String(crypto.randomInt(100000, 1000000));
    else if ((existing.role === 'staff' || existing.noPassword) && !password) {
      return sendJson(res, 400, { error: 'Enter a password or tick Auto Generate Password so they can sign in' });
    }
    const assignmentCount = one('SELECT COUNT(*) AS count FROM teacher_assignments WHERE teacher_id = ?', staffId).count;
    if (existing.role === 'teacher' && role !== 'teacher' && assignmentCount > 0) {
      return sendJson(res, 400, { error: 'Remove this teacher from result assignments before changing their staff type' });
    }
    if (existing.role === 'teacher' && role === 'teacher' && existing.teacherType !== teacherType) {
      const classArmCount = one('SELECT COUNT(*) AS count FROM class_arms WHERE form_teacher_id = ?', staffId).count;
      const classSubjectCount = one(
        `SELECT COUNT(*) AS count FROM class_subjects
         WHERE teacher_in_charge_id = ? OR (',' || COALESCE(assisting_teacher_ids, '') || ',') LIKE ?`,
        staffId,
        `%,${staffId},%`
      ).count;
      if (assignmentCount || classArmCount || classSubjectCount) {
        return sendJson(res, 400, { error: 'Remove this teacher’s class or subject assignments before changing their role' });
      }
    }
    let photoPath = existing.photoPath;
    try {
      if (form.photoDataUrl) photoPath = saveDataUrl(form.photoDataUrl, `photo-${newStaffId}`);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    const cols = Object.keys(profile);

    db.exec('BEGIN IMMEDIATE');
    try {
      if (newStaffId !== staffId) moveUserReferences(staffId, newStaffId);
      run(
        `UPDATE users
         SET id = ?, role = ?, name = ?, first_name = ?, initials = ?, teacher_type = ?, chip = ?, photo_path = ?,
             ${cols.map(col => `${col} = ?`).join(', ')}
             ${password ? ', password = ?, password_unset = 0' : ''}
         WHERE id = ?`,
        newStaffId, role, name, firstName, initials,
        role === 'teacher' ? teacherType : null, role === 'teacher' ? name.toUpperCase() : null, photoPath,
        ...cols.map(col => profile[col]),
        ...(password ? [hashPassword(password)] : []),
        staffId
      );
      if (wasOwner && newStaffId !== staffId) setMeta('owner_admin_id', newStaffId);
      if (role !== 'admin') run('UPDATE users SET super_admin = 0 WHERE id = ?', newStaffId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return sendJson(res, 200, { ok: true, id: newStaffId, generatedPassword, setup: adminSetupPayload() });
  }

  // Staff Profile › Password Update: a temporary password the staff member must change
  const staffPasswordMatch = url.pathname.match(/^\/api\/admin\/staff\/([^/]+)\/password$/);
  if (req.method === 'POST' && staffPasswordMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const staffId = decodeURIComponent(staffPasswordMatch[1]).trim().toUpperCase();
    const staff = one("SELECT * FROM users WHERE id = ? AND role IN ('teacher', 'admin', 'staff')", staffId);
    if (!staff) return sendJson(res, 404, { error: 'Staff member not found' });
    if (staff.role === 'staff') return sendJson(res, 400, { error: 'This staff member has no portal login' });
    if (staffId === user.id) return sendJson(res, 400, { error: 'Change your own password from your Profile page' });
    const guard = adminGuard(user, staffId);
    if (guard) return sendJson(res, 403, { error: guard });
    const body = await readJson(req);
    let password = String(body.value ?? '');
    let generatedPassword = null;
    if (body.generate) {
      do password = crypto.randomBytes(6).toString('base64').replace(/[^A-Za-z]/g, '').slice(0, 5) + crypto.randomInt(100, 1000);
      while (security.passwordProblem(password, staff));
      generatedPassword = password;
    } else {
      if (password !== String(body.confirm ?? '')) return sendJson(res, 400, { error: 'The two entries do not match' });
      const problem = security.passwordProblem(password, staff);
      if (problem) return sendJson(res, 400, { error: problem });
    }
    // (the password_reset trigger marks it as set by an admin: changed at next sign-in)
    run('UPDATE users SET password = ?, password_unset = 0 WHERE id = ?', hashPassword(password), staffId);
    run('DELETE FROM sessions WHERE user_id = ?', staffId);
    security.audit(req, user, 'Set a staff password', `${staff.name} (${staffId})`);
    return sendJson(res, 200, { ok: true, generatedPassword, setup: adminSetupPayload() });
  }

  // Make / remove super admin: only the main super admin may do this
  const superAdminMatch = url.pathname.match(/^\/api\/admin\/staff\/([^/]+)\/super-admin$/);
  if (req.method === 'PUT' && superAdminMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    if (adminLevel(user) !== 'owner') return sendJson(res, 403, { error: 'Only the main super admin can make or remove super admins' });
    const targetId = decodeURIComponent(superAdminMatch[1]).trim().toUpperCase();
    const level = adminLevel(targetId);
    if (!level) return sendJson(res, 400, { error: 'Only administrators can be made super admins. Change their staff type to Administrator first.' });
    if (level === 'owner') return sendJson(res, 400, { error: 'The main super admin is always a super admin' });
    const on = !!(await readJson(req)).on;
    run('UPDATE users SET super_admin = ? WHERE id = ?', on ? 1 : 0, targetId);
    return sendJson(res, 200, { ok: true, adminLevel: adminLevel(targetId), setup: adminSetupPayload() });
  }

  // Reset a staff member's password: a new one is made and shown to the admin once; the
  // staff member is signed out and chooses their own when they next sign in
  const resetPasswordMatch = url.pathname.match(/^\/api\/admin\/staff\/([^/]+)\/reset-password$/);
  if (req.method === 'POST' && resetPasswordMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const targetId = decodeURIComponent(resetPasswordMatch[1]).trim().toUpperCase();
    const target = one("SELECT id, role, name FROM users WHERE id = ? AND role <> 'student'", targetId);
    if (!target) return sendJson(res, 404, { error: 'Staff account not found' });
    if (targetId === user.id) return sendJson(res, 400, { error: 'Change your own password under My Account' });
    if (target.role === 'staff') return sendJson(res, 400, { error: "This staff member doesn't sign in, so they have no password" });
    const guard = adminGuard(user, targetId);
    if (guard) return sendJson(res, 403, { error: guard });
    // no 0/O or 1/l/I, so it reads out clearly
    const letters = 'abcdefghjkmnpqrstuvwxyz', digits = '23456789';
    const password = Array.from({ length: 4 }, () => letters[crypto.randomInt(letters.length)]).join('') +
      Array.from({ length: 4 }, () => digits[crypto.randomInt(digits.length)]).join('');
    run('UPDATE users SET password = ?, password_unset = 0, reset_token = NULL, reset_token_expires = NULL WHERE id = ?', hashPassword(password), targetId);
    run('DELETE FROM sessions WHERE user_id = ?', targetId);
    security.audit(req, user, 'Reset a staff password', `${target.name} (${targetId})`);
    return sendJson(res, 200, { ok: true, password, setup: adminSetupPayload() });
  }

  const staffDeleteMatch = url.pathname.match(/^\/api\/admin\/staff\/([^/]+)$/);
  if (req.method === 'DELETE' && staffDeleteMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const staffId = decodeURIComponent(staffDeleteMatch[1]).trim().toUpperCase();
    if (staffId === user.id) return sendJson(res, 400, { error: 'You cannot delete your own account' });
    // Admin accounts follow the admin levels: super admins remove ordinary
    // admins, only the main super admin removes super admins, nobody removes the main one
    const teacher = one("SELECT id FROM users WHERE id = ? AND role IN ('teacher', 'staff', 'admin')", staffId);
    if (!teacher) return sendJson(res, 404, { error: 'Staff member not found' });
    const guard = adminGuard(user, staffId);
    if (guard) return sendJson(res, 403, { error: guard });
    db.exec('BEGIN IMMEDIATE');
    try {
      run('DELETE FROM sessions WHERE user_id = ?', staffId);
      run("DELETE FROM users WHERE id = ? AND role IN ('teacher', 'staff', 'admin')", staffId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (String(err.message).includes('FOREIGN KEY constraint failed')) {
        return sendJson(res, 409, { error: 'This staff member is linked to school records. Reassign or remove those references before deleting them.' });
      }
      throw err;
    }
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/staff') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const form = readStaffForm(await readJson(req));
    if (form.error) return sendJson(res, 400, { error: form.error });
    const { role, teacherType, name, firstName, initials, profile, classCode } = form;
    if (role === 'admin' && form.staffType !== 'accountant' && adminLevel(user) === 'admin') {
      return sendJson(res, 403, { error: 'Only a super admin can add an administrator' });
    }
    if (!profile.email) return sendJson(res, 400, { error: 'Email is required' });
    if (role === 'teacher' && teacherType === 'class_teacher' && !classCode) {
      return sendJson(res, 400, { error: 'Choose a class for this Class Teacher' });
    }
    const id = form.id || nextStaffUserId(role, form.staffType);
    if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(id)) return sendJson(res, 400, { error: 'Staff ID may only use letters, numbers and dashes' });
    if (isNonTeachingStaff(role, form.staffType) && NOT_STAFF_ID.test(id)) return sendJson(res, 400, { error: 'Non-teaching staff (e.g. Accountants / Bursary Officers) get STF- IDs: leave Staff ID blank for the next one' });
    if (one('SELECT id FROM users WHERE id = ?', id)) return sendJson(res, 409, { error: 'A staff member with that ID already exists' });
    // Records-only staff never sign in, so they get an unguessable password nobody sees.
    let generatedPassword = null;
    let password = form.password;
    if (role === 'staff') password = crypto.randomBytes(24).toString('hex');
    else if (form.autoPassword || !password) {
      if (!form.autoPassword) return sendJson(res, 400, { error: 'Enter a password or tick Auto Generate Password' });
      password = generatedPassword = String(crypto.randomInt(100000, 1000000));
    }

    let photoPath = null;
    try {
      if (form.photoDataUrl) photoPath = saveDataUrl(form.photoDataUrl, `photo-${id}`);
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    const cols = Object.keys(profile);
    db.exec('BEGIN IMMEDIATE');
    try {
      run(
        `INSERT INTO users (id, role, password, name, first_name, initials, teacher_type, chip, photo_path, ${cols.join(', ')})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${cols.map(() => '?').join(', ')})`,
        id, role, hashPassword(password), name, firstName, initials,
        role === 'teacher' ? teacherType : null, role === 'teacher' ? name.toUpperCase() : null, photoPath,
        ...cols.map(col => profile[col])
      );
      if (role === 'teacher' && teacherType === 'class_teacher') {
        const assignment = assignClassTeacherToClass(id, classCode, true);
        if (assignment.error) throw Object.assign(new Error(assignment.error), { status: 400 });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (err.status === 400) return sendJson(res, 400, { error: err.message });
      throw err;
    }

    return sendJson(res, 201, {
      ok: true,
      id,
      generatedPassword,
      setup: adminSetupPayload(),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/class-teacher-assignments') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const teacherId = cleanText(body.teacherId).toUpperCase();
    const classCode = cleanText(body.classCode).toUpperCase();
    const result = assignClassTeacherToClass(teacherId, classCode);
    if (result.error) return sendJson(res, 400, { error: result.error });
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  // ── Staff list: Action on Selected ──
  if (req.method === 'POST' && url.pathname === '/api/admin/staff/bulk') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const action = cleanText(body.action);
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(id => cleanText(id).toUpperCase()).filter(Boolean))];
    if (!['activate', 'deactivate', 'archive', 'restore'].includes(action)) return sendJson(res, 400, { error: 'Choose an action' });
    if (!ids.length) return sendJson(res, 400, { error: 'Tick at least one staff member first' });
    let done = 0;
    const skipped = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        const staff = one("SELECT id, name, role FROM users WHERE id = ? AND role IN ('teacher', 'admin', 'staff')", id);
        if (!staff) { skipped.push(`${id}: not found`); continue; }
        if (id === user.id && action !== 'restore' && action !== 'activate') { skipped.push(`${staff.name}: that's your own account`); continue; }
        const guard = id === user.id ? null : adminGuard(user, id);
        if (guard) { skipped.push(`${staff.name}: ${guard.toLowerCase()}`); continue; }
        if ((action === 'activate' || action === 'deactivate') && staff.role === 'staff') { skipped.push(`${staff.name}: has no portal login`); continue; }
        if (action === 'activate') run('UPDATE users SET active = 1 WHERE id = ?', id);
        if (action === 'deactivate') { run('UPDATE users SET active = 0 WHERE id = ?', id); run('DELETE FROM sessions WHERE user_id = ?', id); }
        // archiving also signs them out and switches off their login
        if (action === 'archive') { run('UPDATE users SET archived = 1, active = 0 WHERE id = ?', id); run('DELETE FROM sessions WHERE user_id = ?', id); }
        if (action === 'restore') run('UPDATE users SET archived = 0 WHERE id = ?', id);
        done++;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true, done, skipped, setup: adminSetupPayload() });
  }

  // ── Staff Designations manager ──
  const designationMatch = url.pathname.match(/^\/api\/admin\/staff-designations\/(\d+)$/);
  if ((req.method === 'PUT' || req.method === 'DELETE') && designationMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const existing = one('SELECT id, name FROM staff_designations WHERE id = ?', Number(designationMatch[1]));
    if (!existing) return sendJson(res, 404, { error: 'Designation not found' });
    if (req.method === 'DELETE') {
      run('DELETE FROM staff_designations WHERE id = ?', existing.id);
      return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
    }
    const name = cleanText((await readJson(req)).name).slice(0, 80);
    if (!name) return sendJson(res, 400, { error: 'Enter a designation name' });
    const clash = one('SELECT id FROM staff_designations WHERE name = ? AND id != ?', name, existing.id);
    if (clash) return sendJson(res, 409, { error: 'That designation already exists' });
    db.exec('BEGIN IMMEDIATE');
    try {
      run('UPDATE staff_designations SET name = ? WHERE id = ?', name, existing.id);
      // staff who had the old name follow the rename
      run('UPDATE users SET designation = ? WHERE designation = ? COLLATE NOCASE', name, existing.name);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  // ── Bulk Import: template ──
  if (req.method === 'GET' && url.pathname === '/api/admin/staff/template.xlsx') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const typeLabels = STAFF_TYPES.map(([, label]) => label);
    const file = xlsxWorkbook('Staff', STAFF_IMPORT_COLUMNS.map(([label]) => label), [], {
      required: STAFF_IMPORT_COLUMNS.map(([, , required]) => required),
      lists: { 0: typeLabels, 5: ['Male', 'Female'], 23: ['Class Teacher', 'Subject Teacher'] },
      blankRows: 200,
    });
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="Staff-Import-Template.xlsx"',
      'Content-Length': file.length,
    });
    return res.end(file);
  }

  // ── Bulk Import: upload ──
  if (req.method === 'POST' && url.pathname === '/api/admin/staff/import') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const match = cleanText(body.fileDataUrl).match(/^data:[^;]*;base64,(.+)$/);
    if (!match) return sendJson(res, 400, { error: 'Choose the staff spreadsheet (.xlsx) file' });
    const defaultPassword = cleanText(body.defaultPassword);
    if (defaultPassword && defaultPassword.length < 4) return sendJson(res, 400, { error: 'The default password must be at least 4 characters' });
    let headers;
    let rows;
    try {
      ({ headers, rows } = parseXlsxFirstSheet(Buffer.from(match[1], 'base64')));
    } catch (err) {
      return sendJson(res, 400, { error: `Could not read this file: ${err.message}` });
    }
    const key = h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const keys = headers.map(key);
    const col = Object.fromEntries(STAFF_IMPORT_COLUMNS.map(([label, field]) => [field, keys.indexOf(key(label))]));
    if (col.staffType === -1 || col.firstName === -1 || col.email === -1) {
      return sendJson(res, 400, { error: 'This is not the staff import template — Staff Type, First Name and Email columns are missing. Download the template and use it.' });
    }
    if (rows.length > 500) return sendJson(res, 400, { error: 'Import at most 500 staff at a time' });
    const typeByLabel = Object.fromEntries(STAFF_TYPES.flatMap(([value, label]) => [[key(label), value], [key(value), value]]));
    typeByLabel[key('Accountant')] = 'accountant';
    typeByLabel[key('General Staff')] = 'general_staff';
    typeByLabel[key('Admin')] = 'admin';
    const created = [];
    const errors = [];
    rows.forEach((row, r) => {
      const rowNo = r + 2;
      const value = field => {
        const i = col[field];
        if (i === undefined || i === -1) return '';
        const raw = row[i];
        return ['dob', 'dateOfAppointment', 'dateStarted'].includes(field) ? spreadsheetDate(raw) : cleanText(raw);
      };
      const form = readStaffForm({
        ...Object.fromEntries(STAFF_IMPORT_COLUMNS.map(([, field]) => [field, value(field)])),
        staffType: typeByLabel[key(value('staffType'))] || '',
        teacherType: /class/i.test(value('teacherType')) ? 'class_teacher' : 'subject_teacher',
      });
      if (form.error) return errors.push({ row: rowNo, message: form.error });
      const { role, teacherType, name, firstName, initials, profile } = form;
      if (role === 'admin' && form.staffType !== 'accountant' && adminLevel(user) === 'admin') return errors.push({ row: rowNo, message: 'Only a super admin can add an administrator' });
      if (!profile.email) return errors.push({ row: rowNo, message: 'Email is required' });
      const classCode = cleanText(value('classCode')).toUpperCase();
      if (role === 'teacher' && teacherType === 'class_teacher' && !classCode) return errors.push({ row: rowNo, message: 'Class Teacher needs a Class' });
      const id = form.id || nextStaffUserId(role, form.staffType);
      if (!/^[A-Z0-9][A-Z0-9-]{1,29}$/.test(id)) return errors.push({ row: rowNo, message: `Staff ID "${id}" may only use letters, numbers and dashes` });
      if (isNonTeachingStaff(role, form.staffType) && NOT_STAFF_ID.test(id)) return errors.push({ row: rowNo, message: `Non-teaching staff get STF- IDs, not ${id}` });
      if (one('SELECT id FROM users WHERE id = ?', id)) return errors.push({ row: rowNo, message: `Staff ID ${id} already exists` });
      // records-only staff never sign in; sign-in staff get the default password, or a generated one shown once
      const generated = role !== 'staff' && !defaultPassword ? String(crypto.randomInt(100000, 1000000)) : null;
      const password = role === 'staff' ? crypto.randomBytes(24).toString('hex') : defaultPassword || generated;
      const cols = Object.keys(profile);
      db.exec('BEGIN IMMEDIATE');
      try {
        run(
          `INSERT INTO users (id, role, password, name, first_name, initials, teacher_type, chip, ${cols.join(', ')})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${cols.map(() => '?').join(', ')})`,
          id, role, hashPassword(password), name, firstName, initials,
          role === 'teacher' ? teacherType : null, role === 'teacher' ? name.toUpperCase() : null,
          ...cols.map(c => profile[c])
        );
        if (role === 'teacher' && teacherType === 'class_teacher') {
          const assignment = assignClassTeacherToClass(id, classCode, true);
          if (assignment.error) throw Object.assign(new Error(assignment.error), { rowError: true });
        }
        db.exec('COMMIT');
        created.push({ row: rowNo, id, name, type: STAFF_TYPES.find(([k]) => k === form.staffType)?.[1], password: generated });
      } catch (err) {
        db.exec('ROLLBACK');
        if (!err.rowError) throw err;
        errors.push({ row: rowNo, message: err.message });
      }
    });
    if (!created.length && !errors.length) return sendJson(res, 400, { error: 'The spreadsheet has no staff rows' });
    return sendJson(res, 200, { ok: true, created, errors, setup: adminSetupPayload() });
  }

  // ── Export List → XLSX (the page sends the rows it is showing) ──
  if (req.method === 'POST' && url.pathname === '/api/admin/staff/export.xlsx') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const headers = (Array.isArray(body.headers) ? body.headers : []).map(h => cleanText(h).slice(0, 80));
    const rows = (Array.isArray(body.rows) ? body.rows : []).slice(0, 5000)
      .map(row => (Array.isArray(row) ? row : []).slice(0, headers.length).map(v => String(v ?? '').slice(0, 2000)));
    if (!headers.length) return sendJson(res, 400, { error: 'Nothing to export' });
    const file = xlsxWorkbook(cleanText(body.sheetName).slice(0, 31) || 'Staff', headers, rows, {});
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="staff-employees.xlsx"',
      'Content-Length': file.length,
    });
    return res.end(file);
  }

  // Add Staff → Designation → "+ Add New"
  if (req.method === 'POST' && url.pathname === '/api/admin/staff-designations') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const name = cleanText((await readJson(req)).name).slice(0, 80);
    if (!name) return sendJson(res, 400, { error: 'Enter a designation name' });
    run('INSERT OR IGNORE INTO staff_designations (name) VALUES (?)', name);
    const saved = one('SELECT name FROM staff_designations WHERE name = ?', name).name;
    return sendJson(res, 200, { ok: true, name: saved, designations: all('SELECT name FROM staff_designations ORDER BY name').map(row => row.name) });
  }

  if ((req.method === 'POST' || req.method === 'DELETE') && url.pathname === '/api/admin/subject-teacher-assignments') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    if (req.method === 'POST') {
      const body = await readJson(req);
      const teacherId = cleanText(body.teacherId).toUpperCase();
      const subjectId = Number(body.subjectId);
      const result = assignSubjectTeacherAcrossClasses(teacherId, subjectId, Array.isArray(body.classCodes) ? body.classCodes : null);
      if (result.error) return sendJson(res, 400, { error: result.error });
      return sendJson(res, 200, { ok: true, ...result, setup: adminSetupPayload() });
    }
    // one class (classCode), or every class the teacher has the subject in
    const teacherId = cleanText(url.searchParams.get('teacherId')).toUpperCase();
    const subjectId = Number(url.searchParams.get('subjectId'));
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const hasSavedResults = one(
      `SELECT COUNT(*) AS count FROM result_batches
       WHERE assignment_id IN (SELECT id FROM teacher_assignments WHERE teacher_id = ? AND subject_id = ? AND teacher_type = 'subject_teacher' AND (? = '' OR class_code = ?))`,
      teacherId,
      subjectId,
      classCode,
      classCode
    ).count;
    if (hasSavedResults) return sendJson(res, 409, { error: 'This subject has saved results. Reassign it to another Subject Teacher instead of removing it.' });
    run("DELETE FROM teacher_assignments WHERE teacher_id = ? AND subject_id = ? AND teacher_type = 'subject_teacher' AND (? = '' OR class_code = ?)", teacherId, subjectId, classCode, classCode);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  // The Class Teacher Subjects table: which subjects the class teacher handles in a class
  if (req.method === 'POST' && url.pathname === '/api/admin/class-teacher-subjects') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const result = setClassTeacherSubjects(cleanText(body.classCode).toUpperCase(), body.subjectIds, body.handover || {});
    if (result.error) return sendJson(res, 400, { error: result.error });
    return sendJson(res, 200, { ok: true, notes: result.notes, setup: adminSetupPayload() });
  }

  if ((req.method === 'POST' || req.method === 'PUT') && url.pathname === '/api/admin/teacher-assignments') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const teacherId = String(body.teacherId || '').trim().toUpperCase();
    const teacherType = String(body.teacherType || '');
    const classCode = String(body.classCode || '').trim().toUpperCase();
    const subjectId = Number(body.subjectId);
    if (!['class_teacher', 'subject_teacher'].includes(teacherType)) {
      return sendJson(res, 400, { error: 'Teacher type is required' });
    }
    const result = teacherType === 'class_teacher'
      ? assignClassTeacherToClass(teacherId, classCode)
      : assignSubjectTeacherAcrossClasses(teacherId, subjectId, Array.isArray(body.classCodes) ? body.classCodes : null);
    if (result.error) return sendJson(res, 400, { error: result.error });
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  const deleteMatch = url.pathname.match(/^\/api\/admin\/teacher-assignments\/(\d+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const assignment = one('SELECT teacher_id AS teacherId, subject_id AS subjectId, teacher_type AS teacherType FROM teacher_assignments WHERE id = ?', Number(deleteMatch[1]));
    if (!assignment) return sendJson(res, 404, { error: 'Teacher assignment not found' });
    if (assignment.teacherType === 'class_teacher') {
      return sendJson(res, 400, { error: 'Class Teacher core assignments are managed through the class assignment form' });
    }
    const hasSavedResults = one(
      `SELECT COUNT(*) AS count FROM result_batches
       WHERE assignment_id IN (SELECT id FROM teacher_assignments WHERE teacher_id = ? AND subject_id = ? AND teacher_type = 'subject_teacher')`,
      assignment.teacherId,
      assignment.subjectId
    ).count;
    if (hasSavedResults) return sendJson(res, 409, { error: 'This subject has saved results. Reassign it to another Subject Teacher instead of removing it.' });
    run("DELETE FROM teacher_assignments WHERE teacher_id = ? AND subject_id = ? AND teacher_type = 'subject_teacher'", assignment.teacherId, assignment.subjectId);
    return sendJson(res, 200, {
      ok: true,
      setup: adminSetupPayload(),
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/classes') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const code = cleanText(body.code).toUpperCase();
    const label = cleanText(body.label);
    const category = cleanText(body.category) || null;
    if (!code || !label) return sendJson(res, 400, { error: 'Class code and label are required' });
    try {
      run('INSERT INTO classes (code, label, category) VALUES (?, ?, ?)', code, label, category);
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'A class with that code already exists' });
      }
      throw err;
    }
    return sendJson(res, 201, { ok: true, setup: adminSetupPayload() });
  }

  const classUpdateMatch = url.pathname.match(/^\/api\/admin\/classes\/([^/]+)$/);
  if (req.method === 'PUT' && classUpdateMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const code = decodeURIComponent(classUpdateMatch[1]).trim().toUpperCase();
    const existing = one('SELECT code FROM classes WHERE code = ?', code);
    if (!existing) return sendJson(res, 404, { error: 'Class not found' });
    const body = await readJson(req);
    const label = cleanText(body.label);
    const category = cleanText(body.category) || null;
    if (!label) return sendJson(res, 400, { error: 'Class label is required' });
    run('UPDATE classes SET label = ?, category = ? WHERE code = ?', label, category, code);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'DELETE' && classUpdateMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const code = decodeURIComponent(classUpdateMatch[1]).trim().toUpperCase();
    // Counts every student ever linked to this class, active or not — a
    // graduated/left student keeps their class_code, so this also blocks
    // deleting a class that alumni still belong to. Archiving is the only
    // way to retire a class that has ever had students; deletion stays
    // reserved for a class that was created by mistake and never used.
    const studentCount = one('SELECT COUNT(*) AS count FROM students WHERE class_code = ?', code).count;
    if (studentCount > 0) {
      return sendJson(res, 400, { error: 'This class has students (current or past) linked to it and cannot be deleted — archive it instead to hide it without losing their records' });
    }
    run('DELETE FROM class_arms WHERE class_code = ?', code);
    run('DELETE FROM classes WHERE code = ?', code);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'PUT' && url.pathname.match(/^\/api\/admin\/classes\/[^/]+\/archive$/)) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const code = decodeURIComponent(url.pathname.split('/')[4]).trim().toUpperCase();
    const existing = one('SELECT archived FROM classes WHERE code = ?', code);
    if (!existing) return sendJson(res, 404, { error: 'Class not found' });
    run('UPDATE classes SET archived = ? WHERE code = ?', existing.archived ? 0 : 1, code);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/class-categories') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const name = cleanText(body.name);
    if (!name) return sendJson(res, 400, { error: 'Category name is required' });
    run('INSERT OR IGNORE INTO class_categories (name) VALUES (?)', name);
    return sendJson(res, 201, { ok: true, setup: adminSetupPayload() });
  }

  const categoryDeleteMatch = url.pathname.match(/^\/api\/admin\/class-categories\/([^/]+)$/);
  if (req.method === 'DELETE' && categoryDeleteMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const name = decodeURIComponent(categoryDeleteMatch[1]).trim();
    const inUse = one('SELECT COUNT(*) AS count FROM classes WHERE category = ?', name).count;
    if (inUse > 0) return sendJson(res, 400, { error: 'Reassign classes using this category before deleting it' });
    run('DELETE FROM class_categories WHERE name = ?', name);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/class-arms') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const classCode = cleanText(body.classCode).toUpperCase();
    const name = cleanText(body.name);
    const formTeacherId = cleanText(body.formTeacherId).toUpperCase() || null;
    if (!classCode || !name) return sendJson(res, 400, { error: 'Class and arm name are required' });
    const cls = one('SELECT code FROM classes WHERE code = ?', classCode);
    if (!cls) return sendJson(res, 400, { error: 'Class does not exist' });
    try {
      run(
        'INSERT INTO class_arms (class_code, name, form_teacher_id) VALUES (?, ?, ?)',
        classCode,
        name,
        formTeacherId
      );
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'That class already has an arm with this name' });
      }
      throw err;
    }
    return sendJson(res, 201, { ok: true, setup: adminSetupPayload() });
  }

  const classArmMatch = url.pathname.match(/^\/api\/admin\/class-arms\/(\d+)$/);
  if (req.method === 'PUT' && classArmMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(classArmMatch[1]);
    const existing = one('SELECT id FROM class_arms WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Class arm not found' });
    const body = await readJson(req);
    const name = cleanText(body.name);
    const formTeacherId = cleanText(body.formTeacherId).toUpperCase() || null;
    if (!name) return sendJson(res, 400, { error: 'Class arm name is required' });
    if (formTeacherId && !one("SELECT id FROM users WHERE id = ? AND role = 'teacher' AND teacher_type = 'class_teacher'", formTeacherId)) {
      return sendJson(res, 400, { error: 'A class form teacher must have the Class Teacher role' });
    }
    run('UPDATE class_arms SET name = ?, form_teacher_id = ? WHERE id = ?', name, formTeacherId, id);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'DELETE' && classArmMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    run('DELETE FROM class_arms WHERE id = ?', Number(classArmMatch[1]));
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/subjects') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const name = cleanText(body.name);
    const code = cleanText(body.code) || null;
    const type = cleanText(body.type) || null;
    if (!name) return sendJson(res, 400, { error: 'Subject name is required' });
    try {
      run('INSERT INTO subjects (name, code, type) VALUES (?, ?, ?)', name, code, type);
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'A subject with that name already exists' });
      }
      throw err;
    }
    return sendJson(res, 201, { ok: true, setup: adminSetupPayload() });
  }

  const subjectMatch = url.pathname.match(/^\/api\/admin\/subjects\/(\d+)$/);
  if (req.method === 'PUT' && subjectMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(subjectMatch[1]);
    const existing = one('SELECT id FROM subjects WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Subject not found' });
    const body = await readJson(req);
    const name = cleanText(body.name);
    const code = cleanText(body.code) || null;
    const type = cleanText(body.type) || null;
    if (!name) return sendJson(res, 400, { error: 'Subject name is required' });
    try {
      run('UPDATE subjects SET name = ?, code = ?, type = ? WHERE id = ?', name, code, type, id);
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'A subject with that name already exists' });
      }
      throw err;
    }
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'DELETE' && subjectMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(subjectMatch[1]);
    const subject = one('SELECT id, name FROM subjects WHERE id = ?', id);
    if (!subject) return sendJson(res, 404, { error: 'Subject not found' });
    const usage = subjectUsage(id);
    if ((usage.questions || usage.scores) && url.searchParams.get('force') !== '1') {
      return sendJson(res, 409, { needsConfirm: true, ...usage });
    }
    // deleting regardless takes the subject's questions, scores and timetable entries with it
    db.exec('BEGIN IMMEDIATE');
    try {
      run('DELETE FROM result_batches WHERE subject_id = ?', id);
      run('DELETE FROM teacher_assignments WHERE subject_id = ?', id);
      run('DELETE FROM cbt_questions WHERE subject_id = ?', id);
      run('DELETE FROM cbt_schedule_subjects WHERE subject_id = ?', id);
      run('DELETE FROM exam_schedule WHERE subject_id = ?', id);
      run('DELETE FROM class_teacher_subjects WHERE subject_id = ?', id);
      run('UPDATE cbt_instruction_sets SET subject_id = NULL WHERE subject_id = ?', id);
      run('UPDATE attendance_records SET subject_id = NULL WHERE subject_id = ?', id);
      run('DELETE FROM subjects WHERE id = ?', id);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      if (String(err.message).includes('FOREIGN KEY')) {
        return sendJson(res, 400, { error: 'This subject is still used elsewhere, so it could not be deleted' });
      }
      throw err;
    }
    if (usage.questions || usage.scores) {
      security.audit(req, user, 'Deleted subject with questions/scores', `${subject.name}: ${usage.questions} questions, ${usage.scores} scores`);
    }
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/subject-types') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const name = cleanText(body.name);
    if (!name) return sendJson(res, 400, { error: 'Subject type name is required' });
    run('INSERT OR IGNORE INTO subject_types (name) VALUES (?)', name);
    return sendJson(res, 201, { ok: true, setup: adminSetupPayload() });
  }

  const subjectTypeDeleteMatch = url.pathname.match(/^\/api\/admin\/subject-types\/([^/]+)$/);
  if (req.method === 'DELETE' && subjectTypeDeleteMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const name = decodeURIComponent(subjectTypeDeleteMatch[1]).trim();
    const inUse = one('SELECT COUNT(*) AS count FROM subjects WHERE type = ?', name).count;
    if (inUse > 0) return sendJson(res, 400, { error: 'Reassign subjects using this type before deleting it' });
    run('DELETE FROM subject_types WHERE name = ?', name);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/class-subjects') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    const subjectId = Number(body.subjectId);
    const classCode = cleanText(body.classCode).toUpperCase();
    const classArmId = body.classArmId ? Number(body.classArmId) : null;
    const term = cleanText(body.term) || null;
    const passMark = body.passMark === '' || body.passMark == null ? null : Number(body.passMark);
    const fullMark = body.fullMark === '' || body.fullMark == null ? null : Number(body.fullMark);
    const attributes = cleanText(body.attributes) || null;
    const teacherInChargeId = cleanText(body.teacherInChargeId).toUpperCase() || null;
    const assistingTeacherIds = Array.isArray(body.assistingTeacherIds)
      ? body.assistingTeacherIds.map(id => cleanText(id).toUpperCase()).filter(Boolean).join(',')
      : null;
    if (!subjectId || !classCode) return sendJson(res, 400, { error: 'Subject and class are required' });
    const selectedTeacherIds = [teacherInChargeId, ...(assistingTeacherIds || '').split(',')].filter(Boolean);
    if (selectedTeacherIds.length) return sendJson(res, 400, { error: 'Assign Subject Teachers from the Assign Teacher tab so the subject applies across all levels' });
    const subject = one('SELECT id FROM subjects WHERE id = ?', subjectId);
    const cls = one('SELECT code FROM classes WHERE code = ?', classCode);
    if (!subject || !cls) return sendJson(res, 400, { error: 'Subject and class must be valid' });
    // UNIQUE doesn't catch repeats when the arm or term is left as All (NULL), nor a row
    // for one arm or term when the class already has the subject for all of them
    if (coveringClassSubject(subjectId, classCode, classArmId, term)) {
      return sendJson(res, 409, { error: 'This subject is already assigned to that class/arm/term' });
    }
    try {
      run(
        `INSERT INTO class_subjects
           (subject_id, class_code, class_arm_id, term, pass_mark, full_mark, attributes, teacher_in_charge_id, assisting_teacher_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        subjectId,
        classCode,
        classArmId,
        term,
        passMark,
        fullMark,
        attributes,
        teacherInChargeId,
        assistingTeacherIds
      );
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'This subject is already assigned to that class/arm/term' });
      }
      throw err;
    }
    // in the nursery classes the class teacher teaches everything, so a new subject goes to them
    if (NURSERY_CLASS_SUBJECTS[classCode]) giveSubjectsToClassTeacher(classCode, [subjectId]);
    return sendJson(res, 201, { ok: true, setup: adminSetupPayload() });
  }

  const classSubjectMatch = url.pathname.match(/^\/api\/admin\/class-subjects\/(\d+)$/);
  if (req.method === 'PUT' && classSubjectMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const id = Number(classSubjectMatch[1]);
    const existing = one('SELECT id FROM class_subjects WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Class subject not found' });
    const body = await readJson(req);
    const classArmId = body.classArmId ? Number(body.classArmId) : null;
    const term = cleanText(body.term) || null;
    const passMark = body.passMark === '' || body.passMark == null ? null : Number(body.passMark);
    const fullMark = body.fullMark === '' || body.fullMark == null ? null : Number(body.fullMark);
    const attributes = cleanText(body.attributes) || null;
    const teacherInChargeId = cleanText(body.teacherInChargeId).toUpperCase() || null;
    const assistingTeacherIds = Array.isArray(body.assistingTeacherIds)
      ? body.assistingTeacherIds.map(tid => cleanText(tid).toUpperCase()).filter(Boolean).join(',')
      : null;
    const selectedTeacherIds = [teacherInChargeId, ...(assistingTeacherIds || '').split(',')].filter(Boolean);
    if (selectedTeacherIds.length) return sendJson(res, 400, { error: 'Assign Subject Teachers from the Assign Teacher tab so the subject applies across all levels' });
    run(
      `UPDATE class_subjects
       SET class_arm_id = ?, term = ?, pass_mark = ?, full_mark = ?, attributes = ?, teacher_in_charge_id = ?, assisting_teacher_ids = ?
       WHERE id = ?`,
      classArmId,
      term,
      passMark,
      fullMark,
      attributes,
      teacherInChargeId,
      assistingTeacherIds,
      id
    );
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'DELETE' && classSubjectMatch) {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const cs = one('SELECT id, subject_id, class_code FROM class_subjects WHERE id = ?', Number(classSubjectMatch[1]));
    if (!cs) return sendJson(res, 404, { error: 'Class subject not found' });
    const usage = subjectUsage(cs.subject_id, cs.class_code);
    if ((usage.questions || usage.scores) && url.searchParams.get('force') !== '1') {
      return sendJson(res, 409, { needsConfirm: true, ...usage });
    }
    // only the class's link goes; its saved questions and scores stay
    run('DELETE FROM class_subjects WHERE id = ?', cs.id);
    return sendJson(res, 200, { ok: true, setup: adminSetupPayload() });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/broadsheet') {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const classCode = url.searchParams.get('classCode');
    const examType  = url.searchParams.get('examType');
    const classArmId = url.searchParams.get('classArmId') ? Number(url.searchParams.get('classArmId')) : null;
    if (!classCode || !examType) return sendJson(res, 400, { error: 'classCode and examType required' });
    if (!activeAcademic()) return sendJson(res, 400, { error: 'No active academic term' });
    return sendJson(res, 200, broadsheetPayload(classCode, examType, classArmId));
  }

  // Class teachers get the same broadsheet (read-only apart from their own
  // comments) for the classes they are class teacher of — nobody else's.
  if (req.method === 'GET' && url.pathname === '/api/teacher/broadsheet') {
    const user = requireUser(req, res, 'teacher');
    if (!user) return;
    const classCode = cleanText(url.searchParams.get('classCode')).toUpperCase();
    const examType = cleanText(url.searchParams.get('examType'));
    const classArmId = Number(url.searchParams.get('classArmId')) || null;
    if (!classCode || !validateExamType(examType)) return sendJson(res, 400, { error: 'Class and exam type are required' });
    if (!isClassTeacherOf(user.id, classCode)) return sendJson(res, 403, { error: 'You are not the class teacher for this class' });
    if (!activeAcademic()) return sendJson(res, 400, { error: 'No active academic term' });
    return sendJson(res, 200, broadsheetPayload(classCode, examType, classArmId));
  }

  if (req.method === 'GET' && url.pathname === '/api/active-term') {
    const user = requireUser(req, res);
    if (!user) return;
    const active = one(`SELECT session_label AS sessionLabel, term_label AS termLabel FROM academic_terms WHERE is_active = 1 LIMIT 1`);
    return sendJson(res, 200, active || {});
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/academic-sessions') {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const sessions = all(`SELECT id, session_label AS sessionLabel, term_label AS termLabel, is_active AS isActive FROM academic_terms ORDER BY id DESC`);
    return sendJson(res, 200, { sessions });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/academic-sessions') {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const body = await readJson(req);
    const sessionLabel = cleanText(body.sessionLabel);
    const termLabel = cleanText(body.termLabel);
    if (!sessionLabel || !termLabel) return sendJson(res, 400, { error: 'Session label and term label are required' });
    const existing = one('SELECT id FROM academic_terms WHERE session_label = ? AND term_label = ?', sessionLabel, termLabel);
    if (existing) return sendJson(res, 409, { error: 'This session/term combination already exists' });
    const result = run('INSERT INTO academic_terms (session_label, term_label, is_active) VALUES (?, ?, 0)', sessionLabel, termLabel);
    return sendJson(res, 200, { ok: true, id: result.lastInsertRowid });
  }

  // Combines create-if-needed + activate into one step, for the Session/Term
  // dropdown picker (no more free-text session/term entry).
  if (req.method === 'POST' && url.pathname === '/api/admin/academic-sessions/set-current') {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const body = await readJson(req);
    const sessionLabel = cleanText(body.sessionLabel);
    const termLabel = cleanText(body.termLabel);
    if (!sessionLabel || !termLabel) return sendJson(res, 400, { error: 'Session and term are required' });
    if (!/^\d{4}\/\d{4}$/.test(sessionLabel)) return sendJson(res, 400, { error: 'Session must be in the form 2026/2027' });
    if (!termSetup.termNames().includes(termLabel)) return sendJson(res, 400, { error: `Term must be one of: ${termSetup.termNames().join(', ')}` });
    let row = one('SELECT id FROM academic_terms WHERE session_label = ? AND term_label = ?', sessionLabel, termLabel);
    if (!row) {
      const result = run('INSERT INTO academic_terms (session_label, term_label, is_active) VALUES (?, ?, 0)', sessionLabel, termLabel);
      row = { id: result.lastInsertRowid };
    }
    run('UPDATE academic_terms SET is_active = 0');
    run('UPDATE academic_terms SET is_active = 1 WHERE id = ?', row.id);
    termSetup.ensureSession(sessionLabel);
    termSetup.applySessionAllocations(sessionLabel);
    return sendJson(res, 200, { ok: true, id: row.id });
  }

  const termDatesMatch = url.pathname.match(/^\/api\/admin\/academic-sessions\/(\d+)\/dates$/);
  if (req.method === 'PUT' && termDatesMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const id = Number(termDatesMatch[1]);
    const term = one('SELECT id FROM academic_terms WHERE id = ?', id);
    if (!term) return sendJson(res, 404, { error: 'Session not found' });
    const body = await readJson(req);
    const startDate = cleanText(body.startDate);
    const endDate = cleanText(body.endDate);
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRe.test(startDate) || !dateRe.test(endDate)) {
      return sendJson(res, 400, { error: 'Start and end date are required' });
    }
    if (endDate < startDate) return sendJson(res, 400, { error: 'End date must be after start date' });
    run('UPDATE academic_terms SET start_date = ?, end_date = ? WHERE id = ?', startDate, endDate, id);
    seedHolidaysForRange(id, startDate, endDate);
    const holidays = all('SELECT id, holiday_date AS date, label FROM term_holidays WHERE academic_id = ? ORDER BY holiday_date', id);
    return sendJson(res, 200, { ok: true, startDate, endDate, schoolDays: computeSchoolDays(id), holidays });
  }

  const termHolidaysMatch = url.pathname.match(/^\/api\/admin\/academic-sessions\/(\d+)\/holidays$/);
  if (req.method === 'GET' && termHolidaysMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const id = Number(termHolidaysMatch[1]);
    const term = one('SELECT id, start_date AS startDate, end_date AS endDate FROM academic_terms WHERE id = ?', id);
    if (!term) return sendJson(res, 404, { error: 'Session not found' });
    const holidays = all('SELECT id, holiday_date AS date, label FROM term_holidays WHERE academic_id = ? ORDER BY holiday_date', id);
    return sendJson(res, 200, { startDate: term.startDate, endDate: term.endDate, schoolDays: computeSchoolDays(id), holidays });
  }
  if (req.method === 'POST' && termHolidaysMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const id = Number(termHolidaysMatch[1]);
    const term = one('SELECT id, start_date AS startDate, end_date AS endDate FROM academic_terms WHERE id = ?', id);
    if (!term) return sendJson(res, 404, { error: 'Session not found' });
    const body = await readJson(req);
    const date = cleanText(body.date);
    const label = cleanText(body.label) || 'Holiday';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'A valid date is required' });
    if (term.startDate && (date < term.startDate || date > term.endDate)) {
      return sendJson(res, 400, { error: 'Date must fall within the term\'s start and end date' });
    }
    try {
      run('INSERT INTO term_holidays (academic_id, holiday_date, label) VALUES (?, ?, ?)', id, date, label);
    } catch (err) {
      return sendJson(res, 409, { error: 'That date is already marked as a holiday' });
    }
    const holidays = all('SELECT id, holiday_date AS date, label FROM term_holidays WHERE academic_id = ? ORDER BY holiday_date', id);
    return sendJson(res, 200, { ok: true, schoolDays: computeSchoolDays(id), holidays });
  }

  const deleteHolidayMatch = url.pathname.match(/^\/api\/admin\/academic-sessions\/(\d+)\/holidays\/(\d+)$/);
  if (req.method === 'DELETE' && deleteHolidayMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const id = Number(deleteHolidayMatch[1]);
    const holidayId = Number(deleteHolidayMatch[2]);
    run('DELETE FROM term_holidays WHERE id = ? AND academic_id = ?', holidayId, id);
    const holidays = all('SELECT id, holiday_date AS date, label FROM term_holidays WHERE academic_id = ? ORDER BY holiday_date', id);
    return sendJson(res, 200, { ok: true, schoolDays: computeSchoolDays(id), holidays });
  }

  const activateSessionMatch = url.pathname.match(/^\/api\/admin\/academic-sessions\/(\d+)\/activate$/);
  if (req.method === 'PUT' && activateSessionMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const id = activateSessionMatch[1];
    const existing = one('SELECT id FROM academic_terms WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Session not found' });
    run('UPDATE academic_terms SET is_active = 0');
    run('UPDATE academic_terms SET is_active = 1 WHERE id = ?', id);
    return sendJson(res, 200, { ok: true });
  }

  const deleteSessionMatch = url.pathname.match(/^\/api\/admin\/academic-sessions\/(\d+)$/);
  if (req.method === 'DELETE' && deleteSessionMatch) {
    const admin = requireUser(req, res, 'admin');
    if (!admin) return;
    const id = deleteSessionMatch[1];
    const existing = one('SELECT id, is_active FROM academic_terms WHERE id = ?', id);
    if (!existing) return sendJson(res, 404, { error: 'Session not found' });
    if (existing.is_active) return sendJson(res, 400, { error: 'Cannot delete the active session' });
    run('DELETE FROM academic_terms WHERE id = ?', id);
    return sendJson(res, 200, { ok: true });
  }

  // ── SYSTEM SETTINGS ──
  const SYS_KEYS = [
    'school_name','school_motto','school_mission','school_vision','school_values',
    'head_staff_title','student_term','reg_prefix',
    'school_address','school_city','school_country','school_email','school_email_alt',
    'school_phone','school_phone_alt','school_whatsapp','wa_chat_btn','wa_chat_msg',
    'fees_desk','admission_desk',
    'active_services','ga_tag','website_url','contact_url',
    'currency','timezone','multi_timezone',
    'att_alert','att_channel','new_user_email',
    'promo_auto','promo_threshold','promo_image_promoted','promo_image_not_promoted',
  ];

  if (req.method === 'GET' && url.pathname === '/api/admin/system-settings') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const settings = {};
    SYS_KEYS.forEach(k => { settings[k] = valueFromMeta(k, ''); });
    // defaults for empty fields
    if (!settings.school_name)    settings.school_name    = "Unique Children's School";
    if (!settings.head_staff_title) settings.head_staff_title = 'Head of School';
    if (!settings.student_term)   settings.student_term   = 'student';
    if (!settings.reg_prefix)     settings.reg_prefix     = 'LS/{ADMISSION_YEAR}/';
    if (!settings.school_country) settings.school_country = 'Nigeria';
    if (!settings.active_services) settings.active_services = 'School Portal Only';
    if (!settings.currency)       settings.currency       = 'Nigerian naira (₦)';
    if (!settings.timezone)       settings.timezone       = '(GMT+1:00) Africa/Lagos (Western African Time)';
    if (!settings.multi_timezone) settings.multi_timezone = 'Disabled';
    if (!settings.att_alert)      settings.att_alert      = 'Disable';
    if (!settings.att_channel)    settings.att_channel    = 'Email';
    if (!settings.new_user_email) settings.new_user_email = 'Yes';
    if (!settings.wa_chat_btn)    settings.wa_chat_btn    = 'Enable';
    if (!settings.wa_chat_msg)    settings.wa_chat_msg    = "Hello! Chat with us on WhatsApp. We're here to help!";
    if (!settings.promo_threshold) settings.promo_threshold = '50';
    if (!settings.promo_auto)    settings.promo_auto     = 'on';
    return sendJson(res, 200, { settings });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/system-settings') {
    const user = requireUser(req, res, 'admin');
    if (!user) return;
    const body = await readJson(req);
    if (body.promoImagePromotedData) {
      try {
        setMeta('promo_image_promoted', saveDataUrl(body.promoImagePromotedData, 'promo-yes'));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (body.promoImageNotPromotedData) {
      try {
        setMeta('promo_image_not_promoted', saveDataUrl(body.promoImageNotPromotedData, 'promo-no'));
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    SYS_KEYS.forEach(k => {
      if (k === 'promo_image_promoted' || k === 'promo_image_not_promoted') return;
      if (Object.prototype.hasOwnProperty.call(body, k)) {
        setMeta(k, cleanText(String(body[k] ?? '')));
      }
    });
    return sendJson(res, 200, { ok: true });
  }


  return sendJson(res, 404, { error: 'API route not found' });
}

function adminSetupPayload() {
  const academic = activeAcademic();
  const classes = all(
    `SELECT c.code, c.label, c.category, c.archived,
            (SELECT COUNT(*) FROM students st WHERE st.class_code = c.code) AS studentCount
     FROM classes c
     ORDER BY c.code`
  ).map(row => ({ ...row, archived: !!row.archived }));
  const classCategories = all('SELECT name FROM class_categories ORDER BY name').map(row => row.name);
  const classArms = all(
    `SELECT ca.id, ca.class_code AS classCode, c.label AS classLabel, ca.name,
            ca.form_teacher_id AS formTeacherId, u.name AS formTeacherName,
            (SELECT COUNT(*) FROM students st WHERE st.class_code = ca.class_code) AS studentCount
     FROM class_arms ca
     JOIN classes c ON c.code = ca.class_code
     LEFT JOIN users u ON u.id = ca.form_teacher_id
     ORDER BY c.code, ca.name`
  );
  const subjectTypes = all('SELECT name FROM subject_types ORDER BY name').map(row => row.name);
  const subjects = all('SELECT id, name, code, type FROM subjects ORDER BY name');
  const classSubjects = all(
    `SELECT cs.id, cs.subject_id AS subjectId, s.name AS subjectName, s.code AS subjectCode,
            cs.class_code AS classCode, c.label AS classLabel,
            cs.class_arm_id AS classArmId, ca.name AS classArmName,
            cs.term, cs.pass_mark AS passMark, cs.full_mark AS fullMark, cs.attributes,
            cs.teacher_in_charge_id AS teacherInChargeId, tic.name AS teacherInChargeName,
            cs.assisting_teacher_ids AS assistingTeacherIds
     FROM class_subjects cs
     JOIN subjects s ON s.id = cs.subject_id
     JOIN classes c ON c.code = cs.class_code
     LEFT JOIN class_arms ca ON ca.id = cs.class_arm_id
     LEFT JOIN users tic ON tic.id = cs.teacher_in_charge_id
     ORDER BY s.name, c.code`
  ).map(row => ({
    ...row,
    assistingTeacherNames: (row.assistingTeacherIds || '')
      .split(',')
      .filter(Boolean)
      .map(id => one('SELECT name FROM users WHERE id = ?', id)?.name || id)
      .join(', '),
  }));
  const students = all(
    `SELECT st.id, st.name, st.initials, st.gender, st.avg, st.att, st.class_code AS classCode,
            st.parent_email AS parentEmail, st.photo_path AS photoPath, u.active AS active,
            st.class_arm_id AS classArmId, ca.name AS classArmName, st.reg_no AS regNo, st.family_id AS familyId
     FROM students st
     LEFT JOIN users u ON u.id = st.id
     LEFT JOIN class_arms ca ON ca.id = st.class_arm_id
     ORDER BY st.class_code, st.name`
  ).map(row => ({ ...row, active: row.active == null ? true : !!row.active }));
  const teachers = all(
    `SELECT id, name, first_name AS firstName, initials, teacher_type AS teacherType, chip,
            signature_path AS signaturePath
     FROM users
     WHERE role = 'teacher'
     ORDER BY name`
  );
  const profileSelect = Object.entries(STAFF_PROFILE_FIELDS).map(([key, col]) => `${col} AS ${key}`).join(', ');
  const staff = all(
    `SELECT id, name, first_name AS firstName, initials, role, teacher_type AS teacherType, active, archived,
            photo_path AS photoPath, COALESCE(password_unset, 0) AS passwordUnset, ${profileSelect}
     FROM users
     WHERE role IN ('teacher', 'admin', 'staff')
     ORDER BY role DESC, name`
  ).map(row => {
    const staffType = row.staffType || (row.role === 'admin' ? 'admin' : row.role === 'teacher' ? 'teacher' : 'general_staff');
    return {
      ...row,
      adminLevel: row.role === 'admin' ? adminLevel(row.id) : null,
      staffType,
      staffTypeLabel: STAFF_TYPES.find(([key]) => key === staffType)?.[1] || 'Staff',
      // an accountant converted from a records-only entry has no password yet
      canSignIn: row.role !== 'staff' && !row.passwordUnset,
      roleLabel: row.designation || (row.role === 'admin' && staffType !== 'accountant'
        ? 'Administrator'
        : row.role === 'teacher'
          ? (row.teacherType === 'subject_teacher' ? 'Subject Teacher' : 'Class Teacher')
          : STAFF_TYPES.find(([key]) => key === staffType)?.[1] || 'Staff'),
      department: row.department || (row.role === 'admin' && staffType !== 'accountant' ? 'admin' : row.role === 'teacher' ? 'academic' : ''),
      active: !!row.active,
      archived: !!row.archived,
      employmentStatus: row.employmentStatus || 'Active',
      status: row.active ? 'Active' : 'Deactivated',
    };
  });
  const staffDesignationRows = all(
    `SELECT d.id, d.name, (SELECT COUNT(*) FROM users u WHERE u.designation = d.name COLLATE NOCASE) AS staffCount
     FROM staff_designations d ORDER BY d.name`
  );
  const staffDesignations = staffDesignationRows.map(row => row.name);
  const staffTypes = STAFF_TYPES.map(([value, label]) => ({ value, label }));
  const assignments = all(
    `SELECT
       ta.id,
       ta.teacher_id AS teacherId,
       u.name AS teacherName,
       ta.teacher_type AS teacherType,
       ta.class_code AS classCode,
       c.label AS classLabel,
       s.id AS subjectId,
       s.name AS subjectName
     FROM teacher_assignments ta
     JOIN users u ON u.id = ta.teacher_id
     JOIN classes c ON c.code = ta.class_code
     JOIN subjects s ON s.id = ta.subject_id
     WHERE u.role = 'teacher'
     ORDER BY u.name, c.code, s.name`
  );
  const resultBatches = all(
    `SELECT
       rb.id,
       rb.class_code AS classCode,
       c.label AS classLabel,
       rb.exam_type AS examType,
       rb.saved_at AS savedAtIso,
       rb.vetted_at AS vettedAtIso,
       s.name AS subjectName,
       u.name AS teacherName,
       COUNT(re.id) AS entryCount
     FROM result_batches rb
     JOIN classes c ON c.code = rb.class_code
     JOIN subjects s ON s.id = rb.subject_id
     JOIN users u ON u.id = rb.teacher_id
     LEFT JOIN result_entries re ON re.batch_id = rb.id
     WHERE rb.academic_id = (SELECT id FROM academic_terms WHERE is_active = 1)
     GROUP BY rb.id
     ORDER BY rb.class_code, rb.exam_type, s.name`
  ).map(row => ({
    ...row,
    savedAt: formatSavedAt(row.savedAtIso),
    vettedAt: row.vettedAtIso ? formatSavedAt(row.vettedAtIso) : '',
  }));
  const publications = all(
    `SELECT
       rp.id,
       rp.student_id AS studentId,
       st.name AS studentName,
       rp.class_code AS classCode,
       rp.exam_type AS examType,
       rp.parent_email AS parentEmail,
       rp.email_status AS emailStatus,
       rp.email_error AS emailError,
       rp.published_at AS publishedAtIso,
       u.name AS publishedByName
     FROM report_publications rp
     JOIN students st ON st.id = rp.student_id
     JOIN users u ON u.id = rp.published_by
     ORDER BY rp.published_at DESC
     LIMIT 80`
  ).map(row => ({
    ...row,
    publishedAt: formatSavedAt(row.publishedAtIso),
  }));
  const settings = {
    headOfSchoolName: valueFromMeta('head_of_school_name', 'James Idoko Ajah'),
    headSignaturePath: valueFromMeta('head_signature_path', ''),
    watermarkPath: reportWatermark().path,
    watermarkMode: reportWatermark().mode,
    nextTermBegins: valueFromMeta('next_term_begins', 'MONDAY 27TH APRIL, 2026'),
  };
  const schoolInfo = schoolInfoFromMeta();

  // Exact published class+exam pairs for the active term (publications above
  // is only a recent-activity list), so Review & Publish shows the right button.
  const publishedResults = academic
    ? all('SELECT DISTINCT class_code AS classCode, exam_type AS examType FROM report_publications WHERE academic_id = ?', academic.id)
    : [];

  // the subjects each class's class teacher handles (the Class Teacher Subjects table)
  const classTeacherSubjects = classes.map(c => ({ classCode: c.code, subjectIds: classTeacherSubjectIds(c.code) }));
  return { academic, classes, classCategories, classTeacherSubjects, classArms, subjects, subjectTypes, classSubjects, students, teachers, staff, staffDesignations, staffDesignationRows, staffTypes, employmentStatuses: EMPLOYMENT_STATUSES, assignments, resultBatches, publications, publishedResults, settings, schoolInfo, emailConfig: smtpConfigStatus(), examTypes: EXAM_TYPES };
}

// Clean page addresses (/signin, /admin …) and the files behind them.
const PAGE_ROUTES = {
  '/signin': '/index.html',
  '/admin': '/admin-portal.html',
  '/teacher': '/teacher-portal.html',
  '/student': '/student-portal.html',
  '/cbt': '/student-cbt.html',
  '/register': '/register.html',
  '/reset-password': '/reset-password.html',
};
// Old addresses (bookmarks, emailed links) → their clean address
const PAGE_REDIRECTS = Object.fromEntries(Object.entries(PAGE_ROUTES).map(([route, file]) => [file, route]));
// On the exam computer the admin lands in the Exam Console and pupils go straight to the CBT
if (EXAM_MODE) {
  PAGE_ROUTES['/admin'] = '/exam-console.html';
  PAGE_ROUTES['/exam-console'] = '/exam-console.html';
  PAGE_ROUTES['/student'] = '/student-cbt.html';
  // pupils' address: just username and password (admins use the exam server app)
  PAGE_ROUTES['/signin'] = '/exam-signin.html';
  // any pupil computer can test its connection to the exam server here, without signing in
  PAGE_ROUTES['/check'] = '/exam-check.html';
  ['/teacher', '/register', '/reset-password'].forEach(route => delete PAGE_ROUTES[route]);
}

function redirectTo(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

const staticCache = new Map(); // exam computer only: file path → contents
function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  // The browser keeps any #fragment across these redirects by itself.
  if (pathname === '/') return redirectTo(res, '/signin' + url.search);
  const trimmed = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (PAGE_REDIRECTS[trimmed]) return redirectTo(res, PAGE_REDIRECTS[trimmed] + url.search);
  // "/admin/" would make the page's relative script links point inside /admin/
  if (trimmed !== pathname && PAGE_ROUTES[trimmed]) return redirectTo(res, trimmed + url.search);
  if (PAGE_ROUTES[pathname]) pathname = PAGE_ROUTES[pathname];
  // Uploaded images live in UPLOAD_DIR, which on Fly is the /data volume
  // rather than the app folder.
  if (pathname.startsWith('/uploads/')) {
    // Pupil photos and signatures are for signed-in users only. Student
    // documents are only ever served through the admin API.
    if (!sessionUser(req) || pathname.startsWith('/uploads/student-docs/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const uploadPath = path.resolve(UPLOAD_DIR, `.${pathname.slice('/uploads'.length)}`);
    const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };
    const type = imageTypes[path.extname(uploadPath).toLowerCase()];
    if (!type || !uploadPath.startsWith(UPLOAD_DIR + path.sep)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    fs.readFile(uploadPath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': type });
      res.end(data);
    });
    return;
  }
  const filePath = path.resolve(ROOT, `.${pathname}`);
  // Only web assets are ever served. The database, .env/secrets, source
  // (server.js), .git, node_modules, backups and generated PDFs all live under
  // ROOT too, so anything not on this allowlist — or inside a dot-folder — is
  // refused outright.
  const relParts = path.relative(ROOT, filePath).split(path.sep);
  const publicExt = new Set(['.html', '.js', '.css', '.png', '.jpg', '.jpeg', '.svg', '.ico', '.webp', '.ttf']);
  const blocked = !filePath.startsWith(ROOT + path.sep)
    || relParts.some(part => part.startsWith('.') || part === 'node_modules')
    || ['exam-app', 'dist'].includes(relParts[0])
    || ['server.js', 'report-sheet.js', 'enrol-api.js', 'students-api.js', 'cbt-offline.js', 'security.js', 'offsite-backup.js', 'restore-backup.js', 'term-setup.js', 'exam-sync.js'].includes(relParts[relParts.length - 1])
    || !publicExt.has(path.extname(filePath).toLowerCase());
  if (blocked) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  // On the exam computer the page files are kept in memory: when a whole class signs
  // in at once, reading them from disk waits behind everyone's password checks.
  const cached = EXAM_MODE && staticCache.get(filePath);
  (cached ? done => done(null, cached) : done => fs.readFile(filePath, done))((err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (EXAM_MODE) staticCache.set(filePath, data);
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ttf': 'font/ttf',
    };
    const headers = { 'Content-Type': types[ext] || 'application/octet-stream' };
    // images rarely change: let the browser keep them for a day instead of fetching every visit
    if (['.png', '.jpg', '.jpeg', '.svg', '.ico'].includes(ext)) headers['Cache-Control'] = 'public, max-age=86400';
    res.writeHead(200, headers);
    res.end(data);
  });
}

// Online only: notes slow pages in the log and restarts a server that gets stuck
// (watchdog.js). Never on the exam computer, where a restart mid-exam would hurt.
const watchdog = EXAM_MODE ? null : startWatchdog();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  // Fly checks this every 30 s: a quick "yes, I'm answering"
  if (url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }
  watchdog?.track(req, res, url);
  try {
    security.applyHeaders(req, res, url);
    if (url.pathname.startsWith('/api/')) {
      security.trackRequest(req, res, url, sessionUser(req));
      cbtTrial.track(req, url);
      if (await examSync.handle(req, res, url)) return;
      if (await cbtTrial.handle(req, res, url)) return;
      if (await cbtOffline.handle(req, res, url)) return;
      await handleApi(req, res, url);
      // pupils added, imported or promoted by this request get a username
      if (req.method !== 'GET') {
        try { assignStudentUsernames(); } catch (err) { console.error('Assigning usernames:', err); }
      }
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    console.error(err);
    // internal details stay out of public replies
    if (!res.headersSent) sendJson(res, 500, IS_PROD ? { error: 'Server error' } : { error: 'Server error', detail: err.message });
  }
});

// On the exam computer each pupil's browser keeps its connections open between answers.
// Node's default drops them after 5 s idle, so a pupil thinking over a question opened a
// new connection for every answer. Windows (Home/Pro) only lets about 230 new connections
// wait while the server is busy and refuses the rest outright ("can't connect"), so
// fewer new connections in a full hall means none turned away.
if (EXAM_MODE) server.keepAliveTimeout = 120e3;

// run here, once everything above (including the class teacher subject rules) is defined
setUpClassTeacherSubjects();
applyNurseryClassSubjects();
applyNurseryClassSubjects('kg_class_subjects_v2', ['KG'], true, true);
nurseryClassTeachersTakeTheirSubjects();
mergeRepeatedClassSubjects();
combineSubjects();
nurserySubjectTeacherSubjectsOffClassTeacher();

server.listen(PORT, () => {
  console.log(`Unique Children's School portal running at http://localhost:${PORT}`);
  if (EXAM_MODE) {
    const lan = Object.values(require('node:os').networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal);
    console.log('\n  OFFLINE CBT EXAM SERVER');
    console.log(`  On this computer:  http://localhost:${PORT}`);
    lan.forEach(a => console.log(`  Pupils open:       http://${a.address}:${PORT}`));
    console.log('  Keep this window open during the exam.\n');
  }
});
