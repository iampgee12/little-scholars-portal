
// A value for inline click code: a JS string literal, made safe for the HTML attribute, so names with
// apostrophes (O'Brien) or crafted text can't end the string and run as code
function jsArg(value) {
  return JSON.stringify(String(value ?? '')).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

const EXAM_TYPES = ['Mid-Term Exam', 'Final Exam'];
function caMaxForExamType(examType) {
  return examType === 'Mid-Term Exam' ? 40 : 30;
}
function totalMaxForExamType(examType) {
  return examType === 'Final Exam' ? 100 : caMaxForExamType(examType);
}
function pctForExam(total, examType) {
  if (total == null) return null;
  const max = totalMaxForExamType(examType);
  return max === 100 ? total : Math.round((total / max) * 100);
}
const SKILL_GROUPS = [
  {
    key: 'affective',
    title: 'Affective Skills Rating',
    skills: [
      ['punctuality', 'Punctuality'],
      ['attentiveness', 'Attentiveness'],
      ['neatness', 'Neatness'],
      ['honesty', 'Honesty'],
      ['politeness', 'Politeness'],
      ['perseverance', 'Perseverance'],
      ['relationshipWithOthers', 'Relationship with Others'],
      ['organizationAbility', 'Organization Ability'],
    ],
  },
  {
    key: 'psychomotor',
    title: 'Psychomotor Skills Rating',
    skills: [
      ['handWriting', 'Hand Writing'],
      ['drawingAndPainting', 'Drawing and Painting'],
      ['speechVerbalFluency', 'Speech / Verbal Fluency'],
      ['quantitativeReasoning', 'Quantitative Reasoning'],
      ['processingSpeed', 'Processing Speed'],
      ['retentiveness', 'Retentiveness'],
      ['visualMemory', 'Visual Memory'],
      ['publicSpeaking', 'Public Speaking'],
      ['sportsAndGames', 'Sports and Games'],
    ],
  },
];
const state = {
  user: null,
  academic: null,
  contexts: [],
  currentContext: null,
  currentExam: 'Mid-Term Exam',
  students: [],
  resultsByKey: {},
  skillRatingsByKey: {},
  gridSearch: '',
  currentStudentIndex: null,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;',
  }[char]));
}

// Typing scores doesn't reach the server, so while the teacher is busy on the page it tells
// the server now and then, and they aren't signed out for "no activity" in the middle of a class
let lastKeepAlive = Date.now();
['input', 'keydown', 'click'].forEach(type => document.addEventListener(type, () => {
  if (Date.now() - lastKeepAlive < 5 * 60e3) return;
  lastKeepAlive = Date.now();
  fetch('/api/session', { credentials: 'same-origin' }).catch(() => {});
}, { passive: true }));

// Scores typed but not saved yet, kept on this device so a sign-out, a reload or a search
// doesn't lose them: { studentId: { ca, ex } } for one class subject and exam
function draftKey() {
  return `scoreDraft:${state.user?.id || ''}:${state.currentContext?.id}:${state.currentExam}`;
}
function readDraft() {
  try { return JSON.parse(localStorage.getItem(draftKey()) || '{}') || {}; } catch { return {}; }
}
function writeDraft(draft) {
  try {
    if (Object.keys(draft).length) localStorage.setItem(draftKey(), JSON.stringify(draft));
    else localStorage.removeItem(draftKey());
  } catch { /* storage turned off: nothing is kept */ }
}
// a box back to its saved score drops out of the draft
function rememberDraft(stuId, ca, ex) {
  const rec = resultFor(state.currentContext.id, state.currentExam).entries?.[stuId];
  const draft = readDraft();
  if (String(rec?.ca ?? '') === ca && String(rec?.exam ?? '') === ex) delete draft[stuId];
  else draft[stuId] = { ca, ex };
  writeDraft(draft);
}
function forgetDraft(stuId) {
  const draft = readDraft();
  delete draft[stuId];
  writeDraft(draft);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  if (res.status === 401) {
    window.location.replace('/signin');
    throw new Error('Authentication required');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function scoreToGrade(s) {
  if (s === null || s === '' || s === undefined || s === '-') return '-';
  s = parseInt(s, 10);
  if (s >= 80) return 'A';
  if (s >= 75) return 'A-';
  if (s >= 70) return 'B+';
  if (s >= 65) return 'B';
  if (s >= 60) return 'B-';
  if (s >= 55) return 'C+';
  if (s >= 50) return 'C';
  if (s >= 40) return 'D';
  return 'F';
}

function gradeColor(g) {
  if (!g || g === '-') return 'var(--text-3)';
  if (g.startsWith('A')) return 'var(--green)';
  if (g.startsWith('B')) return 'var(--blue)';
  if (g.startsWith('C')) return 'var(--amber)';
  return 'var(--red)';
}

function gradeClass(avg) {
  if (avg >= 80) return 'gp-a';
  if (avg >= 65) return 'gp-b';
  if (avg >= 50) return 'gp-c';
  return 'gp-d';
}

function showToast(msg, type = '') {
  const t = document.getElementById('toast');
  t.textContent = msg;
  const text = String(msg || '');
  const inferredError = /\b(error|failed|failure|invalid|required|choose|select|enter|please|must|cannot|can't|not found|already exists|already assigned|before assigning|missing|unavailable|unable|denied|blocked|expired|nothing to|no .* found|not enough|only .* can)\b/i.test(text);
  const inferredSuccess = /\b(saved|added|switched on|switched off|turned on|turned off|now written|can now be|assigned|deleted|removed|created|updated|published|sent|verified|moved|reinstated|accepted|deactivated|reactivated|posted|uploaded|restored|completed|successful|marked|cleared|enabled|disabled|recorded|generated|copied|approved|rejected|received|changed)\b/i.test(text);
  const status = type === 'warn' ? 'error' : type || (inferredError && !(inferredSuccess && /already verified/i.test(text)) ? 'error' : inferredSuccess ? 'success' : 'error');
  t.classList.toggle('toast-error', status === 'error');
  t.classList.toggle('toast-success', status === 'success');
  t.classList.toggle('toast-info', status === 'info');
  t.setAttribute('role', status === 'error' ? 'alert' : 'status');
  t.style.display = 'block';
  if (window.uiPlaceToast) window.uiPlaceToast(t);
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { t.style.display = 'none'; }, 3000);
}

function exportTableToCsv(tableSelector, filename) {
  const table = typeof tableSelector === 'string' ? document.querySelector(tableSelector) : tableSelector;
  if (!table) { showToast('Nothing to export'); return; }
  const rows = Array.from(table.querySelectorAll('tr')).filter(tr => tr.querySelectorAll('th,td').length);
  if (!rows.length) { showToast('Nothing to export'); return; }
  const csv = rows.map(tr =>
    Array.from(tr.querySelectorAll('th,td')).map(cell => {
      const text = cell.textContent.replace(/\s+/g, ' ').trim();
      return `"${text.replace(/"/g, '""')}"`;
    }).join(',')
  ).join('\r\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'export.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast('Export downloaded');
}

function exportResultsCsv() {
  const ctx = state.contexts.find(c => c.id === state.currentContext);
  const name = ctx ? `${ctx.classLabel}-${ctx.subjectName}-${state.currentExam}`.toLowerCase().replace(/[^a-z0-9]+/g, '-') : 'results';
  exportTableToCsv('#entry-table-el', `${name}.csv`);
}

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

function entryKey(contextId, examType) {
  return `${contextId}|${examType}`;
}

function skillsKey(contextId, examType) {
  return `${contextId}|${examType}`;
}

function resultFor(contextId, examType) {
  return state.resultsByKey[entryKey(contextId, examType)] || { entries: {}, savedAt: '' };
}

function skillRatingsFor(contextId, examType) {
  return state.skillRatingsByKey[skillsKey(contextId, examType)] || {};
}

function canRateSkills(ctx = state.currentContext) {
  return ctx?.teacherType === 'class_teacher';
}

async function loadSkillRatingsForContext(ctx = state.currentContext, examType = state.currentExam) {
  if (!canRateSkills(ctx) || !examType) return;
  const data = await apiFetch(`/api/teacher/skills?contextId=${encodeURIComponent(ctx.id)}&examType=${encodeURIComponent(examType)}`);
  state.skillRatingsByKey[skillsKey(ctx.id, examType)] = data.ratings || {};
}



function uniqueStudents() {
  const seen = new Map();
  state.contexts.forEach(ctx => {
    (ctx.students || []).forEach(stu => {
      const key = `${ctx.classCode}|${stu.id}`;
      if (!seen.has(key)) seen.set(key, { ...stu, cls: ctx.classCode });
    });
  });
  return Array.from(seen.values());
}

function uniqueContextClasses() {
  const seen = new Map();
  state.contexts.forEach(ctx => {
    if (!seen.has(ctx.classCode)) seen.set(ctx.classCode, ctx.classLabel || `Class ${ctx.classCode}`);
  });
  return Array.from(seen, ([code, label]) => ({ code, label }));
}

function subjectOptionsForClass(classCode) {
  const seen = new Map();
  state.contexts.filter(ctx => ctx.classCode === classCode).forEach(ctx => {
    if (!seen.has(ctx.subjectId)) seen.set(ctx.subjectId, ctx.subjectName);
  });
  return Array.from(seen, ([id, name]) => ({ id, name }));
}

function populateClassAndSubjectControls(preferredContext = state.contexts[0]) {
  const classSelect = document.getElementById('re-class');
  const subjectSelect = document.getElementById('re-subject');
  classSelect.innerHTML = '<option value="">Select class...</option>';
  subjectSelect.innerHTML = '<option value="">Select subject...</option>';

  const classes = uniqueContextClasses();
  classes.forEach(cls => {
    const opt = document.createElement('option');
    opt.value = cls.code;
    opt.textContent = cls.label;
    classSelect.appendChild(opt);
  });

  if (preferredContext) classSelect.value = preferredContext.classCode;
  classSelect.disabled = classes.length <= 1;
  populateSubjectControl(preferredContext?.subjectId);
}

function populateSubjectControl(preferredSubjectId) {
  const classCode = document.getElementById('re-class').value;
  const subjectSelect = document.getElementById('re-subject');
  subjectSelect.innerHTML = '<option value="">Select subject...</option>';
  if (!classCode) {
    subjectSelect.disabled = true;
    return;
  }
  const subjects = subjectOptionsForClass(classCode);
  subjects.forEach(subject => {
    const opt = document.createElement('option');
    opt.value = subject.id;
    opt.textContent = subject.name;
    subjectSelect.appendChild(opt);
  });
  if (preferredSubjectId && subjects.some(subject => String(subject.id) === String(preferredSubjectId))) {
    subjectSelect.value = String(preferredSubjectId);
  } else if (subjects.length === 1) {
    subjectSelect.value = String(subjects[0].id);
  }
  subjectSelect.disabled = subjects.length <= 1;
}

function findSelectedContext() {
  const classCode = document.getElementById('re-class').value;
  const subjectId = Number(document.getElementById('re-subject').value);
  return state.contexts.find(ctx => ctx.classCode === classCode && Number(ctx.subjectId) === subjectId) || null;
}

async function refreshAllResults() {
  const calls = [];
  state.contexts.forEach(ctx => {
    EXAM_TYPES.forEach(examType => {
      calls.push(apiFetch(`/api/teacher/results?contextId=${encodeURIComponent(ctx.id)}&examType=${encodeURIComponent(examType)}`)
        .then(data => {
          state.resultsByKey[entryKey(ctx.id, examType)] = data.result;
        }));
    });
  });
  await Promise.all(calls);
}

async function loadTopbarSession() {
  try {
    const active = await apiFetch('/api/active-term');
    if (!active || !active.sessionLabel) return;
    const el  = document.getElementById('tsi-session');
    const el2 = document.getElementById('tsi-term');
    const box = document.getElementById('topbar-session-info');
    if (el)  el.textContent  = active.sessionLabel || '—';
    if (el2) el2.textContent = active.termLabel    || '—';
    if (box) box.style.display = 'flex';
  } catch(e) {}
}

// ── CLASS TEACHER: Review Results + Class Comments ──
// Settings for the shared Review Results / result-sheet code (results-review.js).
// The server only ever returns classes this teacher is class teacher of.
const RR = {
  role: 'teacher',
  api: '/api/teacher',
  classLabel: code => classTeacherClasses().find(c => c.code === code)?.label || code || '',
  sessionLabel: () => state.academic?.sessionLabel || '',
  openTab: tab => switchTab(tab, teacherNavItem(tab)),
  onBroadsheetLoaded: data => rvRenderStatus(data),
};

function teacherNavItem(tab) {
  return document.querySelector(`.nav-item[onclick*="switchTab('${tab}'"]`);
}

function classTeacherClasses() {
  const seen = new Map();
  (state.contexts || []).filter(c => c.teacherType === 'class_teacher')
    .forEach(c => { if (!seen.has(c.classCode)) seen.set(c.classCode, { code: c.classCode, label: c.classLabel }); });
  return [...seen.values()];
}

function fillClassTeacherSelect(select) {
  const classes = classTeacherClasses();
  const previous = select.value;
  select.innerHTML = classes.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)}</option>`).join('');
  if (classes.some(c => c.code === previous)) select.value = previous;
}

// Review Results — the admin's broadsheet page without Publish/Unpublish.
function rvInit() {
  const sessionSel = document.getElementById('bs-session-sel');
  const examSel = document.getElementById('bs-exam-sel');
  const session = state.academic?.sessionLabel || '';
  sessionSel.innerHTML = `<option value="${escapeHtml(session)}">${escapeHtml(session)}</option>`;
  if (!examSel.options.length) {
    examSel.innerHTML = ['Mid-Term Exam', 'Final Exam'].map(e => `<option value="${e}">${e}</option>`).join('');
    examSel.value = state.currentExam || 'Mid-Term Exam';
  }
  fillClassTeacherSelect(document.getElementById('bs-class-sel'));
}

function rvRenderStatus(data) {
  const el = document.getElementById('rv-status');
  if (!el) return;
  el.className = `rv-status ${data.published ? 'published' : 'unpublished'}`;
  el.textContent = data.published
    ? '✓ Published — comments are locked'
    : 'Not published yet — you can still edit comments';
}

async function saveTeacherRemark(studentId, select) {
  const classCode = document.getElementById('bs-class-sel')?.value;
  const examType = document.getElementById('bs-exam-sel')?.value;
  if (!classCode || !examType) return;
  try {
    await apiFetch('/api/teacher/class-comments', {
      method: 'POST',
      body: JSON.stringify({ classCode, examType, comments: [{ studentId, comment: select.value }] }),
    });
    if (_bsStudentsById[studentId]) _bsStudentsById[studentId].savedTeacherComment = select.value;
    showToast('Comment saved');
  } catch (err) {
    showToast(err.message);
  }
}

function autoFillTeacherRemark(studentId) {
  const select = document.getElementById(`bs-teacher-remark-${studentId}`);
  const suggestion = _bsStudentsById[studentId]?.suggestedTeacherComment || '';
  if (!select || !suggestion) return;
  if (![...select.options].some(o => o.value === suggestion)) {
    select.insertBefore(new Option(suggestion.length > 60 ? suggestion.slice(0, 60) + '…' : suggestion, suggestion), select.firstChild);
  }
  select.value = suggestion;
  saveTeacherRemark(studentId, select);
}

// "View Results": every pupil's result sheet in a new tab, like the admin's.
function previewBroadsheetResults() {
  const classCode = document.getElementById('bs-class-sel')?.value;
  const examType = document.getElementById('bs-exam-sel')?.value;
  if (!classCode || !examType) return showToast('Select a class and exam first');
  const params = new URLSearchParams({ rsClass: classCode, rsExam: examType });
  window.open(`/teacher?${params}#classSheets`, '_blank', 'noopener');
}

function bootstrapClassSheetsLink() {
  const params = new URLSearchParams(location.search);
  const classCode = params.get('rsClass');
  const examType = params.get('rsExam');
  if (!classCode || !examType) return false;
  switchTab('classSheets', null);
  document.getElementById('cs-title').textContent = `${RR.classLabel(classCode)} · ${examType} Result Sheets`;
  crcBulkView({ classCode, examType, classArmId: '', area: document.getElementById('cs-results-area') });
  return true;
}

// Class Comments — every pupil on one screen, one Save All.
const cc = { data: null, bank: [], dirty: new Set() };

function ccInit() {
  fillClassTeacherSelect(document.getElementById('cc-class'));
  const exam = document.getElementById('cc-exam');
  if (!cc.data) exam.value = state.currentExam || 'Mid-Term Exam';
  ccLoad();
}

async function ccLoad() {
  const classCode = document.getElementById('cc-class').value;
  const examType = document.getElementById('cc-exam').value;
  const main = document.getElementById('cc-main');
  if (!classCode) {
    main.innerHTML = '<div class="card"><div class="card-body" style="padding:24px;color:var(--text-3);text-align:center">You are not class teacher of any class.</div></div>';
    return;
  }
  if (cc.dirty.size && !await uiConfirm('Discard unsaved comments? The comments you typed have not been saved yet.')) return;
  main.innerHTML = '<div class="card"><div class="card-body" style="padding:24px;color:var(--text-3);text-align:center">Loading pupils…</div></div>';
  try {
    const qs = new URLSearchParams({ classCode, examType });
    const [data, bank] = await Promise.all([
      apiFetch(`/api/teacher/broadsheet?${qs}`),
      cc.bank.length ? Promise.resolve({ comments: cc.bank }) : apiFetch('/api/teacher/comment-bank'),
    ]);
    cc.data = { ...data, classCode };
    cc.bank = bank.comments || [];
    cc.dirty.clear();
    ccRender();
  } catch (err) {
    main.innerHTML = `<div class="card"><div class="card-body" style="padding:24px;color:#dc2626;text-align:center">${escapeHtml(err.message)}</div></div>`;
  }
}

function ccHasScores(st) {
  return Object.keys(cc.data.scoreMatrix?.[st.id] || {}).length > 0;
}

function ccRender() {
  const { students, published, examType } = cc.data;
  const locked = !!published;
  const presetOptions = cc.bank.map(c =>
    `<option value="${escapeHtml(c.text)}">${escapeHtml(c.text.length > 70 ? c.text.slice(0, 70) + '…' : c.text)}</option>`).join('');
  const rows = students.map((st, i) => {
    const scored = ccHasScores(st);
    const band = scored ? bsGrade(st.avgPct) : null;
    const photo = st.photoPath
      ? `<img src="/${escapeHtml(st.photoPath)}" alt="">`
      : `<span class="stu-av">${escapeHtml(st.initials || '')}</span>`;
    return `<div class="cc-row" id="cc-row-${escapeHtml(st.id)}">
      <div class="cc-pupil">${photo}<div>
        <div class="cc-name">${i + 1}. ${escapeHtml(st.name)}</div>
        <div class="cc-meta">${escapeHtml(st.id)}${scored ? ` · Position ${escapeHtml(String(st.position))} of ${students.length}` : ''}</div>
        <span class="cc-avg" style="color:${scored ? gradeColor(scoreToGrade(st.avgPct)) : 'var(--text-3)'}">${scored ? `${st.avgPct}% · ${escapeHtml(band.grade)} (${escapeHtml(band.remark)})` : 'No scores yet'}</span>
      </div></div>
      <div class="cc-edit">
        <div class="cc-edit-top">
          ${cc.bank.length ? `<select class="ctrl-select" onchange="ccUsePreset(${jsArg(st.id)}, this)" ${locked ? 'disabled' : ''}>
            <option value="">Choose a ready-made comment…</option>${presetOptions}
          </select>` : '<span class="cc-head" style="flex:1;align-self:center;">Type a comment below, or press Auto. (Ready-made comments appear here once the admin adds them to the Comments Bank.)</span>'}
          <button type="button" class="act-btn btn-exp" onclick="ccAuto(${jsArg(st.id)})" ${locked || !scored ? 'disabled' : ''} title="Pick a suitable comment from this pupil's score">&#x21bb; Auto</button>
        </div>
        <textarea id="cc-text-${escapeHtml(st.id)}" rows="2" maxlength="500" placeholder="Type the class teacher's comment for ${escapeHtml(st.name)}…" oninput="ccMarkDirty(${jsArg(st.id)})" ${locked ? 'disabled' : ''}>${escapeHtml(st.savedTeacherComment || '')}</textarea>
        <div class="cc-edit-foot">
          <div class="cc-head"><strong>Head of School's comment:</strong> ${escapeHtml(st.headComment || '—')}</div>
          ${locked ? '' : `<button type="button" class="act-btn btn-save cc-save-one" id="cc-save-${escapeHtml(st.id)}" onclick="ccSaveOne(${jsArg(st.id)}, this)" disabled>Saved</button>`}
        </div>
      </div>
    </div>`;
  }).join('');

  const emptyCount = students.filter(st => !(st.savedTeacherComment || '').trim()).length;
  document.getElementById('cc-main').innerHTML = `
    ${locked ? `<div class="result-locked-note">This ${escapeHtml(examType)} result has been published, so comments can no longer be changed. Ask the admin to unpublish it if a correction is needed.</div>` : ''}
    <div class="cc-toolbar">
      <span class="cc-saved">${students.length} pupil${students.length === 1 ? '' : 's'} · <span id="cc-empty-count">${emptyCount}</span> without a comment</span>
      <span class="spacer"></span>
      <span class="cc-dirty" id="cc-dirty" style="display:none;"></span>
      ${locked ? '' : `<button class="act-btn btn-exp" onclick="ccAutoFillEmpty()">&#x21bb; Auto-fill empty comments</button>
      <button class="act-btn btn-save" id="cc-save-btn" onclick="ccSaveAll(this)">Save All</button>`}
    </div>
    <div class="cc-list">${rows || '<div class="card"><div class="card-body" style="padding:24px;color:var(--text-3);text-align:center">No pupils in this class.</div></div>'}</div>
    ${locked || !students.length ? '' : `<div class="cc-toolbar" style="margin-top:12px;"><span class="spacer"></span><button class="act-btn btn-save" onclick="ccSaveAll(this)">Save All</button></div>`}`;
  ccUpdateDirty();
}

function ccMarkDirty(studentId) {
  cc.dirty.add(studentId);
  document.getElementById(`cc-row-${studentId}`)?.classList.add('dirty');
  ccSetRowSaved(studentId, false);
  ccUpdateDirty();
}

// Each pupil's own Save button: "Save" while there are unsaved changes, "Saved" once stored.
function ccSetRowSaved(studentId, saved) {
  document.getElementById(`cc-row-${studentId}`)?.classList.toggle('dirty', !saved);
  const btn = document.getElementById(`cc-save-${studentId}`);
  if (!btn) return;
  btn.disabled = saved;
  btn.textContent = saved ? 'Saved' : 'Save';
}

function ccUpdateDirty() {
  const el = document.getElementById('cc-dirty');
  if (el) {
    el.style.display = cc.dirty.size ? '' : 'none';
    el.textContent = `● ${cc.dirty.size} unsaved change${cc.dirty.size === 1 ? '' : 's'}`;
  }
  const empty = document.getElementById('cc-empty-count');
  if (empty && cc.data) {
    empty.textContent = cc.data.students.filter(st => !(document.getElementById(`cc-text-${st.id}`)?.value || '').trim()).length;
  }
}

function ccSetText(studentId, text) {
  const box = document.getElementById(`cc-text-${studentId}`);
  if (!box || box.disabled) return;
  box.value = text;
  ccMarkDirty(studentId);
}

function ccUsePreset(studentId, select) {
  if (select.value) ccSetText(studentId, select.value);
  select.value = '';
}

function ccAuto(studentId) {
  const st = cc.data.students.find(s => s.id === studentId);
  if (st?.suggestedTeacherComment) ccSetText(studentId, st.suggestedTeacherComment);
}

function ccAutoFillEmpty() {
  let filled = 0;
  cc.data.students.forEach(st => {
    const box = document.getElementById(`cc-text-${st.id}`);
    if (box && !box.value.trim() && ccHasScores(st) && st.suggestedTeacherComment) {
      ccSetText(st.id, st.suggestedTeacherComment);
      filled++;
    }
  });
  showToast(filled ? `Filled ${filled} comment${filled === 1 ? '' : 's'} — review them, then Save All` : 'No empty comments to fill for pupils with scores');
}

async function ccSaveComments(studentIds) {
  const comments = studentIds.map(studentId => ({ studentId, comment: document.getElementById(`cc-text-${studentId}`)?.value || '' }));
  await apiFetch('/api/teacher/class-comments', {
    method: 'POST',
    body: JSON.stringify({ classCode: cc.data.classCode, examType: cc.data.examType, comments }),
  });
  comments.forEach(({ studentId, comment }) => {
    const st = cc.data.students.find(s => s.id === studentId);
    if (st) st.savedTeacherComment = comment;
    // Only mark saved if nothing was typed while the save was in flight.
    if ((document.getElementById(`cc-text-${studentId}`)?.value || '') === comment) {
      cc.dirty.delete(studentId);
      ccSetRowSaved(studentId, true);
    }
  });
  ccUpdateDirty();
  return comments;
}

async function ccSaveOne(studentId, btn) {
  if (!cc.dirty.has(studentId)) return;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    await ccSaveComments([studentId]);
    const st = cc.data.students.find(s => s.id === studentId);
    showToast(`Comment saved for ${st?.name || studentId}`);
  } catch (err) {
    ccSetRowSaved(studentId, false);
    showToast(err.message);
  }
}

async function ccSaveAll(btn) {
  if (!cc.dirty.size) return showToast('Nothing to save — all comments are up to date');
  btn.disabled = true;
  try {
    const comments = await ccSaveComments([...cc.dirty]);
    showToast(`Saved ${comments.length} comment${comments.length === 1 ? '' : 's'}`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

window.addEventListener('beforeunload', e => {
  if (cc.dirty.size) { e.preventDefault(); e.returnValue = ''; }
});

// Line under the teacher's name on the sidebar card: a class teacher sees
// their class ("Year 6"); a subject teacher sees their subjects, or just
// "Subject Teacher" once there are more than three.
function teacherCardLabel(contexts) {
  const classes = [...new Set(contexts.filter(c => c.teacherType === 'class_teacher').map(c => c.classLabel))];
  if (classes.length) return classes.join(', ');
  const subjects = [...new Set(contexts.map(c => c.subjectName))];
  if (!subjects.length) return 'No assignments';
  return subjects.length > 3 ? 'Subject Teacher' : subjects.join(', ');
}

async function init() {
  try {
    const session = await apiFetch('/api/session');
    if (session.user.role !== 'teacher') {
      window.location.replace('/signin');
      return;
    }
    state.user = session.user;

    const setup = await apiFetch('/api/teacher/result-contexts');
    state.academic = setup.academic;
    state.contexts = setup.contexts || [];

    const teacher = setup.teacher || state.user;
    renderUserAvatar(document.getElementById('t-avatar'), state.user);
    document.getElementById('t-name').textContent = teacher.name;
    const chipEl = document.getElementById('t-chip'); if (chipEl) chipEl.textContent = teacher.chip || teacher.name.toUpperCase();
    document.getElementById('t-greeting').textContent = `${greeting()}, ${teacher.firstName}.`;
    loadTopbarSession();

    document.getElementById('t-subj').textContent = teacherCardLabel(state.contexts);
    document.querySelectorAll('.ct-only').forEach(el => { el.style.display = classTeacherClasses().length ? '' : 'none'; });
    loadGradeScaleFromServer();
    document.getElementById('ctx-session').textContent = `${state.academic.sessionLabel} - ${state.academic.termLabel}`;
    // the dashboard's line: the current term and session, then today's date
    const dashSub = document.getElementById('t-dash-sub');
    if (dashSub) dashSub.textContent = [[state.academic.termLabel, state.academic.sessionLabel].filter(Boolean).join(', '), new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })].filter(Boolean).join(' · ');
    document.getElementById('re-examtype').value = 'Mid-Term Exam';

    if (!state.contexts.length) {
      document.getElementById('results-main').innerHTML = `<div class="ep-wrap"><div class="ep-icon"><svg width="30" height="30" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.3"/><line x1="8" y1="5" x2="8" y2="9.2"/><circle cx="8" cy="11.3" r="0.2" fill="currentColor" stroke="none"/></svg></div><div class="ep-title">No Assignments</div><div class="ep-desc">Ask the admin to assign classes and subjects before uploading results.</div></div>`;
      populateDashboard();
      populateStudents();
      renderPublished();
      return;
    }

    // class is picked for them, but the subject starts on "Select subject..." so they choose it
    populateClassAndSubjectControls({ classCode: state.contexts[0].classCode });
    await refreshAllResults();
    populateDashboard();
    populateStudents();
    renderPublished();
    await onContextChange();
  } catch (err) {
    showToast(err.message);
  }
}

function populateDashboard() {
  const assignedStudents = uniqueStudents();
  document.getElementById('d-students').textContent = assignedStudents.length;
  const classCount = uniqueContextClasses().length;
  document.getElementById('d-class-count').textContent = `${classCount} class${classCount === 1 ? '' : 'es'}`;

  let pending = 0;
  let published = 0;
  state.contexts.forEach(ctx => {
    EXAM_TYPES.forEach(exam => {
      const result = resultFor(ctx.id, exam);
      const count = Object.keys(result.entries || {}).length;
      if (count) published++;
      else pending++;
    });
  });
  document.getElementById('d-pending').textContent = pending;
  document.getElementById('pending-badge').textContent = pending;
  document.getElementById('d-pub').textContent = published;

  const avg = assignedStudents.length
    ? Math.round(assignedStudents.reduce((sum, stu) => sum + Number(stu.avg || 0), 0) / assignedStudents.length)
    : 0;
  document.getElementById('d-avg').textContent = assignedStudents.length ? `${avg}%` : '-';

  const colors = ['var(--green-bg)', 'var(--blue-bg)', 'var(--amber-bg)'];
  const cvals = ['var(--green)', 'var(--blue)', 'var(--amber)'];
  document.getElementById('d-classes').innerHTML = state.contexts.map((ctx, i) => {
    const result = resultFor(ctx.id, 'Mid-Term Exam');
    const entered = Object.keys(result.entries || {}).length;
    return `<div class="class-item" onclick="setContextFromCard(${ctx.id})">
      <div class="class-icon" style="background:${colors[i % colors.length]};color:${cvals[i % cvals.length]};">#</div>
      <div><div class="class-name">${escapeHtml(ctx.subjectName)} - ${escapeHtml(ctx.classLabel)}</div><div class="class-sub">${ctx.students.length} students</div></div>
      <div class="class-meta"><div class="class-avg" style="color:${cvals[i % cvals.length]};">${entered}/${ctx.students.length}</div><div class="class-count">mid-term saved</div></div>
    </div>`;
  }).join('') || '<div style="color:var(--text-3);font-size:12px;">No assigned contexts.</div>';

  const activities = [];
  state.contexts.forEach(ctx => {
    EXAM_TYPES.forEach(exam => {
      const result = resultFor(ctx.id, exam);
      if (Object.keys(result.entries || {}).length) {
        activities.push({
          text: `<strong>${escapeHtml(exam)}</strong> results saved for ${escapeHtml(ctx.classLabel)} - ${escapeHtml(ctx.subjectName)}`,
          time: result.savedAt,
          iso: result.savedAtIso || '',
        });
      }
    });
  });
  activities.sort((a, b) => String(b.iso).localeCompare(String(a.iso)));
  document.getElementById('d-activity').innerHTML = (activities.length ? activities : [{ text: 'No recent activity recorded yet.', time: '' }]).map(a =>
    `<div class="activity-item"><span class="act-dot" style="background:var(--green);"></span><div><div class="act-text">${a.text}</div>${a.time ? `<div class="act-time">${escapeHtml(a.time)}</div>` : ''}</div></div>`
  ).join('');

  const sorted = [...assignedStudents].sort((a, b) => Number(b.avg) - Number(a.avg));
  const top = sorted[0];
  const low = sorted[sorted.length - 1];
  document.getElementById('d-stats').innerHTML = `
    <div class="perf-row"><span class="perf-key">Top Student</span><span class="perf-val pv-green">${top ? escapeHtml(top.name) : '-'}</span></div>
    <div class="perf-row"><span class="perf-key">Top Score</span><span class="perf-val pv-green">${top ? `${top.avg}%` : '-'}</span></div>
    <div class="perf-row"><span class="perf-key">Needs Support</span><span class="perf-val pv-red">${low ? escapeHtml(low.name) : '-'}</span></div>
    <div class="perf-row"><span class="perf-key">Contexts</span><span class="perf-val">${state.contexts.length}</span></div>`;

  const dist = {};
  assignedStudents.forEach(stu => {
    const grade = scoreToGrade(stu.avg);
    dist[grade] = (dist[grade] || 0) + 1;
  });
  const total = assignedStudents.length || 1;
  document.getElementById('d-grades').innerHTML = Object.entries(dist).map(([grade, count]) =>
    `<div style="display:flex;align-items:center;gap:10px;margin-bottom:7px;">
      <span style="font-family:'DM Mono',monospace;font-size:11px;font-weight:700;color:${gradeColor(grade)};width:22px;">${grade}</span>
      <div style="flex:1;height:6px;background:var(--black-4);border-radius:99px;overflow:hidden;">
        <div style="width:${Math.round(count / total * 100)}%;height:100%;background:${gradeColor(grade)};border-radius:99px;"></div>
      </div>
      <span style="font-size:10px;color:var(--text-3);font-family:'DM Mono',monospace;width:20px;text-align:right;">${count}</span>
    </div>`
  ).join('');
}

function populateStudents() {
  const tbody = document.getElementById('stu-tbody');
  const all = uniqueStudents().sort((a, b) => Number(b.avg) - Number(a.avg));
  tbody.innerHTML = '';
  all.forEach((student, i) => {
    const grade = scoreToGrade(student.avg);
    const tr = document.createElement('tr');
    tr.dataset.name = student.name.toLowerCase();
    tr.dataset.id = `${student.id} ${student.username || ''}`.toLowerCase();
    tr.innerHTML = `
      <td><span style="color:var(--text-3);font-family:'DM Mono',monospace;font-size:11px;">${i + 1}</span></td>
      <td>${pupilAvatar(student)}<strong>${escapeHtml(student.name)}</strong></td>
      <td style="font-family:'DM Mono',monospace;font-size:11px;color:var(--text-3);">${escapeHtml(student.id)}</td>
      <td style="font-family:'DM Mono',monospace;font-weight:700;">${student.username ? escapeHtml(student.username) : '<span style="color:var(--text-3);font-weight:400;">—</span>'}</td>
      <td style="color:var(--text-2);">Class ${escapeHtml(student.cls)}</td>
      <td style="font-family:'DM Mono',monospace;font-weight:700;">${student.avg}%</td>
      <td><span class="grade-pill ${gradeClass(student.avg)}">${grade}</span></td>
      <td><div class="att-bar"><div class="att-track"><div class="att-fill" style="width:${student.att}%;background:${student.att >= 90 ? 'var(--green)' : student.att >= 75 ? 'var(--amber)' : 'var(--red)'};"></div></div><span style="font-size:10px;color:var(--text-3);font-family:'DM Mono',monospace;">${student.att}%</span></div></td>`;
    tbody.appendChild(tr);
  });
  document.getElementById('stu-subtitle').textContent = `${all.length} assigned students`;
  document.getElementById('stu-card-title').textContent = 'Assigned Student Roster';
}

function filterStudents() {
  const q = document.getElementById('stu-search').value.toLowerCase();
  document.querySelectorAll('#stu-tbody tr').forEach(tr => {
    tr.style.display = (tr.dataset.name.includes(q) || tr.dataset.id.includes(q)) ? '' : 'none';
  });
}

async function setContextFromCard(contextId) {
  const ctx = state.contexts.find(item => Number(item.id) === Number(contextId));
  if (!ctx) return;
  document.getElementById('re-class').value = ctx.classCode;
  populateSubjectControl(ctx.subjectId);
  document.getElementById('re-subject').value = String(ctx.subjectId);
  switchTab('results', null);
  await onContextChange();
}

async function onContextChange() {
  const classCode = document.getElementById('re-class').value;
  const previousSubject = document.getElementById('re-subject').value;
  populateSubjectControl(previousSubject);
  const examSelect = document.getElementById('re-examtype');
  if (!examSelect.value) examSelect.value = 'Mid-Term Exam';

  state.currentContext = findSelectedContext();
  state.currentExam = examSelect.value;
  state.currentStudentIndex = null;
  state.gridSearch = '';

  if (!state.currentContext || !state.currentExam) {
    document.getElementById('results-main').innerHTML = `<div class="ep-wrap"><div class="ep-icon"><svg width="30" height="30" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2" width="10" height="12.5" rx="1.5"/><line x1="5.5" y1="7" x2="10.5" y2="7"/><line x1="5.5" y1="10" x2="10.5" y2="10"/><line x1="5.5" y1="4.5" x2="8" y2="4.5"/></svg></div><div class="ep-title">No Context Selected</div><div class="ep-desc">Choose one of your admin-assigned class and subject contexts.</div></div>`;
    return;
  }

  const students = await apiFetch(`/api/teacher/result-contexts/${state.currentContext.id}/students`);
  const result = await apiFetch(`/api/teacher/results?contextId=${encodeURIComponent(state.currentContext.id)}&examType=${encodeURIComponent(state.currentExam)}`);
  state.students = students.students || [];
  state.resultsByKey[entryKey(state.currentContext.id, state.currentExam)] = result.result;
  if (canRateSkills()) await loadSkillRatingsForContext();
  renderResultsGrid();
}

function renderResultsGrid() {
  const ctx = state.currentContext;
  const saved = resultFor(ctx.id, state.currentExam);
  const isCA = state.currentExam !== 'Final Exam';
  const caMax = caMaxForExamType(state.currentExam);
  const students = state.students;
  const entered = students.filter(student => saved.entries?.[student.id]?.total != null).length;
  const pct = students.length ? Math.round((entered / students.length) * 100) : 0;
  const vals = Object.values(saved.entries || {}).map(entry => entry.total).filter(value => value != null);
  const avg = vals.length ? Math.round(vals.reduce((sum, value) => sum + value, 0) / vals.length) : null;

  const q = state.gridSearch.toLowerCase();
  const filtered = q
    ? students.filter(student => student.name.toLowerCase().includes(q) || student.id.toLowerCase().includes(q))
    : students;
  const draft = saved.published ? {} : readDraft();

  const rows = filtered.map(student => {
    const idx = students.indexOf(student);
    const rec = saved.entries?.[student.id];
    const typed = draft[student.id];
    const caV = typed ? escapeHtml(typed.ca) : rec ? rec.ca ?? '' : '';
    const exV = typed ? escapeHtml(typed.ex) : rec ? rec.exam ?? '' : '';
    const total = rec ? rec.total : null;
    const scorePct = pctForExam(total, state.currentExam);
    const grade = scorePct != null ? scoreToGrade(scorePct) : '-';
    const color = gradeColor(grade);
    const statusChip = rec ? '<span class="chip-green">Saved</span>' : '<span class="chip-gray">Empty</span>';
    return `<tr id="row-${student.id}" class="${rec ? 'row-saved' : ''}">
      <td><div class="stu-cell">${pupilAvatar(student)}<div><div class="stu-full">${escapeHtml(student.name)}</div><div class="stu-id">${escapeHtml(student.id)}</div></div></div></td>
      <td><div class="score-wrap"><input type="text" inputmode="numeric" autocomplete="off" data-max="${caMax}" data-col="ca" class="score-input score-field${caV !== '' ? ' has-val' : ''}" id="ca-${student.id}" value="${caV}" placeholder="-" oninput="calcRow(${jsArg(student.id)},${jsArg(isCA ? 'ca' : 'both')})"><span class="max-lbl">/${caMax}</span></div></td>
      ${!isCA ? `<td><div class="score-wrap"><input type="text" inputmode="numeric" autocomplete="off" data-max="70" data-col="ex" class="score-input score-field${exV !== '' ? ' has-val' : ''}" id="ex-${student.id}" value="${exV}" placeholder="-" oninput="calcRow(${jsArg(student.id)},'both')"><span class="max-lbl">/70</span></div></td>` : ''}
      <td class="tot-cell" id="tot-${student.id}" style="color:${total != null ? color : 'var(--text-3)'};">${total != null ? total : '-'}</td>
      <td class="grade-cell"><span class="grade-pill ${scorePct != null ? gradeClass(scorePct) : ''}" id="grd-${student.id}" style="${total == null ? 'background:var(--black-3);color:var(--text-3);' : ''}">${grade}</span></td>
      <td class="stat-cell" id="sta-${student.id}">${statusChip}</td>
      <td class="act-cell"><button class="row-open-btn" onclick="openStudentPanel(${idx})" title="Open focused entry for ${escapeHtml(student.name)}">Open</button></td>
    </tr>`;
  }).join('');

  document.getElementById('results-main').innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <span class="card-title">${escapeHtml(ctx.classLabel)} &middot; ${escapeHtml(ctx.subjectName)} &middot; ${escapeHtml(state.currentExam)}</span>
          <div style="font-size:10px;color:var(--text-3);margin-top:3px;font-family:'DM Mono',monospace;">${entered} / ${students.length} entered${avg != null ? ` &middot; Class avg ${avg}` : ''}</div>
        </div>
        <span class="${saved.savedAt ? 'chip-green' : 'chip-amber'}">${saved.savedAt ? `Saved - ${escapeHtml(saved.savedAt)}` : 'Not yet saved'}</span>
      </div>
      <div class="card-body">
        ${Object.keys(draft).length ? `<div class="chip-amber" style="display:block;margin-bottom:14px;padding:10px 12px;font-size:12px;line-height:1.5;">Scores you typed earlier but did not save are back in the boxes. Check them, then press Save All.</div>` : ''}
        <div class="prog-track" style="margin-bottom:16px;"><div class="prog-fill" style="width:${pct}%;"></div></div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;flex-wrap:wrap;">
          <span style="font-size:11px;color:var(--text-3);">${filtered.length} student${filtered.length !== 1 ? 's' : ''}</span>
          <input class="grid-search" id="grid-search-input" placeholder="Search student..." value="${escapeHtml(state.gridSearch)}" oninput="state.gridSearch=this.value;renderResultsGrid();" style="margin-left:auto;">
        </div>
        <div class="entry-table-wrap">
          <table class="entry-table" id="entry-table-el">
            <thead><tr>
              <th style="min-width:190px;">Student</th>
              <th class="c">CA /${caMax}</th>
              ${!isCA ? '<th class="c">Exam /70</th>' : ''}
              <th class="c">Total</th>
              <th class="c">Grade</th>
              <th class="c">Status</th>
              <th class="c">&nbsp;</th>
            </tr></thead>
            <tbody>${rows || `<tr><td colspan="7" style="text-align:center;color:var(--text-3);padding:24px;background:var(--black-2);">No students match your search.</td></tr>`}</tbody>
          </table>
        </div>
        <div class="tbl-actions"><button class="act-btn btn-clear" onclick="clearSheet()">Clear All</button><button class="act-btn btn-exp" onclick="exportResultsCsv()">Export CSV</button><button class="act-btn btn-save" onclick="saveResults()">Save All</button></div>
      </div>
    </div>`;
  // rows brought back from the draft show their total, grade and "Unsaved"
  filtered.filter(student => draft[student.id]).forEach(student => calcRow(student.id, isCA ? 'ca' : 'both'));
  applyResultLock();
}

// A published result is read-only for teachers (the server enforces this
// too): grey out every score/rating box and hide the save/clear buttons.
function applyResultLock() {
  const saved = resultFor(state.currentContext.id, state.currentExam);
  if (!saved.published) return;
  const main = document.getElementById('results-main');
  main.querySelectorAll('input, select, textarea').forEach(el => {
    if (el.id !== 'grid-search-input') el.disabled = true;
  });
  main.querySelectorAll('.btn-save, .btn-clear, .ep-save-btn, .ep-clear-btn').forEach(btn => { btn.style.display = 'none'; });
  main.insertAdjacentHTML('afterbegin', `<div class="result-locked-note">This ${escapeHtml(state.currentExam)} result for ${escapeHtml(state.currentContext.classLabel)} has been published, so scores can no longer be changed. Ask the admin to unpublish it if a correction is needed.</div>`);
}

async function openStudentPanel(idx) {
  state.currentStudentIndex = idx;
  if (canRateSkills()) await loadSkillRatingsForContext();
  renderStudentPanel();
}

function renderStudentPanel() {
  const idx = state.currentStudentIndex;
  const student = state.students[idx];
  const ctx = state.currentContext;
  const saved = resultFor(ctx.id, state.currentExam);
  const rec = saved.entries?.[student.id];
  const isCA = state.currentExam !== 'Final Exam';
  const caMax = caMaxForExamType(state.currentExam);
  const caLabel = isCA ? 'Mid-Term Score' : 'Continuous Assessment';
  const typed = saved.published ? null : readDraft()[student.id];
  const caVal = typed ? escapeHtml(typed.ca) : rec ? rec.ca ?? '' : '';
  const exVal = typed ? escapeHtml(typed.ex) : rec ? rec.exam ?? '' : '';
  const total = rec ? rec.total : null;
  const scorePct = pctForExam(total, state.currentExam);
  const grade = scorePct != null ? scoreToGrade(scorePct) : '-';
  const color = gradeColor(grade);
  const remark = scorePct == null ? '' : scorePct >= 80 ? 'Excellent' : scorePct >= 65 ? 'Very Good' : scorePct >= 50 ? 'Good' : 'Below Average';
  const remarkClass = scorePct == null ? '' : scorePct >= 80 ? 'rm-ex' : scorePct >= 65 ? 'rm-vg' : scorePct >= 50 ? 'rm-gd' : 'rm-av';

  document.getElementById('results-main').innerHTML = `
    <div class="entry-panel">
      <div class="ep-nav">
        <button class="ep-back-btn" onclick="backToGrid()">Back to Grid</button>
        <span style="font-size:11px;color:var(--text-3);">Student ${idx + 1} of ${state.students.length}</span>
        <div class="ep-nav-arrows">
          <button class="ep-arr-btn" onclick="navigateStudent(-1)" ${idx <= 0 ? 'disabled' : ''} title="Previous student">&lt;</button>
          <button class="ep-arr-btn" onclick="navigateStudent(1)" ${idx >= state.students.length - 1 ? 'disabled' : ''} title="Next student">&gt;</button>
        </div>
      </div>
      <div class="ep-who">
        ${pupilAvatar(student, 'ep-who-av')}
        <div><div class="ep-who-name">${escapeHtml(student.name)}</div><div class="ep-who-id">${escapeHtml(student.id)}</div></div>
        <div class="ep-who-pos"><div class="ep-pos-num">${escapeHtml(ctx.classLabel)} - ${escapeHtml(ctx.subjectName)}</div><div class="ep-pos-num" style="margin-top:2px;">${escapeHtml(state.currentExam)}</div></div>
      </div>
      <div class="ep-score-row">
        <div class="ep-score-box">
          <div class="ep-score-lbl">${caLabel} <span style="opacity:0.5;">(max ${caMax})</span></div>
          <input type="text" inputmode="numeric" autocomplete="off" data-max="${caMax}" data-col="ep" id="ep-ca" class="ep-input-big score-field${caVal !== '' ? ' has-val' : ''}" value="${caVal}" placeholder="-" oninput="epCalc(${jsArg(student.id)},${jsArg(isCA ? 'ca' : 'both')})">
          <div class="ep-max-lbl">out of ${caMax}</div>
        </div>
        ${!isCA ? `<div class="ep-score-box">
          <div class="ep-score-lbl">Examination Score <span style="opacity:0.5;">(max 70)</span></div>
          <input type="text" inputmode="numeric" autocomplete="off" data-max="70" data-col="ep" id="ep-ex" class="ep-input-big score-field${exVal !== '' ? ' has-val' : ''}" value="${exVal}" placeholder="-" oninput="epCalc(${jsArg(student.id)},'both')">
          <div class="ep-max-lbl">out of 70</div>
        </div>` : `<div class="ep-score-box" style="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;"><div style="font-size:11px;color:var(--text-3);">CA-only exam</div><div style="font-size:11px;color:var(--text-3);">No exam score required</div></div>`}
      </div>
      <div class="ep-result-box">
        <div class="ep-total-block"><div class="ep-total-num" id="ep-total" style="color:${color};">${total != null ? total : '-'}</div><div class="ep-total-lbl">Total Score</div></div>
        <div style="width:1px;height:50px;background:var(--border);"></div>
        <div class="ep-grade-block"><div class="ep-grade-lbl2">Grade</div><div class="ep-grade-big" id="ep-grade" style="color:${color};">${grade}</div></div>
        <div style="width:1px;height:50px;background:var(--border);"></div>
        <div class="ep-remark">${remark ? `<span class="ep-remark-tag remark-tag ${remarkClass}" id="ep-remark-tag">${remark}</span>` : `<span id="ep-remark-tag" style="font-size:11px;color:var(--text-3);">Enter scores to see remark</span>`}</div>
        <div style="margin-left:auto;font-size:10px;color:${rec ? 'var(--green)' : 'var(--text-3)'};font-family:'DM Mono',monospace;" id="ep-saved-at">${rec ? `Saved - ${escapeHtml(saved.savedAt)}` : 'Unsaved'}</div>
      </div>
      ${renderSkillRatingsPanel(student)}
      <div class="ep-actions">
        <button class="ep-clear-btn" onclick="epClear(${jsArg(student.id)})">Clear</button>
        <button class="ep-save-btn" onclick="epSave(${jsArg(student.id)}, ${jsArg(isCA ? 'ca' : 'both')})">Save Score</button>
      </div>
    </div>`;
  if (typed) epCalc(student.id, isCA ? 'ca' : 'both');
  applyResultLock();
}


function renderSkillRatingsPanel(student) {
  if (!canRateSkills()) return '';
  const ratings = skillRatingsFor(state.currentContext.id, state.currentExam)[student.id] || {};
  const groupHtml = SKILL_GROUPS.map(group => `
    <div style="background:var(--black-2);border:1px solid var(--border);border-radius:var(--radius);padding:14px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;">
        <div style="font-size:11px;font-weight:700;color:var(--text-1);">${escapeHtml(group.title)}</div>
        <span style="font-size:9px;color:var(--text-3);font-family:'DM Mono',monospace;">Scale 1-5</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;">
        ${group.skills.map(([key, label]) => {
          const value = ratings[group.key]?.[key] ?? '';
          return `<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--black-3);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px 10px;">
            <span style="font-size:11px;color:var(--text-2);line-height:1.25;">${escapeHtml(label)}</span>
            <select class="ctrl-select" id="skill-${group.key}-${key}" style="min-width:64px;width:64px;padding:6px 8px;font-family:'DM Mono',monospace;">
              <option value="">-</option>
              ${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${Number(value) === n ? 'selected' : ''}>${n}</option>`).join('')}
            </select>
          </label>`;
        }).join('')}
      </div>
    </div>`).join('');
  return `
    <div style="margin-bottom:18px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;">
        <div>
          <div style="font-size:12px;font-weight:700;color:var(--text-1);">Class Teacher Skills Rating</div>
          <div style="font-size:10px;color:var(--text-3);font-family:'DM Mono',monospace;margin-top:2px;">These ratings print on the PDF result.</div>
        </div>
        <button class="ep-save-btn" onclick="saveSkillRatings(${jsArg(student.id)})" style="padding:8px 16px;font-size:12px;">Save Skills</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:14px;">${groupHtml}</div>
      <div style="font-size:10px;color:${ratings.updatedAt ? 'var(--green)' : 'var(--text-3)'};font-family:'DM Mono',monospace;margin-top:8px;" id="skill-saved-at">${ratings.updatedAt ? `Skills saved - ${escapeHtml(ratings.updatedAt)}` : 'Skills not saved yet'}</div>
    </div>`;
}

function epCalc(stuId, mode) {
  const caEl = document.getElementById('ep-ca');
  const exEl = document.getElementById('ep-ex');
  const totalEl = document.getElementById('ep-total');
  const gradeEl = document.getElementById('ep-grade');
  const remarkEl = document.getElementById('ep-remark-tag');
  const savedEl = document.getElementById('ep-saved-at');
  const ca = caEl ? parseInt(caEl.value, 10) : NaN;
  const ex = exEl ? parseInt(exEl.value, 10) : NaN;
  const caMax = caMaxForExamType(state.currentExam);
  if (caEl) rememberDraft(stuId, caEl.value, exEl ? exEl.value : '');

  if (caEl) {
    caEl.classList.toggle('err-val', caEl.value !== '' && (Number.isNaN(ca) || ca < 0 || ca > caMax));
    caEl.classList.toggle('has-val', caEl.value !== '' && !caEl.classList.contains('err-val'));
  }
  if (exEl) {
    exEl.classList.toggle('err-val', exEl.value !== '' && (Number.isNaN(ex) || ex < 0 || ex > 70));
    exEl.classList.toggle('has-val', exEl.value !== '' && !exEl.classList.contains('err-val'));
  }

  let total = null;
  if (mode === 'ca' && caEl.value !== '' && !Number.isNaN(ca)) total = ca;
  if (mode === 'both' && caEl.value !== '' && !Number.isNaN(ca) && exEl?.value !== '' && !Number.isNaN(ex)) total = ca + ex;

  if (total != null) {
    const scorePct = pctForExam(total, state.currentExam);
    const grade = scoreToGrade(scorePct);
    const color = gradeColor(grade);
    const remark = scorePct >= 80 ? 'Excellent' : scorePct >= 65 ? 'Very Good' : scorePct >= 50 ? 'Good' : 'Below Average';
    const remarkClass = scorePct >= 80 ? 'rm-ex' : scorePct >= 65 ? 'rm-vg' : scorePct >= 50 ? 'rm-gd' : 'rm-av';
    totalEl.textContent = total;
    totalEl.style.color = color;
    gradeEl.textContent = grade;
    gradeEl.style.color = color;
    remarkEl.textContent = remark;
    remarkEl.className = `ep-remark-tag remark-tag ${remarkClass}`;
    savedEl.textContent = 'Unsaved';
    savedEl.style.color = 'var(--amber)';
  } else {
    totalEl.textContent = '-';
    totalEl.style.color = 'var(--text-3)';
    gradeEl.textContent = '-';
    gradeEl.style.color = 'var(--text-3)';
    remarkEl.textContent = 'Enter scores to see remark';
    remarkEl.className = '';
    savedEl.textContent = 'Unsaved';
    savedEl.style.color = 'var(--text-3)';
  }
}

async function epSave(stuId, mode) {
  const caEl = document.getElementById('ep-ca');
  const exEl = document.getElementById('ep-ex');
  const ca = caEl && caEl.value !== '' ? parseInt(caEl.value, 10) : null;
  const ex = exEl && exEl.value !== '' ? parseInt(exEl.value, 10) : null;
  const caMax = caMaxForExamType(state.currentExam);
  if (ca === null) return showToast('Enter a CA score');
  if (ca < 0 || ca > caMax) return showToast(`CA score must be 0-${caMax}`);
  if (mode === 'both' && ex === null) return showToast('Enter an exam score');
  if (mode === 'both' && (ex < 0 || ex > 70)) return showToast('Exam score must be 0-70');

  try {
    const data = await apiFetch('/api/teacher/results', {
      method: 'POST',
      body: JSON.stringify({
        contextId: state.currentContext.id,
        examType: state.currentExam,
        replaceAll: false,
        entries: [{ studentId: stuId, ca, exam: ex }],
      }),
    });
    state.resultsByKey[entryKey(state.currentContext.id, state.currentExam)] = data.result;
    forgetDraft(stuId);
    showToast(`Score saved for ${state.students[state.currentStudentIndex].name}`);
    populateDashboard();
    renderPublished();
    if (state.currentStudentIndex < state.students.length - 1) {
      setTimeout(() => {
        state.currentStudentIndex += 1;
        renderStudentPanel();
      }, 500);
    } else {
      renderStudentPanel();
    }
  } catch (err) {
    showToast(err.message);
  }
}

function collectSkillRatings() {
  const payload = { affective: {}, psychomotor: {} };
  for (const group of SKILL_GROUPS) {
    for (const [key, label] of group.skills) {
      const el = document.getElementById(`skill-${group.key}-${key}`);
      const value = Number(el?.value);
      if (!Number.isInteger(value) || value < 1 || value > 5) {
        throw new Error(`Rate ${label} from 1 to 5`);
      }
      payload[group.key][key] = value;
    }
  }
  return payload;
}

async function saveSkillRatings(stuId) {
  if (!canRateSkills()) return showToast('Only class teachers can save skill ratings');
  let ratings;
  try {
    ratings = collectSkillRatings();
  } catch (err) {
    showToast(err.message);
    return;
  }
  try {
    const data = await apiFetch('/api/teacher/skills', {
      method: 'POST',
      body: JSON.stringify({
        contextId: state.currentContext.id,
        examType: state.currentExam,
        studentId: stuId,
        ...ratings,
      }),
    });
    const key = skillsKey(state.currentContext.id, state.currentExam);
    state.skillRatingsByKey[key] = {
      ...(state.skillRatingsByKey[key] || {}),
      [stuId]: data.rating,
    };
    const savedAt = document.getElementById('skill-saved-at');
    if (savedAt) {
      savedAt.textContent = `Skills saved - ${data.rating.updatedAt}`;
      savedAt.style.color = 'var(--green)';
    }
    showToast('Skill ratings saved');
  } catch (err) {
    showToast(err.message);
  }
}

function epClear(stuId) {
  const caEl = document.getElementById('ep-ca');
  const exEl = document.getElementById('ep-ex');
  if (caEl) {
    caEl.value = '';
    caEl.classList.remove('has-val', 'err-val');
  }
  if (exEl) {
    exEl.value = '';
    exEl.classList.remove('has-val', 'err-val');
  }
  epCalc(stuId, exEl ? 'both' : 'ca');
}

function backToGrid() {
  state.currentStudentIndex = null;
  renderResultsGrid();
}

function navigateStudent(dir) {
  const next = state.currentStudentIndex + dir;
  if (next < 0 || next >= state.students.length) return;
  state.currentStudentIndex = next;
  renderStudentPanel();
}

function calcRow(stuId, mode) {
  const caEl = document.getElementById(`ca-${stuId}`);
  const exEl = document.getElementById(`ex-${stuId}`);
  const totalEl = document.getElementById(`tot-${stuId}`);
  const gradeEl = document.getElementById(`grd-${stuId}`);
  const statusEl = document.getElementById(`sta-${stuId}`);
  const ca = caEl ? parseInt(caEl.value, 10) : NaN;
  const ex = exEl ? parseInt(exEl.value, 10) : NaN;
  const caMax = caMaxForExamType(state.currentExam);
  if (caEl) rememberDraft(stuId, caEl.value, exEl ? exEl.value : '');

  if (caEl) {
    caEl.classList.toggle('err-val', caEl.value !== '' && (Number.isNaN(ca) || ca < 0 || ca > caMax));
    caEl.classList.toggle('has-val', caEl.value !== '' && !caEl.classList.contains('err-val'));
  }
  if (exEl) {
    exEl.classList.toggle('err-val', exEl.value !== '' && (Number.isNaN(ex) || ex < 0 || ex > 70));
    exEl.classList.toggle('has-val', exEl.value !== '' && !exEl.classList.contains('err-val'));
  }

  let total = null;
  if (mode === 'ca' && caEl.value !== '' && !Number.isNaN(ca)) total = ca;
  if (mode === 'both' && caEl.value !== '' && !Number.isNaN(ca) && exEl?.value !== '' && !Number.isNaN(ex)) total = ca + ex;

  if (total != null) {
    const scorePct = pctForExam(total, state.currentExam);
    const grade = scoreToGrade(scorePct);
    totalEl.textContent = total;
    totalEl.style.color = gradeColor(grade);
    gradeEl.textContent = grade;
    gradeEl.className = `grade-pill ${gradeClass(scorePct)}`;
    gradeEl.style.cssText = '';
    statusEl.innerHTML = '<span class="chip-amber">Unsaved</span>';
  } else {
    totalEl.textContent = '-';
    totalEl.style.color = 'var(--text-3)';
    gradeEl.textContent = '-';
    gradeEl.className = 'grade-pill';
    gradeEl.style.cssText = 'background:var(--black-3);color:var(--text-3);';
    statusEl.innerHTML = '<span class="chip-gray">Empty</span>';
  }
}

async function saveResults() {
  // Save All replaces the whole sheet, so a pupil hidden by the search keeps their typed
  // or saved score instead of losing it
  const draft = readDraft();
  const saved = resultFor(state.currentContext.id, state.currentExam).entries || {};
  const entries = [];
  for (const student of state.students) {
    const caEl = document.getElementById(`ca-${student.id}`);
    const exEl = document.getElementById(`ex-${student.id}`);
    const fromBoxes = caEl ? { ca: caEl.value, ex: exEl ? exEl.value : '' } : null;
    const scores = fromBoxes || draft[student.id] || { ca: String(saved[student.id]?.ca ?? ''), ex: String(saved[student.id]?.exam ?? '') };
    if (scores.ca === '') continue;
    entries.push({
      studentId: student.id,
      ca: parseInt(scores.ca, 10),
      exam: scores.ex !== '' ? parseInt(scores.ex, 10) : null,
    });
  }
  if (!entries.length) return showToast('Enter at least one score before saving');
  try {
    const data = await apiFetch('/api/teacher/results', {
      method: 'POST',
      body: JSON.stringify({
        contextId: state.currentContext.id,
        examType: state.currentExam,
        replaceAll: true,
        entries,
      }),
    });
    state.resultsByKey[entryKey(state.currentContext.id, state.currentExam)] = data.result;
    writeDraft({});
    populateDashboard();
    renderPublished();
    showToast(`${entries.length} result${entries.length === 1 ? '' : 's'} saved successfully`);
    renderResultsGrid();
  } catch (err) {
    showToast(err.message);
  }
}

function clearSheet() {
  state.students.forEach(student => {
    ['ca', 'ex'].forEach(prefix => {
      const el = document.getElementById(`${prefix}-${student.id}`);
      if (el) {
        el.value = '';
        el.classList.remove('has-val', 'err-val');
      }
    });
    if (document.getElementById(`ca-${student.id}`)) rememberDraft(student.id, '', '');
    const rowEl = document.getElementById(`row-${student.id}`);
    if (rowEl) rowEl.classList.remove('row-saved');
    const totalEl = document.getElementById(`tot-${student.id}`);
    const gradeEl = document.getElementById(`grd-${student.id}`);
    const statusEl = document.getElementById(`sta-${student.id}`);
    if (totalEl) {
      totalEl.textContent = '-';
      totalEl.style.color = 'var(--text-3)';
    }
    if (gradeEl) {
      gradeEl.textContent = '-';
      gradeEl.className = 'grade-pill';
      gradeEl.style.cssText = 'background:var(--black-3);color:var(--text-3);';
    }
    if (statusEl) statusEl.innerHTML = '<span class="chip-gray">Empty</span>';
  });
}

function renderPublished() {
  const container = document.getElementById('pub-content');
  const records = [];
  state.contexts.forEach(ctx => {
    EXAM_TYPES.forEach(exam => {
      const result = resultFor(ctx.id, exam);
      if (Object.keys(result.entries || {}).length) records.push({ ctx, exam, result });
    });
  });

  if (!records.length) {
    container.innerHTML = `<div class="card"><div class="card-body"><div class="ep-wrap"><div class="ep-icon"><svg width="30" height="30" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><polyline points="5,8.5 7,10.5 11.5,6"/></svg></div><div class="ep-title">No Published Results Yet</div><div class="ep-desc">Save results from the Results Entry tab and they will appear here.</div></div></div></div>`;
    return;
  }

  container.innerHTML = records.map(({ ctx, exam, result }) => {
    const studentsById = Object.fromEntries((ctx.students || []).map(student => [student.id, student]));
    const ranked = Object.entries(result.entries).map(([studentId, entry]) => ({
      student: studentsById[studentId],
      entry,
    })).filter(row => row.student).sort((a, b) => Number(b.entry.total) - Number(a.entry.total));
    const examCaMax = caMaxForExamType(exam);
    const pcts = ranked.map(row => pctForExam(Number(row.entry.total), exam));
    const avg = pcts.length ? Math.round(pcts.reduce((sum, value) => sum + value, 0) / pcts.length) : 0;
    const pass = pcts.filter(value => value >= 50).length;
    const hasExam = exam === 'Final Exam';
    return `<div class="card" style="margin-bottom:14px;">
      <div class="card-head"><span class="card-title">${escapeHtml(ctx.classLabel)} - ${escapeHtml(ctx.subjectName)} - ${escapeHtml(exam)}</span><span style="font-size:10px;color:var(--green);font-family:'DM Mono',monospace;">Saved ${escapeHtml(result.savedAt)}</span></div>
      <div style="padding:12px 18px 4px;display:flex;gap:10px;flex-wrap:wrap;"><div class="sb-item"><div class="sb-val">${ranked.length}</div><div class="sb-lbl">Entries</div></div><div class="sb-item"><div class="sb-val" style="color:var(--green);">${avg}%</div><div class="sb-lbl">Avg Score</div></div><div class="sb-item"><div class="sb-val" style="color:var(--green);">${pass}/${ranked.length}</div><div class="sb-lbl">Passed</div></div></div>
      <div class="card-body" style="padding:0 18px 18px;"><div class="pub-table-wrap"><table class="pub-table">
        <thead><tr><th>#</th><th>Student</th>${hasExam ? '<th>CA /30</th><th>Exam /70</th>' : `<th>Score /${examCaMax}</th>`}<th>Total</th><th>Grade</th><th>Remark</th></tr></thead>
        <tbody>${ranked.map((row, i) => {
          const scorePct = pctForExam(Number(row.entry.total), exam);
          const grade = scoreToGrade(scorePct);
          const color = gradeColor(grade);
          const remark = scorePct >= 80 ? 'Excellent' : scorePct >= 65 ? 'Very Good' : scorePct >= 50 ? 'Good' : 'Below Average';
          const remarkClass = scorePct >= 80 ? 'rm-ex' : scorePct >= 65 ? 'rm-vg' : scorePct >= 50 ? 'rm-gd' : 'rm-av';
          return `<tr><td style="color:var(--text-3);font-family:'DM Mono',monospace;font-size:11px;">${i + 1}</td><td>${pupilAvatar(row.student)}<strong>${escapeHtml(row.student.name)}</strong></td>${hasExam ? `<td style="font-family:'DM Mono',monospace;">${row.entry.ca}</td><td style="font-family:'DM Mono',monospace;">${row.entry.exam ?? '-'}</td>` : `<td style="font-family:'DM Mono',monospace;">${row.entry.ca}</td>`}<td style="font-family:'DM Mono',monospace;font-weight:700;color:${color};">${row.entry.total}</td><td><span style="font-family:'DM Mono',monospace;font-size:12px;font-weight:700;color:${color};">${grade}</span></td><td><span class="remark-tag ${remarkClass}">${remark}</span></td></tr>`;
        }).join('')}</tbody>
      </table></div></div>
    </div>`;
  }).join('');
}

const EP_NO_CTX_HTML = `<div class="ep-wrap"><div class="ep-icon"><svg width="30" height="30" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="2" width="10" height="12.5" rx="1.5"/><line x1="5.5" y1="7" x2="10.5" y2="7"/><line x1="5.5" y1="10" x2="10.5" y2="10"/><line x1="5.5" y1="4.5" x2="8" y2="4.5"/></svg></div><div class="ep-title">No Context Selected</div><div class="ep-desc">Choose a class, subject, and exam type above.</div></div>`;

// ── SHARED: class-arm option helpers ──
function armOptionsForClass(classCode) {
  const ctx = state.contexts.find(c => c.classCode === classCode);
  const seen = new Map();
  (ctx?.students || []).forEach(s => {
    if (s.classArmId && !seen.has(s.classArmId)) seen.set(s.classArmId, s.classArmName);
  });
  return Array.from(seen, ([id, name]) => ({ id, name }));
}

function armOptionsAcrossContexts() {
  const seen = new Map();
  uniqueStudents().forEach(s => {
    if (s.classArmId && !seen.has(s.classArmId)) seen.set(s.classArmId, s.classArmName);
  });
  return Array.from(seen, ([id, name]) => ({ id, name }));
}

// ── STUDENT RESULT CHECKER ──
function srcInit() {
  const sel = document.getElementById('src-student');
  if (sel.dataset.loaded) return;
  const armSel = document.getElementById('src-arm');
  if (armSel) {
    armSel.innerHTML = '<option value="">— All Arms —</option>' + armOptionsAcrossContexts()
      .map(a => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  }
  sel.innerHTML = '<option value="">Select student…</option>' + uniqueStudents()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(s => `<option value="${escapeHtml(s.id)}" data-arm="${s.classArmId || ''}">${escapeHtml(s.name)} (${escapeHtml(s.id)}) - Class ${escapeHtml(s.cls)}</option>`).join('');
  sel.dataset.loaded = '1';
}

function srcFilterByArm() {
  const armId = document.getElementById('src-arm').value;
  const sel = document.getElementById('src-student');
  [...sel.options].forEach(opt => {
    if (!opt.value) return;
    opt.hidden = !!armId && opt.dataset.arm !== armId;
  });
  if (sel.selectedOptions[0]?.hidden) sel.value = '';
}

async function srcCheck() {
  const studentId = document.getElementById('src-student').value;
  const examType = document.getElementById('src-examtype').value;
  if (!studentId || !examType) return showToast('Select a student and exam type');
  const box = document.getElementById('src-results');
  box.innerHTML = '<div class="card"><div class="card-body" style="color:var(--text-3);">Checking…</div></div>';
  try {
    const data = await apiFetch(`/api/teacher/result-checker/student?studentId=${encodeURIComponent(studentId)}&examType=${encodeURIComponent(examType)}`);
    if (!data.published) {
      box.innerHTML = `<div class="card"><div class="card-body"><div class="ep-wrap"><div class="ep-icon"><svg width="30" height="30" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.3"/><line x1="8" y1="5" x2="8" y2="9.2"/><circle cx="8" cy="11.3" r="0.2" fill="currentColor" stroke="none"/></svg></div><div class="ep-title">Not Yet Published</div><div class="ep-desc">${escapeHtml(data.studentName)}'s ${escapeHtml(examType)} result has not been published yet.</div></div></div></div>`;
      return;
    }
    const rows = data.rows || [];
    const max = totalMaxForExamType(examType);
    const counted = rows.filter(r => !r.isAbsent);
    const totalScore = counted.reduce((sum, r) => sum + Number(r.total || 0), 0);
    const avgPct = counted.length ? Math.round((totalScore / (counted.length * max)) * 100) : 0;
    box.innerHTML = `<div class="card">
      <div class="card-head"><span class="card-title">${escapeHtml(data.studentName)} &middot; ${escapeHtml(examType)}</span><span style="font-size:10px;color:var(--green);font-family:'DM Mono',monospace;">Published ${escapeHtml(data.publishedAt)}</span></div>
      <div style="padding:12px 18px 4px;display:flex;gap:10px;flex-wrap:wrap;"><div class="sb-item"><div class="sb-val">${rows.length}</div><div class="sb-lbl">Subjects</div></div><div class="sb-item"><div class="sb-val" style="color:var(--green);">${avgPct}%</div><div class="sb-lbl">Average</div></div></div>
      <div class="card-body" style="padding:0 18px 18px;"><div class="pub-table-wrap"><table class="pub-table">
        <thead><tr><th>Subject</th><th>Total</th><th>Grade</th><th>Teacher</th></tr></thead>
        <tbody>${rows.map(r => {
          const scorePct = r.isAbsent ? null : pctForExam(Number(r.total), examType);
          const grade = r.isAbsent ? 'ABS' : (scorePct != null ? scoreToGrade(scorePct) : '-');
          const color = r.isAbsent ? 'var(--text-3)' : gradeColor(grade);
          return `<tr><td>${escapeHtml(r.subjectName)}</td><td style="font-family:'DM Mono',monospace;font-weight:700;color:${color};">${r.isAbsent ? 'ABS' : (r.total ?? '-')}</td><td><span style="font-family:'DM Mono',monospace;font-weight:700;color:${color};">${grade}</span></td><td style="color:var(--text-2);">${escapeHtml(r.teacherName)}</td></tr>`;
        }).join('')}</tbody>
      </table></div></div>
    </div>`;
  } catch (err) {
    box.innerHTML = `<div class="card"><div class="card-body" style="color:var(--red);">${escapeHtml(err.message)}</div></div>`;
  }
}

// ── CLASS RESULT CHECKER ──
function crcInit() {
  const sel = document.getElementById('crc-class');
  if (sel.dataset.loaded) return;
  sel.innerHTML = '<option value="">Select class…</option>' + uniqueContextClasses()
    .map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)}</option>`).join('');
  sel.dataset.loaded = '1';
}

function crcLoadArms() {
  const classCode = document.getElementById('crc-class').value;
  const armSel = document.getElementById('crc-arm');
  if (!armSel) return;
  armSel.innerHTML = '<option value="">— All Arms —</option>' + armOptionsForClass(classCode)
    .map(a => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
}

async function crcCheck() {
  const classCode = document.getElementById('crc-class').value;
  const examType = document.getElementById('crc-examtype').value;
  const classArmId = document.getElementById('crc-arm')?.value || '';
  if (!classCode || !examType) return showToast('Select a class and exam type');
  const box = document.getElementById('crc-results');
  box.innerHTML = '<div class="card"><div class="card-body" style="color:var(--text-3);">Checking…</div></div>';
  try {
    const armParam = classArmId ? `&classArmId=${encodeURIComponent(classArmId)}` : '';
    const data = await apiFetch(`/api/teacher/result-checker/class?classCode=${encodeURIComponent(classCode)}&examType=${encodeURIComponent(examType)}${armParam}`);
    const students = data.students || [];
    const publishedCount = students.filter(s => s.published).length;
    box.innerHTML = `<div class="card">
      <div class="card-head"><span class="card-title">${escapeHtml(classCode)} &middot; ${escapeHtml(examType)}</span><span style="font-size:10px;color:var(--text-3);font-family:'DM Mono',monospace;">${publishedCount} / ${students.length} published</span></div>
      <div class="card-body" style="padding:0 18px 18px;"><div class="pub-table-wrap"><table class="pub-table">
        <thead><tr><th>#</th><th>Student</th><th>Status</th><th>Subjects</th><th>Average</th></tr></thead>
        <tbody>${students.map((s, i) => `<tr><td style="color:var(--text-3);font-family:'DM Mono',monospace;font-size:11px;">${i + 1}</td><td><strong>${escapeHtml(s.name)}</strong></td><td>${s.published ? '<span class="chip-green">Published</span>' : '<span class="chip-gray">Not Published</span>'}</td><td style="font-family:'DM Mono',monospace;">${s.published ? s.subjectCount : '-'}</td><td style="font-family:'DM Mono',monospace;font-weight:700;color:${s.published ? gradeColor(scoreToGrade(s.avgPct)) : 'var(--text-3)'};">${s.published ? s.avgPct + '%' : '-'}</td></tr>`).join('') || `<tr><td colspan="5" style="text-align:center;color:var(--text-3);padding:24px;">No students in this class.</td></tr>`}</tbody>
      </table></div></div>
    </div>`;
  } catch (err) {
    box.innerHTML = `<div class="card"><div class="card-body" style="color:var(--red);">${escapeHtml(err.message)}</div></div>`;
  }
}

// ── RESULTS GRADE BOOK ──
function gbInit() {
  const classSelect = document.getElementById('gb-class');
  if (!classSelect.dataset.loaded) {
    classSelect.innerHTML = '<option value="">Select…</option>' + uniqueContextClasses()
      .map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)}</option>`).join('');
    classSelect.dataset.loaded = '1';
  }
}

// A teacher can be registered as class_teacher for a class under several of
// their own subject contexts (one row per subject) — any one of those
// flags being class_teacher means they're the class's homeroom teacher.
function isClassTeacherForClass(classCode) {
  return state.contexts.some(ctx => ctx.classCode === classCode && ctx.teacherType === 'class_teacher');
}

function gbOnClassChange() {
  const classCode = document.getElementById('gb-class').value;
  const subjectSelect = document.getElementById('gb-subject');
  const armSelect = document.getElementById('gb-arm');
  if (armSelect) {
    armSelect.innerHTML = '<option value="">— All Arms —</option>' + armOptionsForClass(classCode)
      .map(a => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('');
  }
  if (!classCode) {
    subjectSelect.innerHTML = '<option value="">Select…</option>';
    subjectSelect.disabled = true;
    gbLoad();
    return;
  }
  const isClassTeacher = isClassTeacherForClass(classCode);
  const subjects = subjectOptionsForClass(classCode);
  subjectSelect.innerHTML = isClassTeacher
    ? '<option value="">All Subjects (Full Class Result)</option>'
    : '<option value="">Select…</option>';
  subjects.forEach(subject => {
    const opt = document.createElement('option');
    opt.value = subject.id;
    opt.textContent = subject.name;
    subjectSelect.appendChild(opt);
  });
  subjectSelect.disabled = !isClassTeacher && subjects.length <= 1;
  if (!isClassTeacher && subjects.length === 1) subjectSelect.value = String(subjects[0].id);
  gbLoad();
}

function gbFindContext() {
  const classCode = document.getElementById('gb-class').value;
  const subjectId = Number(document.getElementById('gb-subject').value);
  return state.contexts.find(ctx => ctx.classCode === classCode && Number(ctx.subjectId) === subjectId) || null;
}

async function gbLoad() {
  const classCode = document.getElementById('gb-class').value;
  const subjectVal = document.getElementById('gb-subject').value;
  const examType = document.getElementById('gb-examtype').value;
  const box = document.getElementById('gb-results');
  if (!classCode || !examType) {
    box.innerHTML = EP_NO_CTX_HTML;
    return;
  }

  // Subject teachers only ever see their one subject's scores for the whole
  // class (already a per-class view). Class teachers get an "All Subjects"
  // option that shows the class's entire result across every subject they
  // themselves are assigned to teach there, laid out as one row per student.
  if (!subjectVal && isClassTeacherForClass(classCode)) {
    const contexts = state.contexts.filter(ctx => ctx.classCode === classCode);
    box.innerHTML = '<div class="card"><div class="card-body" style="color:var(--text-3);">Loading…</div></div>';
    try {
      await Promise.all(contexts.map(ctx =>
        apiFetch(`/api/teacher/results?contextId=${encodeURIComponent(ctx.id)}&examType=${encodeURIComponent(examType)}`)
          .then(data => { state.resultsByKey[entryKey(ctx.id, examType)] = data.result; })
      ));
      gbRenderClassOverview(classCode, examType, contexts);
    } catch (err) {
      box.innerHTML = `<div class="card"><div class="card-body" style="color:var(--red);">${escapeHtml(err.message)}</div></div>`;
    }
    return;
  }

  const ctx = gbFindContext();
  if (!ctx) {
    box.innerHTML = EP_NO_CTX_HTML;
    return;
  }
  box.innerHTML = '<div class="card"><div class="card-body" style="color:var(--text-3);">Loading…</div></div>';
  try {
    const data = await apiFetch(`/api/teacher/results?contextId=${encodeURIComponent(ctx.id)}&examType=${encodeURIComponent(examType)}`);
    state.resultsByKey[entryKey(ctx.id, examType)] = data.result;
    gbRender(ctx, examType);
  } catch (err) {
    box.innerHTML = `<div class="card"><div class="card-body" style="color:var(--red);">${escapeHtml(err.message)}</div></div>`;
  }
}

function gbRenderClassOverview(classCode, examType, contexts) {
  const classLabel = (contexts[0] || {}).classLabel || classCode;
  const classArmId = document.getElementById('gb-arm')?.value || '';
  const students = (contexts[0]?.students || [])
    .filter(student => !classArmId || String(student.classArmId) === String(classArmId))
    .slice().sort((a, b) => a.name.localeCompare(b.name));
  // the server sends each class's subjects in the school's order
  const subjectCols = contexts.slice();
  const max = totalMaxForExamType(examType);

  const rows = students.map(student => {
    let total = 0;
    let counted = 0;
    const cells = subjectCols.map(ctx => {
      const result = resultFor(ctx.id, examType);
      const rec = result.entries?.[student.id];
      const isAbsent = !!rec?.isAbsent;
      const isExcluded = !!rec?.isExcluded;
      const score = rec ? rec.total : null;
      if (!isAbsent && !isExcluded && score != null) { total += score; counted++; }
      const scorePct = (!isAbsent && !isExcluded && score != null) ? pctForExam(score, examType) : null;
      const grade = scorePct != null ? scoreToGrade(scorePct) : '-';
      const color = (isAbsent || isExcluded) ? 'var(--text-3)' : gradeColor(grade);
      const display = isAbsent ? 'ABS' : isExcluded ? 'Exc' : (score != null ? score : '-');
      return `<td class="c" style="color:${color};font-family:'DM Mono',monospace;">${display}</td>`;
    }).join('');
    const avgPct = counted ? Math.round((total / (counted * max)) * 100) : null;
    return `<tr>
      <td><div class="stu-cell">${pupilAvatar(student)}<div><div class="stu-full">${escapeHtml(student.name)}</div><div class="stu-id">${escapeHtml(student.id)}</div></div></div></td>
      ${cells}
      <td class="c" style="font-weight:700;">${avgPct != null ? avgPct + '%' : '-'}</td>
      <td class="c" style="white-space:nowrap;">
        <button class="row-open-btn" onclick="previewTeacherReport(${jsArg(student.id)},${jsArg(classCode)},${jsArg(examType)})" title="Preview the final PDF result">Preview</button>
      </td>
    </tr>`;
  }).join('');

  document.getElementById('gb-results').innerHTML = `<div class="card">
    <div class="card-head">
      <span class="card-title">${escapeHtml(classLabel)} &middot; Full Class Result &middot; ${escapeHtml(examType)}</span>
      <span style="font-size:10px;color:var(--text-3);">Read-only overview across your subjects — pick one subject above to enter scores or mark Absent/Exclude</span>
    </div>
    <div class="card-body" style="padding:0 18px 18px;"><div class="entry-table-wrap"><table class="entry-table">
      <thead><tr><th style="min-width:190px;">Student</th>${subjectCols.map(c => `<th class="c">${escapeHtml(c.subjectName)}</th>`).join('')}<th class="c">Avg</th><th class="c">&nbsp;</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="${subjectCols.length + 3}" style="text-align:center;color:var(--text-3);padding:24px;">No students in this class.</td></tr>`}</tbody>
    </table></div></div>
  </div>`;
}

function previewTeacherReport(studentId, classCode, examType) {
  const params = new URLSearchParams({ studentId, classCode, examType });
  window.open(`/api/teacher/reports/preview?${params.toString()}`, '_blank', 'noopener');
}




function gbRender(ctx, examType) {
  const result = resultFor(ctx.id, examType);
  const classArmId = document.getElementById('gb-arm')?.value || '';
  const students = (ctx.students || [])
    .filter(student => !classArmId || String(student.classArmId) === String(classArmId))
    .slice().sort((a, b) => a.name.localeCompare(b.name));
  const rows = students.map(student => {
    const rec = result.entries?.[student.id];
    const isAbsent = !!rec?.isAbsent;
    const isExcluded = !!rec?.isExcluded;
    const total = rec ? rec.total : null;
    const scorePct = (!isAbsent && !isExcluded && total != null) ? pctForExam(total, examType) : null;
    const grade = scorePct != null ? scoreToGrade(scorePct) : '-';
    const color = (isAbsent || isExcluded) ? 'var(--text-3)' : gradeColor(grade);
    const totalDisplay = isAbsent ? 'ABS' : isExcluded ? 'Excluded' : (total != null ? total : '-');
    return `<tr>
      <td><div class="stu-cell">${pupilAvatar(student)}<div><div class="stu-full">${escapeHtml(student.name)}</div><div class="stu-id">${escapeHtml(student.id)}</div></div></div></td>
      <td class="tot-cell" style="color:${color};">${totalDisplay}</td>
      <td class="grade-cell"><span class="grade-pill" style="${(isAbsent || isExcluded) ? 'background:var(--black-3);color:var(--text-3);' : ''}">${(isAbsent || isExcluded) ? '-' : grade}</span></td>
      <td><button class="gb-flag absent ${isAbsent ? 'active' : ''}" type="button" onclick="gbToggleFlag(${jsArg(student.id)},'absent',${isAbsent ? 'false' : 'true'})" ${isExcluded ? 'disabled' : ''}><span></span>${isAbsent ? 'Unmark' : 'Absent'}</button></td>
      <td><button class="gb-flag exclude ${isExcluded ? 'active' : ''}" type="button" onclick="gbToggleFlag(${jsArg(student.id)},'excluded',${isExcluded ? 'false' : 'true'})"><span></span>${isExcluded ? 'Include' : 'Exclude'}</button></td>
    </tr>`;
  }).join('');
  document.getElementById('gb-results').innerHTML = `<div class="card">
    <div class="card-head"><span class="card-title">${escapeHtml(ctx.classLabel)} &middot; ${escapeHtml(ctx.subjectName)} &middot; ${escapeHtml(examType)}</span></div>
    <div class="card-body" style="padding:0 18px 18px;"><div class="entry-table-wrap"><table class="entry-table">
      <thead><tr><th style="min-width:190px;">Student</th><th class="c">Total</th><th class="c">Grade</th><th class="c">Absent</th><th class="c">Exclude</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="5" style="text-align:center;color:var(--text-3);padding:24px;">No students in this class.</td></tr>`}</tbody>
    </table></div></div>
  </div>`;
}

async function gbToggleFlag(studentId, field, value) {
  const ctx = gbFindContext();
  const examType = document.getElementById('gb-examtype').value;
  if (!ctx || !examType) return;
  try {
    const data = await apiFetch('/api/teacher/gradebook/entries/flag', {
      method: 'PUT',
      body: JSON.stringify({ contextId: ctx.id, examType, studentId, field, value }),
    });
    state.resultsByKey[entryKey(ctx.id, examType)] = data.result;
    gbRender(ctx, examType);
    populateDashboard();
    renderPublished();
    showToast(`${field === 'absent' ? 'Absent' : 'Exclude'} flag updated`);
  } catch (err) {
    showToast(err.message);
  }
}

// ── COGNITIVE SKILLS ASSESSMENT (class-wide) ──
function cogClassTeacherContexts() {
  const seen = new Map();
  state.contexts.filter(ctx => ctx.teacherType === 'class_teacher').forEach(ctx => {
    if (!seen.has(ctx.classCode)) seen.set(ctx.classCode, ctx);
  });
  return Array.from(seen.values());
}

function cogInit() {
  const sel = document.getElementById('cog-class');
  if (sel.dataset.loaded) return;
  const ctxs = cogClassTeacherContexts();
  sel.innerHTML = '<option value="">Select class…</option>' + ctxs.map(c => `<option value="${escapeHtml(c.classCode)}">${escapeHtml(c.classLabel)}</option>`).join('');
  sel.dataset.loaded = '1';
  if (!ctxs.length) {
    sel.disabled = true;
    document.getElementById('cog-examtype').disabled = true;
    document.getElementById('cog-results').innerHTML = `<div class="card"><div class="card-body"><div class="ep-wrap"><div class="ep-icon"><svg width="30" height="30" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.3"/><line x1="8" y1="5" x2="8" y2="9.2"/><circle cx="8" cy="11.3" r="0.2" fill="currentColor" stroke="none"/></svg></div><div class="ep-title">Not a Class Teacher</div><div class="ep-desc">Only class teachers can rate cognitive skills. You are not assigned as a class teacher for any class.</div></div></div></div>`;
  }
}

async function cogLoad() {
  const classCode = document.getElementById('cog-class').value;
  const examType = document.getElementById('cog-examtype').value;
  const box = document.getElementById('cog-results');
  if (!classCode || !examType) { box.innerHTML = ''; return; }
  const ctx = cogClassTeacherContexts().find(c => c.classCode === classCode);
  if (!ctx) return;
  box.innerHTML = '<div class="card"><div class="card-body" style="color:var(--text-3);">Loading…</div></div>';
  try {
    const data = await apiFetch(`/api/teacher/skills?contextId=${encodeURIComponent(ctx.id)}&examType=${encodeURIComponent(examType)}`);
    state.skillRatingsByKey[skillsKey(ctx.id, examType)] = data.ratings || {};
    cogRender(ctx, examType);
  } catch (err) {
    box.innerHTML = `<div class="card"><div class="card-body" style="color:var(--red);">${escapeHtml(err.message)}</div></div>`;
  }
}

function cogRender(ctx, examType) {
  const ratings = skillRatingsFor(ctx.id, examType);
  const students = (ctx.students || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  const rows = students.map(student => {
    const r = ratings[student.id];
    return `<tr>
      <td><div class="stu-cell">${pupilAvatar(student)}<div><div class="stu-full">${escapeHtml(student.name)}</div><div class="stu-id">${escapeHtml(student.id)}</div></div></div></td>
      <td>${r ? `<span class="chip-green">Rated - ${escapeHtml(r.updatedAt)}</span>` : '<span class="chip-gray">Not Rated</span>'}</td>
      <td class="act-cell"><button class="row-open-btn" onclick="cogOpenModal(${jsArg(ctx.classCode)},${jsArg(examType)},${jsArg(student.id)})">Rate</button></td>
    </tr>`;
  }).join('');
  document.getElementById('cog-results').innerHTML = `<div class="card">
    <div class="card-head"><span class="card-title">${escapeHtml(ctx.classLabel)} &middot; ${escapeHtml(examType)}</span></div>
    <div class="card-body" style="padding:0 18px 18px;"><div class="entry-table-wrap"><table class="entry-table">
      <thead><tr><th style="min-width:190px;">Student</th><th>Status</th><th class="c">&nbsp;</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="3" style="text-align:center;color:var(--text-3);padding:24px;">No students in this class.</td></tr>`}</tbody>
    </table></div></div>
  </div>`;
}

function cogOpenModal(classCode, examType, studentId) {
  const ctx = cogClassTeacherContexts().find(c => c.classCode === classCode);
  const student = (ctx?.students || []).find(s => s.id === studentId);
  if (!ctx || !student) return;
  state.cogModal = { ctx, examType, studentId };
  const ratings = skillRatingsFor(ctx.id, examType)[studentId] || {};
  document.getElementById('cog-modal-title').textContent = `Rate ${student.name}`;
  const groupHtml = SKILL_GROUPS.map(group => `
    <div style="background:var(--black-2);border:1px solid var(--border);border-radius:var(--radius);padding:14px;margin-bottom:12px;">
      <div style="font-size:11px;font-weight:700;color:var(--text-1);margin-bottom:10px;">${escapeHtml(group.title)} <span style="opacity:.5;font-weight:400;">(Scale 1-5)</span></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;">
        ${group.skills.map(([key, label]) => {
          const value = ratings[group.key]?.[key] ?? '';
          return `<label style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--black-3);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px 10px;">
            <span style="font-size:11px;color:var(--text-2);">${escapeHtml(label)}</span>
            <select class="ctrl-select" id="cog-skill-${group.key}-${key}" style="min-width:64px;width:64px;padding:6px 8px;">
              <option value="">-</option>
              ${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${Number(value) === n ? 'selected' : ''}>${n}</option>`).join('')}
            </select>
          </label>`;
        }).join('')}
      </div>
    </div>`).join('');
  document.getElementById('cog-modal-body').innerHTML = `
    ${groupHtml}
    <div style="font-size:10px;color:${ratings.updatedAt ? 'var(--green)' : 'var(--text-3)'};font-family:'DM Mono',monospace;margin-bottom:12px;" id="cog-modal-saved-at">${ratings.updatedAt ? `Saved - ${escapeHtml(ratings.updatedAt)}` : 'Not saved yet'}</div>
    <button class="ep-save-btn" style="width:100%;" onclick="cogSave()">Save Ratings</button>
  `;
  document.getElementById('cog-modal').style.display = 'flex';
}

function cogCloseModal() {
  document.getElementById('cog-modal').style.display = 'none';
  state.cogModal = null;
}

function collectCogSkillRatings() {
  const payload = { affective: {}, psychomotor: {} };
  for (const group of SKILL_GROUPS) {
    for (const [key, label] of group.skills) {
      const el = document.getElementById(`cog-skill-${group.key}-${key}`);
      const value = Number(el?.value);
      if (!Number.isInteger(value) || value < 1 || value > 5) {
        throw new Error(`Rate ${label} from 1 to 5`);
      }
      payload[group.key][key] = value;
    }
  }
  return payload;
}

async function cogSave() {
  const m = state.cogModal;
  if (!m) return;
  let ratings;
  try {
    ratings = collectCogSkillRatings();
  } catch (err) {
    showToast(err.message);
    return;
  }
  try {
    const data = await apiFetch('/api/teacher/skills', {
      method: 'POST',
      body: JSON.stringify({ contextId: m.ctx.id, examType: m.examType, studentId: m.studentId, ...ratings }),
    });
    const key = skillsKey(m.ctx.id, m.examType);
    state.skillRatingsByKey[key] = { ...(state.skillRatingsByKey[key] || {}), [m.studentId]: data.rating };
    const savedAt = document.getElementById('cog-modal-saved-at');
    if (savedAt) { savedAt.textContent = `Saved - ${data.rating.updatedAt}`; savedAt.style.color = 'var(--green)'; }
    showToast('Skill ratings saved');
    cogRender(m.ctx, m.examType);
  } catch (err) {
    showToast(err.message);
  }
}

// ── ATTENDANCE (class teachers only) ──
// The class teacher types each pupil's days absent for mid-term or end of
// term; the report sheet prints them. Saving only writes attendance.
const attState = { students: [], loaded: null, dirty: false };

function attInit() {
  const classSel = document.getElementById('att-class');
  const current = classSel.value;
  const classes = classTeacherClasses();
  classSel.innerHTML = classes.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label || c.code)}</option>`).join('');
  if (classes.some(c => c.code === current)) classSel.value = current;
  if (!attState.loaded) attLoad();
}

async function attLoad() {
  const classCode = document.getElementById('att-class').value;
  const examType = document.getElementById('att-exam').value;
  const card = document.getElementById('att-card');
  const empty = document.getElementById('att-empty');
  if (attState.dirty && !confirm('Your changes are not saved yet. Leave them?')) {
    if (attState.loaded) {
      document.getElementById('att-class').value = attState.loaded.classCode;
      document.getElementById('att-exam').value = attState.loaded.examType;
    }
    return;
  }
  attState.dirty = false;
  attState.loaded = null;
  card.style.display = 'none';
  document.getElementById('att-days-box').style.display = 'none';
  if (!classCode) { empty.textContent = 'Only class teachers fill in attendance. You are not a class teacher for any class yet.'; return; }
  empty.textContent = 'Loading…';
  try {
    const q = new URLSearchParams({ classCode, examType });
    const data = await apiFetch(`/api/teacher/attendance-summary?${q}`);
    attState.students = data.students || [];
    if (!attState.students.length) { empty.textContent = 'There are no pupils in this class yet.'; return; }
    attState.loaded = { classCode, examType };
    const saved = new Map((data.saved || []).map(r => [r.studentId, r]));
    const savedDays = (data.saved || [])[0]?.schoolDays;
    document.getElementById('att-days').value = savedDays || data.suggestedSchoolDays || '';
    attState.daysNote = savedDays
      ? 'This is the number you saved before. Change it if it is wrong.'
      : data.suggestedSchoolDays
        ? `Filled in from the school calendar (${examType === 'Final Exam' ? 'the whole term' : 'term start to today'}). Change it if it is wrong.`
        : '';
    document.getElementById('att-days-box').style.display = '';
    document.getElementById('att-tbody').innerHTML = attState.students.map((s, i) => `<tr>
      <td>${i + 1}</td>
      <td style="font-weight:500;">${escapeHtml(s.name)}${s.classArmName ? ` <span style="color:var(--text-3);font-size:11px;">${escapeHtml(s.classArmName)}</span>` : ''}</td>
      <td style="text-align:center;"><input type="text" inputmode="numeric" autocomplete="off" class="ctrl-select att-absent score-field" data-col="absent" data-id="${escapeHtml(s.id)}" value="${saved.get(s.id)?.daysAbsent ?? 0}" style="width:70px;text-align:center;" aria-label="Days absent for ${escapeHtml(s.name)}" oninput="attCalc();attMarkDirty()"></td>
      <td style="text-align:center;" class="att-present"></td>
      <td style="text-align:center;font-weight:600;" class="att-pct"></td>
    </tr>`).join('');
    const classLabel = document.getElementById('att-class').selectedOptions[0]?.textContent || classCode;
    document.getElementById('att-title').textContent = `${classLabel} · ${examType === 'Final Exam' ? 'End of term' : 'Mid-term'}`;
    document.getElementById('att-status').textContent = saved.size ? `Saved before for ${saved.size} of ${attState.students.length} pupils.` : 'Not saved yet.';
    attCalc();
    empty.textContent = '';
    card.style.display = '';
  } catch (err) {
    empty.textContent = err.message;
  }
}

function attCalc() {
  const days = Math.max(0, Math.round(Number(document.getElementById('att-days').value) || 0));
  // with no "days school opened" nothing can be worked out: say so loudly
  document.getElementById('att-days-box').classList.toggle('att-missing', !days);
  document.getElementById('att-days-note').textContent = days
    ? (attState.daysNote || 'Days present and the percentage are worked out from this number.')
    : 'Type the days school opened first. Days present and the percentage fill in from it.';
  document.querySelectorAll('#att-tbody tr').forEach(row => {
    const box = row.querySelector('.att-absent');
    if (days) box.dataset.max = days; else delete box.dataset.max;
    const absent = Math.max(0, Math.round(Number(box.value) || 0));
    box.style.borderColor = days && absent > days ? 'var(--red)' : '';
    const present = Math.max(0, days - absent);
    const pct = days ? Math.round((present / days) * 100) : 0;
    const presentEl = row.querySelector('.att-present');
    presentEl.textContent = days ? present : 'Type days school opened';
    presentEl.style.color = days ? '' : 'var(--amber)';
    presentEl.style.fontSize = days ? '' : '11.5px';
    const pctEl = row.querySelector('.att-pct');
    pctEl.textContent = days ? `${pct}%` : '-';
    pctEl.style.color = !days ? '' : pct >= 90 ? 'var(--green)' : pct >= 75 ? '' : 'var(--red)';
  });
}

function attMarkDirty() {
  attState.dirty = true;
  document.getElementById('att-status').textContent = 'Changes not saved yet.';
}

async function attSave() {
  const loaded = attState.loaded;
  if (!loaded) return showToast('Choose a class first');
  const schoolDays = Number(document.getElementById('att-days').value);
  if (!Number.isInteger(schoolDays) || schoolDays < 1) return showToast('Type how many days school opened');
  const records = [...document.querySelectorAll('#att-tbody .att-absent')].map(el => ({ studentId: el.dataset.id, daysAbsent: Number(el.value || 0) }));
  const bad = records.find(r => !Number.isInteger(r.daysAbsent) || r.daysAbsent < 0 || r.daysAbsent > schoolDays);
  if (bad) return showToast(`Days absent must be a whole number from 0 to ${schoolDays}`);
  const btn = document.getElementById('att-save');
  btn.disabled = true;
  try {
    const data = await apiFetch('/api/teacher/attendance-summary', { method: 'POST', body: JSON.stringify({ ...loaded, schoolDays, records }) });
    attState.dirty = false;
    document.getElementById('att-status').textContent = `Saved for ${data.saved} pupils.`;
    attState.daysNote = 'Saved. These numbers will print on the report sheets.';
    attCalc();
    showToast('Attendance saved', 'success');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

const TAB_META = {
  reviewResults: { title: 'Review Results', sub: 'Your class broadsheet (read-only)' },
  classComments: { title: 'Class Comments', sub: "Class teacher's comments" },
  classSheets: { title: 'Result Sheets', sub: 'Every pupil in your class' },
  profile: { title: 'My Profile', sub: 'Your account' },
  dashboard: { title: 'Dashboard', get sub() { return new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); } },
  students: { title: 'Students', sub: 'Class Roster' },
  attendance: { title: 'Attendance', sub: 'Days absent for your class' },
  results: { title: 'Results Entry', sub: 'Enter Examination Scores' },
  published: { title: 'Published Results', sub: 'Saved Exam Records' },
  studentResultChecker: { title: 'Student Result Checker', sub: 'Look Up a Published Result' },
  classResultChecker: { title: 'Class Result Checker', sub: 'Class Publication Status' },
  resultsGradebook: { title: 'Results Grade Book', sub: 'Review, Mark Absent / Exclude' },
  cognitiveSkills: { title: 'Cognitive Skills Assessment', sub: 'Affective & Psychomotor Ratings' },
  cbtQuestions: { title: 'My CBT Questions', sub: 'Add questions for your classes and subjects' },
  cbtGradebook: { title: 'CBT Grade Book', sub: 'Computer-Based Test Scores' },
  dailyGradebook: { title: 'Daily Grade Book', sub: 'Day-to-Day Scoring' },
  announcements: { title: 'Announcements', sub: 'School Notices' },
  settings: { title: 'Settings', sub: 'My Signature' },
};

// Keep the open page in the address (…#tabName) so a refresh reopens it with
// its menu item highlighted — the user always sees where they are.
function rememberTab(tab) {
  // each page opened is a step the browser's Back button returns to
  if (location.hash !== `#${tab}`) history[fromHistory ? 'replaceState' : 'pushState'](null, '', `${location.pathname}${location.search}#${tab}`);
  document.querySelector('.user-pill')?.classList.toggle('pill-active', tab === 'profile');
}

// Brought back from the browser's memory (Back/Forward): load it afresh, which
// sends a signed-out visitor to sign-in instead of showing the saved page
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });

// Back / Forward: reopen the page named in the address (none: the dashboard)
let fromHistory = false;
window.addEventListener('popstate', () => {
  fromHistory = true;
  try {
    if (location.hash) restoreTabFromUrl();
    else switchTab('dashboard', document.querySelector(`[data-tab="dashboard"], .nav-item[onclick*="switchTab('dashboard'"]`));
  } finally { fromHistory = false; }
});

function restoreTabFromUrl() {
  const tab = location.hash.slice(1);
  if (!/^[A-Za-z]+$/.test(tab) || !document.getElementById(`tab-${tab}`)) return false;
  if (tab === 'classSheets' && bootstrapClassSheetsLink()) return true;
  const trigger = teacherNavItem(tab);
  if (trigger && trigger.style.display === 'none') return false;
  switchTab(tab, trigger);
  return true;
}

function switchTab(tab, trigger) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  document.getElementById(`tab-${tab}`).classList.add('active');
  if (trigger) trigger.classList.add('active');
  rememberTab(tab);
  const meta = TAB_META[tab] || {};
  document.getElementById('topbar-title').textContent = meta.title || tab;
  document.getElementById('topbar-sub').textContent = meta.sub || '';
  if (tab === 'attendance') attInit();
  if (tab === 'published') renderPublished();
  if (tab === 'studentResultChecker') srcInit();
  if (tab === 'classResultChecker') crcInit();
  if (tab === 'resultsGradebook') gbInit();
  if (tab === 'cognitiveSkills') cogInit();
  if (tab === 'cbtQuestions') cbtqInit();
  if (tab === 'cbtGradebook') cbtgbInit();
  if (tab === 'reviewResults') rvInit();
  if (tab === 'classComments') ccInit();
  if (tab === 'profile') profileInit();
  if (tab === 'settings') settingsInit();
}

// The whole menu (and its submenus) shows the moment it opens: no item-by-item flow-in
function mobStaggerItems(sidebar) {
  mobClearStagger(sidebar);
}
function mobClearStagger(sidebar) {
  sidebar.querySelectorAll('.sidebar-logo,.user-pill,.nav-item').forEach(function(el) {
    el.style.animation = '';
    el.style.opacity = '';
  });
}
function deskToggleSidebar() {
  document.body.classList.toggle('sidebar-collapsed');
}






// ── PROFILE PAGE ──
function renderUserAvatar(el, u) {
  if (!el) return;
  if (u?.photoPath) el.innerHTML = `<img src="/${escapeHtml(u.photoPath)}" alt="">`;
  else el.textContent = u?.initials || '';
}

function fmtProfileDate(iso) {
  if (!iso) return '';
  const d = new Date(iso + 'T00:00:00');
  return isNaN(d) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

function profileInit() {
  const u = state.user || {};
  renderUserAvatar(document.getElementById('as-avatar'), u);
  document.getElementById('as-name').textContent = u.name || '';
  document.getElementById('as-role').textContent = u.teacherType ? u.teacherType.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : 'Teacher';
  const rows = [
    ['Name', u.name],
    ['Date of Birth', fmtProfileDate(u.dob)],
    ['Gender', u.gender],
    ['Religion', u.religion],
    ['Blood Group', u.bloodGroup],
    ['Phone', u.phone],
    ['Email', u.email],
    ['Address', u.address],
    ['Staff No.', u.id],
    ['Date of Appointment', fmtProfileDate(u.dateOfAppointment)],
    ['Designation', u.teacherType ? u.teacherType.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : 'Teacher'],
  ];
  document.getElementById('as-info-table').innerHTML = rows.map(([k, v]) =>
    `<div class="as-info-row"><span class="as-info-key">${k}</span><span class="as-info-val">${escapeHtml(String(v || '—'))}</span></div>`
  ).join('');

  renderUserAvatar(document.getElementById('pf-photo-preview'), u);
  document.getElementById('pf-photo-file').value = '';
  document.getElementById('pf-name').value = u.name || '';
  document.getElementById('pf-dob').value = u.dob || '';
  document.getElementById('pf-doa').value = u.dateOfAppointment || '';
  document.getElementById('pf-gender').value = u.gender || '';
  document.getElementById('pf-religion').value = u.religion || '';
  document.getElementById('pf-blood').value = u.bloodGroup || '';
  document.getElementById('pf-phone').value = u.phone || '';
  document.getElementById('pf-email').value = u.email || '';
  document.getElementById('pf-address').value = u.address || '';
  document.getElementById('pf-sig-pointer').style.display = classTeacherClasses().length ? '' : 'none';

  document.getElementById('as-pw-current').value = '';
  document.getElementById('as-pw-new').value = '';
  document.getElementById('as-pw-confirm').value = '';
  switchAsTab('view', document.getElementById('as-tab-view'));
}

function switchAsTab(tab, btn) {
  document.querySelectorAll('.as-tab').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.as-panel').forEach(p => p.classList.remove('active'));
  if (btn) btn.classList.add('active');
  document.getElementById(`as-panel-${tab}`).classList.add('active');
}

async function previewProfilePhoto() {
  const dataUrl = await photoInputToDataUrl('pf-photo-file');
  const el = document.getElementById('pf-photo-preview');
  if (dataUrl) el.innerHTML = `<img src="${dataUrl}" alt="">`;
  else renderUserAvatar(el, state.user);
}

function sigSaved(path) {
  state.user.signaturePath = path;
  settingsInit();
}

// Settings → My Signature (class teachers): current signature, a fresh pad,
// and how it prints on the result sheet
function settingsInit() {
  const u = state.user || {};
  const isClassTeacher = classTeacherClasses().length > 0;
  document.getElementById('sig-section').style.display = isClassTeacher ? '' : 'none';
  document.getElementById('sig-not-class-teacher').style.display = isClassTeacher ? 'none' : '';
  const sig = document.getElementById('as-sig-preview');
  if (u.signaturePath) { sig.src = '/' + u.signaturePath; sig.style.display = ''; }
  else sig.style.display = 'none';
  document.getElementById('sig-none').style.display = u.signaturePath ? 'none' : '';
  const preview = document.getElementById('sig-print-preview');
  preview.innerHTML = isClassTeacher ? `<div class="field-label">How it prints on your class's result sheets</div>
    <div class="sig-print-line"><span><em>Form Teacher :</em> ${escapeHtml(String(u.name || '').toUpperCase())}</span><span><em>Form Teacher's Signature :</em> ${u.signaturePath ? `<img src="/${escapeHtml(u.signaturePath)}" alt="">` : '<span class="en-hint">(none yet)</span>'}</span></div>` : '';
  sigInit();
}

async function saveProfile(btn) {
  const val = id => document.getElementById(id)?.value.trim() || '';
  btn.disabled = true;
  try {
    const body = {
      name: val('pf-name'),
      dob: val('pf-dob'),
      dateOfAppointment: val('pf-doa'),
      gender: val('pf-gender'),
      religion: val('pf-religion'),
      bloodGroup: val('pf-blood'),
      phone: val('pf-phone'),
      email: val('pf-email'),
      address: val('pf-address'),
      photoDataUrl: await photoInputToDataUrl('pf-photo-file'),
    };
    if (body.email.toLowerCase() !== String(state.user?.email || '').toLowerCase()) {
      body.currentPassword = await askCurrentPassword('Your email receives your password reset links, so changing it needs your current password.');
      if (!body.currentPassword) return;
    }
    const data = await apiFetch('/api/account/profile', { method: 'PUT', body: JSON.stringify(body) });
    state.user = data.user;
    renderUserAvatar(document.getElementById('t-avatar'), data.user);
    document.getElementById('t-name').textContent = data.user.name;
    profileInit();
    showToast('Profile updated');
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

function toggleAsPw(inputId, btn) {
  const input = document.getElementById(inputId);
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  btn.innerHTML = showing
    ? '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z"/><circle cx="8" cy="8" r="2"/></svg>'
    : '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2 2l12 12"/><path d="M1 8s2.5-4.5 7-4.5c1.1 0 2.1.25 3 .65M15 8s-1 1.8-2.9 3.15M9.4 9.4a2 2 0 0 1-2.8-2.8"/></svg>';
}


async function changeAccountPassword() {
  const currentPassword = document.getElementById('as-pw-current').value;
  const newPassword = document.getElementById('as-pw-new').value;
  const confirm = document.getElementById('as-pw-confirm').value;
  if (!currentPassword || !newPassword) {
    showToast('Fill in both password fields');
    return;
  }
  if (newPassword !== confirm) {
    showToast('New passwords do not match');
    return;
  }
  try {
    await apiFetch('/api/account/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
    showToast('Password updated');
    document.getElementById('as-pw-current').value = '';
    document.getElementById('as-pw-new').value = '';
    document.getElementById('as-pw-confirm').value = '';
  } catch (err) {
    showToast(err.message);
  }
}
function mobToggleSidebar() {
  var sidebar = document.getElementById('main-sidebar');
  var overlay = document.getElementById('sidebar-overlay');
  var btn = document.getElementById('mob-hamburger');
  var isOpen = sidebar.classList.contains('mob-open');
  if (isOpen) {
    sidebar.classList.remove('mob-open');
    overlay.classList.remove('open');
    if (btn) btn.classList.remove('is-open');
    mobClearStagger(sidebar);
  } else {
    sidebar.classList.add('mob-open');
    overlay.classList.add('open');
    if (btn) btn.classList.add('is-open');
    mobStaggerItems(sidebar);
  }
}
function mobCloseSidebar() {
  var sidebar = document.getElementById('main-sidebar');
  sidebar.classList.remove('mob-open');
  document.getElementById('sidebar-overlay').classList.remove('open');
  var btn = document.getElementById('mob-hamburger');
  if (btn) btn.classList.remove('is-open');
  mobClearStagger(sidebar);
}
document.getElementById('sidebar-overlay').addEventListener('click', mobCloseSidebar);
document.addEventListener('click', function(e) {
  if (window.innerWidth > 768) return;
  const leafLink = e.target.closest('[onclick*="switchTab"]');
  if (leafLink) setTimeout(mobCloseSidebar, 180);
});

async function signOut() {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  localStorage.removeItem('ls_user_id');
  localStorage.removeItem('ls_user_role');
  // replace: Forward after signing out can't reopen the account
  window.location.replace('/signin');
}

// ── MY CBT QUESTIONS ──
let _cbtqContext = [];
let _cbtqQuestions = [];
let _cbtqEditingId = null;

let _cbtgbSchedules = [];

async function cbtgbInit() {
  const select = document.getElementById('cbtgb-context');
  const contexts = state.contexts || [];
  if (!select) return;
  if (!contexts.length) {
    select.innerHTML = '<option value="">No assigned subjects</option>';
    document.getElementById('cbtgb-tbody').innerHTML = '<tr><td colspan="4" style="padding:20px;color:var(--text-3);">Ask the admin to assign you to a class or subject first.</td></tr>';
    return;
  }
  const previous = select.value;
  select.innerHTML = contexts.map((ctx, i) => '<option value="' + i + '">' + escapeHtml(ctx.classLabel) + ' — ' + escapeHtml(ctx.subjectName) + '</option>').join('');
  if (previous && contexts[previous]) select.value = previous;
  await cbtgbLoad();
}

function cbtgbCurrentContext() {
  const index = Number(document.getElementById('cbtgb-context')?.value);
  return (state.contexts || [])[index] || null;
}

function cbtgbCurrentSchedule() {
  const id = Number(document.getElementById('cbtgb-schedule')?.value);
  return _cbtgbSchedules.find(schedule => Number(schedule.scheduleSubjectId) === id) || null;
}

async function cbtgbLoad() {
  const context = cbtgbCurrentContext();
  const scheduleSelect = document.getElementById('cbtgb-schedule');
  const tbody = document.getElementById('cbtgb-tbody');
  const upload = document.getElementById('cbtgb-upload');
  if (!context) return;
  scheduleSelect.innerHTML = '<option value="">Loading schedules...</option>';
  tbody.innerHTML = '<tr><td colspan="4" style="padding:20px;color:var(--text-3);">Loading CBT scores...</td></tr>';
  upload.disabled = true;
  try {
    const data = await apiFetch('/api/teacher/cbt/gradebook?classCode=' + encodeURIComponent(context.classCode) + '&subjectId=' + encodeURIComponent(context.subjectId));
    _cbtgbSchedules = data.schedules || [];
    scheduleSelect.innerHTML = _cbtgbSchedules.length
      ? '<option value="">Select a schedule...</option>' + _cbtgbSchedules.map(item =>
        '<option value="' + item.scheduleSubjectId + '">' + escapeHtml(item.scheduleTitle) + ' · ' + escapeHtml(item.examDate || item.sessionLabel || 'No date') + '</option>'
      ).join('')
      : '<option value="">No CBT schedules for this subject</option>';
    cbtgbRender();
  } catch (err) {
    scheduleSelect.innerHTML = '<option value="">Could not load schedules</option>';
    tbody.innerHTML = '<tr><td colspan="4" style="padding:20px;color:var(--red);">' + escapeHtml(err.message) + '</td></tr>';
  }
}

function cbtgbRender() {
  const schedule = cbtgbCurrentSchedule();
  const tbody = document.getElementById('cbtgb-tbody');
  const summary = document.getElementById('cbtgb-summary');
  const upload = document.getElementById('cbtgb-upload');
  if (!schedule) {
    summary.textContent = '';
    upload.disabled = true;
    tbody.innerHTML = '<tr><td colspan="4" style="padding:20px;color:var(--text-3);">' +
      (_cbtgbSchedules.length ? 'Choose a CBT schedule to review scores.' : 'No scheduled CBTs are available for this class and subject.') + '</td></tr>';
    return;
  }
  const scores = schedule.scores || [];
  summary.textContent = schedule.scheduleTitle + ' · ' + scores.length + ' student score' + (scores.length === 1 ? '' : 's') + (schedule.examDate ? ' · ' + schedule.examDate : '');
  upload.disabled = !scores.length;
  tbody.innerHTML = scores.length ? scores.map((score, i) =>
    '<tr><td>' + (i + 1) + '</td><td><strong>' + escapeHtml(score.studentName) + '</strong><div style="font-size:10px;color:var(--text-3);">' + escapeHtml(score.studentId) + '</div></td>' +
    '<td>' + escapeHtml(String(score.score)) + ' / ' + escapeHtml(String(score.totalMarks)) + '</td>' +
    '<td>' + (score.questionsAttempted == null ? '-' : escapeHtml(String(score.questionsAttempted)) + (score.questionsPresented == null ? '' : ' / ' + escapeHtml(String(score.questionsPresented)))) + '</td></tr>'
  ).join('') : '<tr><td colspan="4" style="padding:20px;color:var(--text-3);">No scores have been submitted for this CBT yet.</td></tr>';
}

async function cbtgbUpload() {
  const schedule = cbtgbCurrentSchedule();
  if (!schedule || !(schedule.scores || []).length) return showToast('Choose a CBT with submitted scores');
  const examType = document.getElementById('cbtgb-exam').value;
  if (!await uiConfirm('Upload ' + schedule.scores.length + ' CBT score(s) to ' + examType + '? This updates the exam score while preserving each student’s CA score.')) return;
  try {
    const data = await apiFetch('/api/teacher/cbt/scores/upload-to-gradebook', {
      method: 'POST',
      body: JSON.stringify({ scheduleSubjectId: schedule.scheduleSubjectId, examType }),
    });
    showToast(data.uploaded + ' CBT score(s) uploaded to Results');
    await refreshAllResults();
  } catch (err) {
    showToast(err.message, 'warn');
  }
}

// ── Question banks: a session, a term and an exam (Mid-Term Exam / Final Exam) ──
let _cbtqBanks = null;

// Fills one set of Session / Term / Exam pickers (ids prefix-session, -term, -exam).
// withAll adds "All Sessions" / "All Terms", for the list filter.
function cbtqFillBankPickers(prefix, value = {}, withAll = false) {
  const banks = _cbtqBanks || { terms: [], examTypes: ['Mid-Term Exam', 'Final Exam'] };
  const sessions = [...new Set(banks.terms.map(t => t.sessionLabel))];
  if (value.sessionLabel && !sessions.includes(value.sessionLabel)) sessions.unshift(value.sessionLabel);
  const sessSel = document.getElementById(`${prefix}-session`);
  sessSel.innerHTML = (withAll ? '<option value="">All Sessions</option>' : '') +
    sessions.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');
  sessSel.value = value.sessionLabel ?? (withAll ? '' : sessions[0] || '');
  cbtqFillTermPicker(prefix, value.termLabel, withAll);
  const examSel = document.getElementById(`${prefix}-exam`);
  // always one exam: Mid-Term Exam or Final Exam (never both together)
  examSel.innerHTML = banks.examTypes.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  examSel.value = value.examType && banks.examTypes.includes(value.examType) ? value.examType : banks.examTypes[0];
}
function cbtqFillTermPicker(prefix, termLabel, withAll) {
  const session = document.getElementById(`${prefix}-session`).value;
  const terms = [...new Set((_cbtqBanks?.terms || []).filter(t => !session || t.sessionLabel === session).map(t => t.termLabel))].sort();
  if (termLabel && !terms.includes(termLabel)) terms.push(termLabel);
  const termSel = document.getElementById(`${prefix}-term`);
  termSel.innerHTML = (withAll ? '<option value="">All Terms</option>' : '') +
    terms.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  termSel.value = termLabel && terms.includes(termLabel) ? termLabel : (withAll ? '' : terms[0] || '');
}
function cbtqPickedBank(prefix) {
  return {
    sessionLabel: document.getElementById(`${prefix}-session`).value,
    termLabel: document.getElementById(`${prefix}-term`).value,
    examType: document.getElementById(`${prefix}-exam`).value,
  };
}
const cbtqBankText = b => [b.sessionLabel, b.termLabel, b.examType].filter(Boolean).join(' · ');
const cbtqBankComplete = b => !!(b.sessionLabel && b.termLabel && b.examType);
function cbtqBankPickerChanged(prefix) {
  cbtqFillTermPicker(prefix, document.getElementById(`${prefix}-term`).value, prefix === 'cbtq-f' || prefix === 'cbtq-pf');
  if (prefix === 'cbtq-f') cbtqLoadQuestions();
  if (prefix === 'cbtq-pf') cbtqPullLoad();
  cbtqShowDest(prefix);
}
// New questions go into the bank the list shows; where it shows "All", this term's mid-term
function cbtqDefaultBank() {
  const f = cbtqPickedBank('cbtq-f');
  return {
    sessionLabel: f.sessionLabel || _cbtqBanks?.current?.sessionLabel,
    termLabel: f.termLabel || _cbtqBanks?.current?.termLabel,
    examType: f.examType || 'Mid-Term Exam',
  };
}

async function cbtqInit() {
  if (!_cbtqBanks) {
    try {
      _cbtqBanks = await apiFetch('/api/cbt/question-banks');
      // opens on this term's mid-term bank; "All Sessions" / "All Terms" widen it
      cbtqFillBankPickers('cbtq-f', { sessionLabel: _cbtqBanks.current?.sessionLabel || '', termLabel: _cbtqBanks.current?.termLabel || '', examType: 'Mid-Term Exam' }, true);
    } catch (err) {
      showToast(err.message);
    }
  }
  try {
    const data = await apiFetch('/api/teacher/cbt/context');
    _cbtqContext = data.context || [];
    const classSel = document.getElementById('cbtq-class');
    if (!_cbtqContext.length) {
      classSel.innerHTML = '<option value="">No classes assigned to you yet</option>';
      document.getElementById('cbtq-subject').innerHTML = '<option value="">—</option>';
      document.getElementById('cbtq-list').innerHTML = '<div style="padding:20px;color:var(--text-3);">You have no class/subject assignments yet — ask the admin to assign you first.</div>';
      return;
    }
    // only the classes this teacher teaches
    const previous = classSel.value;
    const classes = [];
    _cbtqContext.forEach(c => { if (!classes.some(x => x.code === c.classCode)) classes.push({ code: c.classCode, label: c.classLabel }); });
    classSel.innerHTML = classes.map(c => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)}</option>`).join('');
    if (previous && classes.some(c => c.code === previous)) classSel.value = previous;
    cbtqClassChanged();
  } catch (err) {
    showToast(err.message);
  }
}

// A class picked: its Subject list shows only the subjects this teacher teaches in it
function cbtqClassChanged() {
  const classCode = document.getElementById('cbtq-class').value;
  const subjSel = document.getElementById('cbtq-subject');
  const previous = subjSel.value;
  const subjects = _cbtqContext.filter(c => c.classCode === classCode);
  subjSel.innerHTML = subjects.map(c => `<option value="${c.subjectId}">${escapeHtml(c.subjectName)}</option>`).join('');
  if (previous && subjects.some(c => String(c.subjectId) === previous)) subjSel.value = previous;
  cbtqContextChanged();
}

function cbtqCurrentContext() {
  const classCode = document.getElementById('cbtq-class').value;
  const subjectId = document.getElementById('cbtq-subject').value;
  return _cbtqContext.find(c => c.classCode === classCode && String(c.subjectId) === subjectId);
}

function cbtqContextChanged() {
  const ctx = cbtqCurrentContext();
  document.getElementById('cbtq-list-title').textContent = ctx ? `Questions — ${ctx.classLabel} · ${ctx.subjectName}` : 'Questions';
  cbtqLoadQuestions();
}

// "Saving to: Year 3 — Diction · 2026/2027 · Term 3 · Mid-Term Exam" under an add window's bank pickers
function cbtqShowDest(prefix) {
  const el = document.getElementById(`${prefix}-dest`);
  if (!el) return;
  const ctx = cbtqCurrentContext();
  el.innerHTML = ctx ? `Saving to: <strong>${escapeHtml(cbtqContextLabel(ctx))} · ${escapeHtml(cbtqBankText(cbtqPickedBank(prefix)))}</strong>` : '';
}

// The list is empty: show which other banks of this class and subject have questions,
// each a link that switches the Session / Term / Exam pickers to it
async function cbtqShowOtherBanks() {
  const ctx = cbtqCurrentContext();
  if (!ctx) return;
  try {
    const params = new URLSearchParams({ classCode: ctx.classCode, subjectId: ctx.subjectId });
    const data = await apiFetch(`/api/teacher/cbt/questions?${params}`);
    const counts = new Map();
    (data.questions || []).filter(q => !q.archived).forEach(q => {
      const key = JSON.stringify([q.sessionLabel, q.termLabel, q.examType]);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    const el = document.getElementById('cbtq-other-banks');
    if (!el || !counts.size || cbtqCurrentContext() !== ctx) return;
    el.innerHTML = `<div style="margin:6px 0 4px;color:var(--text-2);">This subject has questions in:</div>` +
      [...counts.entries()].map(([key, n]) => {
        const [sessionLabel, termLabel, examType] = JSON.parse(key);
        return `<button type="button" class="act-btn btn-exp" style="margin:3px;" onclick='cbtqGoToBank(${JSON.stringify({ sessionLabel, termLabel, examType }).replace(/'/g, '&#39;')})'>${escapeHtml(cbtqBankText({ sessionLabel, termLabel, examType }))} (${n})</button>`;
      }).join('');
  } catch { /* the hint is optional */ }
}
function cbtqGoToBank(bank) {
  cbtqFillBankPickers('cbtq-f', bank, true);
  cbtqLoadQuestions();
}

function cbtqContextLabel(ctx = cbtqCurrentContext()) {
  return ctx ? `${ctx.classLabel} — ${ctx.subjectName}` : '';
}

async function cbtqLoadQuestions() {
  const ctx = cbtqCurrentContext();
  const list = document.getElementById('cbtq-list');
  document.getElementById('cbtq-summary').textContent = '';
  if (!ctx) { list.innerHTML = '<div style="padding:20px;color:var(--text-3);">Choose a class/subject above.</div>'; return; }
  list.innerHTML = '<div style="padding:20px;color:var(--text-3);">Loading…</div>';
  try {
    const params = new URLSearchParams({ classCode: ctx.classCode, subjectId: ctx.subjectId, ...cbtqPickedBank('cbtq-f') });
    const data = await apiFetch(`/api/teacher/cbt/questions?${params}`);
    // oldest first, so numbering follows the order the paper was written in
    _cbtqQuestions = (data.questions || []).slice().reverse();
    cbtqRenderList();
  } catch (err) {
    list.innerHTML = `<div style="padding:20px;color:var(--red);">${escapeHtml(err.message)}</div>`;
  }
}

function cbtqRenderList() {
  const list = document.getElementById('cbtq-list');
  const totalMarks = _cbtqQuestions.reduce((sum, q) => sum + (Number(q.marks) || 0), 0);
  document.getElementById('cbtq-summary').textContent = _cbtqQuestions.length
    ? `${_cbtqQuestions.length} question${_cbtqQuestions.length === 1 ? '' : 's'} · ${totalMarks} mark${totalMarks === 1 ? '' : 's'}`
    : '';
  if (!_cbtqQuestions.length) {
    const bank = cbtqBankText(cbtqPickedBank('cbtq-f'));
    list.innerHTML = `<div class="cbtq-empty">No questions yet for this class/subject${bank ? ` in ${escapeHtml(bank)}` : ''}.
      <div id="cbtq-other-banks"></div>
      <button class="post-btn" onclick="cbtqOpenModal()">&#xff0b; Add a Question</button>
      <button class="post-btn cbtq-bulk-btn" onclick="cbtqOpenBulk()">Add Many Questions</button></div>`;
    cbtqShowOtherBanks();
    return;
  }
  list.innerHTML = _cbtqQuestions.map((q, i) => {
    // Any question in an assigned class/subject is editable, whoever added it
    const credit = q.isMine ? '' : `<span style="font-size:11px;color:var(--text-3);margin-left:8px;">Added by ${escapeHtml(q.createdByName || 'someone else')}</span>`;
    const actions = `<button class="post-btn" style="padding:4px 10px;font-size:11px;" onclick="cbtqOpenModal(${q.id})">Edit</button>
         <button class="del-btn" style="padding:4px 10px;font-size:11px;" onclick="cbtqDeleteQuestion(${q.id})">Delete</button>${credit}`;
    return `<div class="cbtq-item">
      <div class="cbtq-item-head"><span class="cbtq-num">${i + 1}</span><span class="cbtq-q">${escapeHtml(q.questionText)}</span><span class="cbtq-marks">${q.marks} mark${Number(q.marks) === 1 ? '' : 's'}</span></div>
      <div class="cbtq-hint" style="margin:0 0 6px;">${escapeHtml(cbtqBankText(q))}${q.archived ? ' · Archived' : ''}</div>
      <div class="cbtq-opts">${(q.options || []).map((o, j) =>
        `<span class="cbtq-opt ${o.correct ? 'correct' : ''}">${String.fromCharCode(65 + j)}. ${escapeHtml(o.text)}${o.correct ? ' ✓' : ''}</span>`).join('')}</div>
      <div>${actions}</div>
    </div>`;
  }).join('');
}

// ── One question at a time ──
let _cbtqAddedThisSession = 0;

function cbtqOptionRowHtml(text, correct) {
  return `<div class="cbtq-opt-row ${correct ? 'correct' : ''}">
    <button type="button" class="cbtq-letter" title="Mark as the correct answer" onclick="cbtqMarkCorrect(this)"></button>
    <input class="field-input cbtq-opt-input" value="${escapeHtml(text || '')}" onkeydown="cbtqOptionKey(event, this)">
    <button type="button" class="cbtq-remove" title="Remove this option" onclick="cbtqRemoveOption(this)">&#x2715;</button>
  </div>`;
}

function cbtqRelabelOptions() {
  const rows = [...document.querySelectorAll('#cbtq-options .cbtq-opt-row')];
  rows.forEach((row, i) => {
    const letter = String.fromCharCode(65 + i);
    row.querySelector('.cbtq-letter').textContent = letter;
    row.querySelector('.cbtq-opt-input').placeholder = `Option ${letter}`;
    row.querySelector('.cbtq-remove').style.visibility = rows.length > 2 ? '' : 'hidden';
  });
  document.getElementById('cbtq-add-opt').style.display = rows.length >= 6 ? 'none' : '';
}

function cbtqAddOptionRow(text, correct) {
  if (document.querySelectorAll('#cbtq-options .cbtq-opt-row').length >= 6) return;
  document.getElementById('cbtq-options').insertAdjacentHTML('beforeend', cbtqOptionRowHtml(text, correct));
  cbtqRelabelOptions();
}

function cbtqRemoveOption(btn) {
  btn.closest('.cbtq-opt-row').remove();
  cbtqRelabelOptions();
}

function cbtqMarkCorrect(btn) {
  document.querySelectorAll('#cbtq-options .cbtq-opt-row').forEach(row => row.classList.toggle('correct', row === btn.closest('.cbtq-opt-row')));
}

// Enter in an option jumps to the next one (adding a row if needed)
function cbtqOptionKey(e, input) {
  if (e.key !== 'Enter' || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  const next = input.closest('.cbtq-opt-row').nextElementSibling;
  if (next) next.querySelector('.cbtq-opt-input').focus();
  else if (input.value.trim()) { cbtqAddOptionRow(); document.querySelector('#cbtq-options .cbtq-opt-row:last-child .cbtq-opt-input')?.focus(); }
}

function cbtqResetForm(keepMarks) {
  document.getElementById('cbtq-text').value = '';
  if (!keepMarks) document.getElementById('cbtq-marks').value = 1;
  document.getElementById('cbtq-options').innerHTML = '';
  for (let i = 0; i < 4; i++) cbtqAddOptionRow('', false);
}

function cbtqOpenModal(id) {
  if (!cbtqCurrentContext()) return showToast('Choose a class/subject first');
  _cbtqEditingId = id || null;
  _cbtqAddedThisSession = 0;
  document.getElementById('cbtq-added-note').style.display = 'none';
  document.getElementById('cbtq-modal-title').textContent = id ? 'Edit Question' : `Add Question — ${cbtqContextLabel()}`;
  document.getElementById('cbtq-save-next').style.display = id ? 'none' : '';
  document.getElementById('cbtq-save-close').textContent = id ? 'Save Changes' : 'Save & Close';
  const editing = id ? _cbtqQuestions.find(x => x.id === id) : null;
  cbtqFillBankPickers('cbtq-b', editing
    ? { sessionLabel: editing.sessionLabel, termLabel: editing.termLabel, examType: editing.examType }
    : cbtqDefaultBank());
  cbtqShowDest('cbtq-b');
  if (id) {
    const q = editing;
    if (!q) return;
    document.getElementById('cbtq-text').value = q.questionText;
    document.getElementById('cbtq-marks').value = q.marks;
    document.getElementById('cbtq-options').innerHTML = '';
    (q.options || []).forEach(o => cbtqAddOptionRow(o.text, o.correct));
  } else {
    cbtqResetForm(false);
  }
  document.getElementById('cbtq-modal').style.display = 'flex';
  setTimeout(() => document.getElementById('cbtq-text').focus(), 50);
}

function cbtqCloseModal() {
  document.getElementById('cbtq-modal').style.display = 'none';
  if (_cbtqAddedThisSession) cbtqLoadQuestions();
}

async function cbtqSaveQuestion(addAnother) {
  const ctx = cbtqCurrentContext();
  const questionText = document.getElementById('cbtq-text').value.trim();
  const marks = Number(document.getElementById('cbtq-marks').value) || 1;
  const rows = Array.from(document.querySelectorAll('#cbtq-options .cbtq-opt-row'));
  const options = rows.map(row => ({
    text: row.querySelector('.cbtq-opt-input').value.trim(),
    correct: row.classList.contains('correct'),
  })).filter(o => o.text);

  if (!questionText) { document.getElementById('cbtq-text').focus(); return showToast('Type the question first'); }
  if (options.length < 2) return showToast('Fill in at least two answer options');
  if (!options.some(o => o.correct)) return showToast('Tap the letter of the correct answer (it turns green)');

  const bank = cbtqPickedBank('cbtq-b');
  if (!cbtqBankComplete(bank)) return showToast('Choose the question bank (session, term and exam)');
  const payload = { classCode: ctx.classCode, subjectId: ctx.subjectId, questionText, marks, options, ...bank };
  const buttons = document.querySelectorAll('#cbtq-modal .post-btn');
  buttons.forEach(b => { b.disabled = true; });
  try {
    if (_cbtqEditingId) {
      await apiFetch(`/api/teacher/cbt/questions/${_cbtqEditingId}`, { method: 'PUT', body: JSON.stringify(payload) });
      showToast('Question updated');
      cbtqCloseModal();
      cbtqLoadQuestions();
      return;
    }
    await apiFetch('/api/teacher/cbt/questions', { method: 'POST', body: JSON.stringify(payload) });
    _cbtqAddedThisSession++;
    if (addAnother) {
      cbtqResetForm(true);
      const note = document.getElementById('cbtq-added-note');
      note.textContent = `✓ Saved. ${_cbtqAddedThisSession} question${_cbtqAddedThisSession === 1 ? '' : 's'} added — type the next one.`;
      note.style.display = '';
      document.getElementById('cbtq-text').focus();
    } else {
      showToast(_cbtqAddedThisSession > 1 ? `${_cbtqAddedThisSession} questions added` : 'Question added');
      cbtqCloseModal();
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    buttons.forEach(b => { b.disabled = false; });
  }
}

document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && document.getElementById('cbtq-modal')?.style.display === 'flex') {
    e.preventDefault();
    cbtqSaveQuestion(!_cbtqEditingId);
  }
});

async function cbtqDeleteQuestion(id) {
  if (!await uiConfirm('Delete this question?')) return;
  try {
    await apiFetch(`/api/teacher/cbt/questions/${id}`, { method: 'DELETE' });
    showToast('Question deleted');
    cbtqLoadQuestions();
  } catch (err) {
    showToast(err.message);
  }
}

// ── Pull Questions: the same window as the admin Question Bank page. Pick a class and
// subject (only the teacher's own), the bank to pull from, tick questions, the bank to
// put them into. They are copied; the originals stay, and any already there are skipped.
function cbtqOpenPull() {
  const sel = document.getElementById('cbtqp-context');
  // "Year 6 — Mathematics": the class shows even when the list is closed
  sel.innerHTML = '<option value="">Select class and subject</option>' +
    _cbtqContext.map((c, i) => `<option value="${i}">${escapeHtml(`${c.classLabel} — ${c.subjectName}`)}</option>`).join('');
  const current = _cbtqContext.indexOf(cbtqCurrentContext());
  sel.value = current >= 0 ? String(current) : '';
  cbtqFillBankPickers('cbtq-pf', { sessionLabel: _cbtqBanks?.current?.sessionLabel || '', termLabel: _cbtqBanks?.current?.termLabel || '', examType: 'Mid-Term Exam' }, true);
  // into: the bank the list shows, otherwise this term's final exam
  const f = cbtqPickedBank('cbtq-f');
  cbtqFillBankPickers('cbtq-pt', {
    sessionLabel: f.sessionLabel || _cbtqBanks?.current?.sessionLabel,
    termLabel: f.termLabel || _cbtqBanks?.current?.termLabel,
    examType: f.examType || 'Final Exam',
  });
  document.getElementById('cbtq-pull').style.display = 'flex';
  cbtqPullLoad();
}
function cbtqClosePull() { document.getElementById('cbtq-pull').style.display = 'none'; }
async function cbtqPullLoad() {
  const list = document.getElementById('cbtqp-list');
  document.getElementById('cbtqp-all').checked = false;
  const ctx = _cbtqContext[Number(document.getElementById('cbtqp-context').value)];
  if (!ctx) {
    list.innerHTML = '<div class="cbtq-hint" style="padding:16px;text-align:center;">Pick a class and subject at the top to see their questions.</div>';
    return;
  }
  list.innerHTML = '<div class="cbtq-hint" style="padding:16px;text-align:center;">Loading…</div>';
  try {
    const params = new URLSearchParams({ classCode: ctx.classCode, subjectId: ctx.subjectId, ...cbtqPickedBank('cbtq-pf') });
    const data = await apiFetch(`/api/teacher/cbt/questions?${params}`);
    const questions = (data.questions || []).filter(q => !q.archived).reverse();
    list.innerHTML = questions.length ? questions.map(q => `
      <label style="display:flex;gap:10px;align-items:flex-start;padding:9px 12px;border-bottom:1px solid var(--border);cursor:pointer;font-size:13px;">
        <input type="checkbox" class="cbtqp-check" value="${q.id}" style="margin-top:3px;">
        <span style="flex:1;">${escapeHtml(q.questionText)}
          <span style="display:block;font-size:11px;color:var(--text-3);">${escapeHtml(cbtqBankText(q))} · ${q.marks} mark${Number(q.marks) === 1 ? '' : 's'}</span></span>
      </label>`).join('')
      : '<div class="cbtq-hint" style="padding:16px;text-align:center;">No questions in this bank. Choose another session, term or exam above.</div>';
  } catch (err) {
    list.innerHTML = `<div style="padding:16px;text-align:center;color:var(--red);font-size:12px;">${escapeHtml(err.message)}</div>`;
  }
}
function cbtqPullToggleAll(box) {
  document.querySelectorAll('.cbtqp-check').forEach(cb => { cb.checked = box.checked; });
}
async function cbtqSubmitPull() {
  const ids = [...document.querySelectorAll('.cbtqp-check:checked')].map(cb => Number(cb.value));
  if (!ids.length) return showToast('Tick at least one question to pull');
  const bank = cbtqPickedBank('cbtq-pt');
  if (!cbtqBankComplete(bank)) return showToast('Choose where to put them (session, term and exam)');
  const btn = document.getElementById('cbtqp-save');
  btn.disabled = true;
  try {
    const data = await apiFetch('/api/teacher/cbt/questions/copy', { method: 'POST', body: JSON.stringify({ ids, ...bank }) });
    showToast(`${data.copied} question${data.copied === 1 ? '' : 's'} pulled into ${cbtqBankText(bank)}` + (data.skipped ? ` (${data.skipped} already there)` : ''));
    cbtqClosePull();
    cbtqLoadQuestions();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

// ── Add many questions (paste / upload) ──
let _cbtqBulkParsed = [];

function cbtqOpenBulk() {
  if (!cbtqCurrentContext()) return showToast('Choose a class/subject first');
  document.getElementById('cbtq-bulk-ctx').textContent = cbtqContextLabel();
  document.getElementById('cbtq-bulk-file').value = '';
  document.getElementById('cbtq-bulk-file-note').textContent = '';
  cbtqFillBankPickers('cbtq-bb', cbtqDefaultBank());
  cbtqShowDest('cbtq-bb');
  cbtqBulkParse();
  document.getElementById('cbtq-bulk').style.display = 'flex';
  setTimeout(() => document.getElementById('cbtq-bulk-text').focus(), 50);
}

function cbtqCloseBulk() {
  document.getElementById('cbtq-bulk').style.display = 'none';
}

// Reads the simple format: a question line (optionally "1." / "Q1."), then
// options "A. …" / "(b) …" / "c) …"; the correct one ends with "*" or is named
// by an "Answer: B" line; "Marks: 2" sets marks; blank lines separate questions.
function cbtqParseQuestions(text) {
  const blocks = [];
  let cur = null;
  const start = () => { cur = { lines: [], options: [], answer: '', marks: 1, errors: [] }; blocks.push(cur); };
  String(text || '').replace(/\r/g, '').split('\n').forEach(raw => {
    const line = raw.replace(/ /g, ' ').trim();
    if (!line) { if (cur) { if (cur.options.length) cur = null; else cur.closed = true; } return; }
    const numbered = line.match(/^(?:Q(?:uestion)?\s*)?\d+\s*[.):]\s*(.+)$/i);
    const option = line.match(/^\(?([A-Fa-f])\s*[.)]\s*(.+)$/);
    const answer = line.match(/^(?:answer|ans|correct(?:\s+answer)?)\s*[:\-]\s*\(?([A-Fa-f])\)?\.?\s*$/i);
    const marks = line.match(/^marks?\s*[:\-]\s*(\d+)\s*$/i);
    // a numbered line ("1.", "Q2)") always begins a new question
    if (numbered && !option) { start(); cur.lines.push(numbered[1]); return; }
    // text after a blank line starts a new block (a heading or the next question)
    if (cur && cur.closed && !option && !answer && !marks) start();
    if (!cur) start();
    if (answer) { cur.answer = answer[1].toUpperCase(); return; }
    if (marks) { cur.marks = Number(marks[1]); return; }
    if (option && (cur.lines.length || cur.options.length)) {
      let optText = option[2].trim();
      let correct = false;
      if (/\(\s*correct\s*\)$/i.test(optText) || /\*$/.test(optText)) {
        correct = true;
        optText = optText.replace(/\(\s*correct\s*\)$/i, '').replace(/\*+$/, '').trim();
      }
      cur.options.push({ letter: option[1].toUpperCase(), text: optText, correct });
      return;
    }
    if (cur.options.length) { start(); }
    cur.lines.push(line);
  });

  // Lines above the first question with options (a title like "Year 4 Maths
  // Test", instructions…) are headings: skipped, and listed for the teacher.
  const firstReal = blocks.findIndex(b => b.options.length);
  const headings = firstReal > 0 ? blocks.splice(0, firstReal).map(b => b.lines.join(' ')).filter(Boolean) : [];

  const parsed = blocks.map(b => {
    const options = b.options.map(o => ({ text: o.text, correct: o.correct }));
    if (b.answer) {
      const idx = b.options.findIndex(o => o.letter === b.answer);
      if (idx === -1) b.errors.push(`"Answer: ${b.answer}" doesn't match an option`);
      else options.forEach((o, i) => { o.correct = i === idx; });
    }
    const questionText = b.lines.join(' ').trim();
    if (!questionText) b.errors.push('No question text');
    if (options.length < 2) b.errors.push('Needs at least 2 options (A., B., …)');
    if (options.length > 6) b.errors.push('At most 6 options');
    const correctCount = options.filter(o => o.correct).length;
    if (correctCount === 0) b.errors.push('No correct answer — add * after it or an "Answer: B" line');
    if (correctCount > 1) b.errors.push('More than one answer marked correct');
    return { questionText, marks: b.marks, options, errors: b.errors };
  });
  parsed.headings = headings;
  return parsed;
}

function cbtqBulkParse() {
  const text = document.getElementById('cbtq-bulk-text').value;
  _cbtqBulkParsed = cbtqParseQuestions(text);
  const ok = _cbtqBulkParsed.filter(q => !q.errors.length);
  const bad = _cbtqBulkParsed.length - ok.length;
  const status = document.getElementById('cbtq-bulk-status');
  const save = document.getElementById('cbtq-bulk-save');
  if (!_cbtqBulkParsed.length) {
    status.className = 'cbtq-bulk-status';
    status.textContent = 'Your questions will appear here as you type.';
  } else if (bad) {
    status.className = 'cbtq-bulk-status bad';
    status.textContent = `${ok.length} ready · ${bad} need fixing (shown in red). Fix them in the box on the left.`;
  } else {
    const marks = ok.reduce((s, q) => s + q.marks, 0);
    status.className = 'cbtq-bulk-status good';
    status.textContent = `✓ ${ok.length} question${ok.length === 1 ? '' : 's'} ready · ${marks} mark${marks === 1 ? '' : 's'}`;
  }
  save.disabled = !_cbtqBulkParsed.length || bad > 0;
  save.textContent = _cbtqBulkParsed.length && !bad ? `Add ${ok.length} Question${ok.length === 1 ? '' : 's'}` : 'Add Questions';
  const headings = _cbtqBulkParsed.headings || [];
  document.getElementById('cbtq-bulk-preview').innerHTML = (headings.length
    ? `<div class="cbtq-prev" style="background:var(--black-3);font-size:11.5px;color:var(--text-3);">Skipped heading${headings.length === 1 ? '' : 's'} (not questions): ${headings.map(h => `“${escapeHtml(h.length > 60 ? h.slice(0, 60) + '…' : h)}”`).join(', ')}</div>`
    : '') + _cbtqBulkParsed.map((q, i) => `
    <div class="cbtq-prev ${q.errors.length ? 'bad' : ''}">
      <div class="cbtq-prev-q"><strong>${i + 1}.</strong> ${escapeHtml(q.questionText || '(no question text)')} <span class="cbtq-marks">${q.marks} mark${q.marks === 1 ? '' : 's'}</span></div>
      <div class="cbtq-opts">${q.options.map((o, j) => `<span class="cbtq-opt ${o.correct ? 'correct' : ''}">${String.fromCharCode(65 + j)}. ${escapeHtml(o.text)}${o.correct ? ' ✓' : ''}</span>`).join('')}</div>
      ${q.errors.length ? `<div class="cbtq-prev-err">${q.errors.map(escapeHtml).join(' · ')}</div>` : ''}
    </div>`).join('');
}

async function cbtqBulkFile(input) {
  const file = input.files?.[0];
  if (!file) return;
  const note = document.getElementById('cbtq-bulk-file-note');
  note.textContent = 'Reading file…';
  try {
    let text;
    if (/\.txt$/i.test(file.name)) {
      text = await file.text();
    } else {
      const fileDataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Could not read file'));
        reader.readAsDataURL(file);
      });
      text = (await apiFetch('/api/teacher/cbt/extract-text', { method: 'POST', body: JSON.stringify({ fileDataUrl }) })).text;
    }
    const box = document.getElementById('cbtq-bulk-text');
    box.value = box.value.trim() ? `${box.value.trim()}\n\n${text}` : text;
    cbtqBulkParse();
    note.textContent = `Loaded "${file.name}" — check the preview on the right.`;
  } catch (err) {
    note.textContent = '';
    showToast(err.message);
  } finally {
    input.value = '';
  }
}

async function cbtqBulkSave(btn) {
  const ctx = cbtqCurrentContext();
  const questions = _cbtqBulkParsed.filter(q => !q.errors.length);
  if (!questions.length || questions.length !== _cbtqBulkParsed.length) return;
  const bank = cbtqPickedBank('cbtq-bb');
  if (!cbtqBankComplete(bank)) return showToast('Choose the question bank (session, term and exam)');
  btn.disabled = true;
  try {
    const data = await apiFetch('/api/teacher/cbt/questions/bulk', {
      method: 'POST',
      body: JSON.stringify({ classCode: ctx.classCode, subjectId: ctx.subjectId, questions, ...bank }),
    });
    showToast(`${data.added} question${data.added === 1 ? '' : 's'} added to ${cbtqContextLabel(ctx)} · ${cbtqBankText(bank)}`);
    document.getElementById('cbtq-bulk-text').value = '';
    cbtqCloseBulk();
    cbtqLoadQuestions();
  } catch (err) {
    showToast(err.message);
    btn.disabled = false;
  }
}

init().then(restoreTabFromUrl);
