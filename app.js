/* Attendance website — frontend only. All data is saved in this browser's localStorage. */
(function () {
  'use strict';

  // ================= constants =================
  const STORAGE_KEY = 'attendance-data-v1';
  const STATUS = {
    P:  { label: 'Present',     short: 'P',  pay: 1 },
    A:  { label: 'Absent',      short: 'A',  pay: 0 },
    H:  { label: 'Half Day',    short: 'HD', pay: 0.5 },
    L:  { label: 'Leave',       short: 'L',  pay: 0 },
    DD: { label: 'Double Duty', short: 'DD', pay: 2 }, // normal day + 1 additional payable day
  };
  const STATUS_ORDER = ['P', 'A', 'H', 'L', 'DD'];
  const MONTHS_KEPT = 3; // current month + previous 2 months
  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  // Per-employee salary settings. null rate = use the automatic rate shown in the calculation.
  const DEFAULT_SALARY = { monthly: 0, basis: 'month', extraRate: null, otRate: null, leaveMode: 'unpaid', leaveLimit: 0 };
  const OT_AUTO_HOURS = 8; // automatic OT rate = daily salary ÷ 8 hours
  const PAYMENT_TYPES = { salary: 'Salary payment', advance: 'Advance' };
  const ADJUST_TYPES = { addition: 'Additional payment', deduction: 'Deduction' };
  const MAX_AMOUNT = 10000000;

  // ================= small helpers =================
  const $ = (sel, root = document) => root.querySelector(sel);
  const pad = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** Round to 2 decimals (paise). Correct for values like 1.005 → 1.01, which plain Math.round(n * 100) gets wrong. */
  const round2 = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v) || v === 0) return 0;
    if (Math.abs(v) >= 1e15) return Math.round(v * 100) / 100;
    const r = Number(Math.round(Number(Math.abs(v).toFixed(10) + 'e2')) + 'e-2');
    return v < 0 && r !== 0 ? -r : r;
  };
  const fmt = (n) => String(round2(n));
  const daysText = (n) => `${fmt(n)} ${round2(n) === 1 ? 'day' : 'days'}`;
  /** ₹ amount in Indian format: ₹15,000 or ₹483.87; negatives as −₹500. */
  function money(n) {
    const v = round2(Number(n) || 0);
    const abs = Math.abs(v);
    const whole = Number.isInteger(abs);
    const s = abs.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
    return (v < 0 ? '−₹' : '₹') + s;
  }
  const isValidMonth = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
  const sum = (arr) => round2(arr.reduce((n, x) => n + Number(x.amount || 0), 0));

  const toDateStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => toDateStr(new Date());
  const monthOf = (dateStr) => dateStr.slice(0, 7);
  const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  function addMonths(month, delta) {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  }
  function daysInMonth(month) {
    const [y, m] = month.split('-').map(Number);
    return new Date(y, m, 0).getDate();
  }
  function addDays(dateStr, n) {
    const d = parseDate(dateStr);
    d.setDate(d.getDate() + n);
    return toDateStr(d);
  }
  function isValidDateStr(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    return toDateStr(parseDate(s)) === s;
  }
  const monthName = (month) => parseDate(`${month}-01`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  const longDate = (dateStr) => parseDate(dateStr).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

  /** Months that can be viewed/edited, newest first. */
  function keptMonths() {
    const cur = monthOf(today());
    return Array.from({ length: MONTHS_KEPT }, (_, i) => addMonths(cur, -i));
  }
  const minDate = () => `${keptMonths()[MONTHS_KEPT - 1]}-01`;
  const maxDate = () => today();
  const dateAllowed = (d) => isValidDateStr(d) && d >= minDate() && d <= maxDate();

  // ================= storage =================
  const emptyData = () => ({ version: 3, employees: [], attendance: {}, payments: [], adjustments: [], lastMonth: '' });

  function salaryProblem(raw) {
    const s = { ...DEFAULT_SALARY, ...raw };
    const okNum = (v, nullable) => (nullable && v == null) || (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_AMOUNT);
    if (!okNum(s.monthly)) return 'The backup contains an invalid monthly salary.';
    if (!(s.basis === 'month' || (Number.isInteger(s.basis) && s.basis >= 1 && s.basis <= 31))) return 'The backup contains an invalid daily salary setting.';
    if (!okNum(s.extraRate, true) || !okNum(s.otRate, true)) return 'The backup contains an invalid salary rate.';
    if (!['unpaid', 'paid', 'limit'].includes(s.leaveMode)) return 'The backup contains an invalid leave setting.';
    if (!(Number.isInteger(s.leaveLimit) && s.leaveLimit >= 0 && s.leaveLimit <= 31)) return 'The backup contains an invalid paid leave limit.';
    return '';
  }

  function normSalary(raw) {
    const s = { ...DEFAULT_SALARY, ...(raw || {}) };
    return {
      monthly: round2(Number(s.monthly) || 0),
      basis: s.basis === 'month' ? 'month' : Number(s.basis),
      extraRate: s.extraRate == null ? null : round2(Number(s.extraRate)),
      otRate: s.otRate == null ? null : round2(Number(s.otRate)),
      leaveMode: s.leaveMode,
      leaveLimit: Number(s.leaveLimit) || 0,
    };
  }

  /**
   * Each employee has a list of salary settings, each valid from a month ('' = from the start).
   * This way a salary change does not rewrite months that were already calculated or paid.
   */
  const bySalaryFrom = (a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0);
  function normSalaries(e) {
    const list = Array.isArray(e.salaries) && e.salaries.length ? e.salaries : [{ from: '', ...(e.salary || {}) }];
    return list.map((x) => ({ from: x.from || '', ...normSalary(x) })).sort(bySalaryFrom);
  }

  function moneyRecordProblem(r, ids, types) {
    if (!r || typeof r.id !== 'string' || !r.id) return 'The backup contains an invalid payment record.';
    if (!ids.has(r.emp)) return 'The backup has a payment for an unknown employee.';
    if (!isValidMonth(r.month) || !isValidDateStr(r.date)) return 'The backup contains a payment with an invalid date.';
    if (!types[r.type]) return 'The backup contains an invalid payment type.';
    const a = Number(r.amount);
    if (!Number.isFinite(a) || a <= 0 || a > MAX_AMOUNT) return 'The backup contains an invalid payment amount.';
    if (r.remarks != null && typeof r.remarks !== 'string') return 'The backup contains invalid payment remarks.';
    return '';
  }
  const normMoneyRecord = (r) => ({
    id: r.id, emp: r.emp, month: r.month, date: r.date, type: r.type,
    amount: round2(Number(r.amount)), remarks: String(r.remarks || '').trim().slice(0, 200), at: Number(r.at) || 0,
  });

  /** Checks data shape. Returns an error message, or '' when the data is valid. */
  function validateData(d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return 'The file is not an attendance backup.';
    if (!Array.isArray(d.employees)) return 'The backup has no employee list.';
    if (!d.attendance || typeof d.attendance !== 'object' || Array.isArray(d.attendance)) return 'The backup has no attendance records.';
    const ids = new Set();
    for (const e of d.employees) {
      if (!e || typeof e.id !== 'string' || !e.id || typeof e.name !== 'string') {
        return 'The backup contains an invalid employee.';
      }
      if (e.mobile != null && typeof e.mobile !== 'string') return 'The backup contains an invalid mobile number.';
      if (ids.has(e.id)) return 'The backup contains duplicate employees.';
      if (e.salaries != null) {
        if (!Array.isArray(e.salaries) || !e.salaries.length || e.salaries.length > 120) return 'The backup contains invalid salary settings.';
        const froms = new Set();
        for (const x of e.salaries) {
          if (!x || typeof x !== 'object' || Array.isArray(x)) return 'The backup contains invalid salary settings.';
          const from = x.from ?? '';
          if (!(from === '' || isValidMonth(from)) || froms.has(from)) return 'The backup contains invalid salary settings.';
          froms.add(from);
          const p = salaryProblem(x);
          if (p) return p;
        }
      } else if (e.salary != null) {
        if (typeof e.salary !== 'object' || Array.isArray(e.salary)) return 'The backup contains invalid salary settings.';
        const p = salaryProblem(e.salary);
        if (p) return p;
      }
      ids.add(e.id);
    }
    for (const [key, types] of [['payments', PAYMENT_TYPES], ['adjustments', ADJUST_TYPES]]) {
      if (d[key] == null) continue; // older backups have no salary records
      if (!Array.isArray(d[key])) return 'The backup contains invalid payment records.';
      const seen = new Set();
      for (const r of d[key]) {
        const p = moneyRecordProblem(r, ids, types);
        if (p) return p;
        if (seen.has(r.id)) return 'The backup contains duplicate payment records.';
        seen.add(r.id);
      }
    }
    for (const [empId, days] of Object.entries(d.attendance)) {
      if (!ids.has(empId)) return 'The backup has attendance for an unknown employee.';
      if (!days || typeof days !== 'object' || Array.isArray(days)) return 'The backup contains invalid attendance.';
      for (const [date, rec] of Object.entries(days)) {
        if (!isValidDateStr(date)) return 'The backup contains an invalid date.';
        if (!rec || !STATUS[rec.s]) return 'The backup contains an invalid attendance status.';
        const ot = Number(rec.ot ?? 0);
        if (!Number.isFinite(ot) || ot < 0 || ot > 24) return 'The backup contains invalid OT hours.';
      }
    }
    return '';
  }

  function normalize(d) {
    return {
      version: 3,
      employees: d.employees.map((e) => ({
        id: e.id, name: e.name.trim(), mobile: (e.mobile || '').trim(), salaries: normSalaries(e),
      })),
      attendance: Object.fromEntries(
        Object.entries(d.attendance).map(([id, days]) => [
          id,
          Object.fromEntries(Object.entries(days).map(([date, r]) => [date, { s: r.s, ot: round2(Number(r.ot ?? 0)) }])),
        ])
      ),
      payments: (d.payments || []).map(normMoneyRecord),
      adjustments: (d.adjustments || []).map(normMoneyRecord),
      lastMonth: isValidMonth(d.lastMonth) ? d.lastMonth : '',
    };
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return emptyData();
      try {
        const d = JSON.parse(raw);
        if (!validateData(d)) return normalize(d);
      } catch (e) { /* damaged text: handled below */ }
      localStorage.setItem(`${STORAGE_KEY}-damaged-copy`, raw);
      loadProblem = 'Saved data could not be read. A copy was kept in this browser. Please import your latest backup.';
    } catch (e) {
      loadProblem = 'This browser is blocking storage, so data cannot be saved.';
    }
    return emptyData();
  }

  let loadProblem = '';
  let data = load();

  /** Write the data to this browser. */
  function write() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      return true;
    } catch (e) {
      toast('Could not save. Browser storage is full or blocked.', true);
      return false;
    }
  }

  /**
   * Save a change. If the browser refuses, go back to what is really saved,
   * so a change that was not saved never looks saved (and is not saved later by accident).
   */
  function save() {
    if (write()) return true;
    data = load();
    render();
    return false;
  }

  /**
   * Keep only the latest 3 months. When a new month starts, records of the oldest month
   * (attendance, payments, advances, additional payments, deductions) are removed.
   * Safety against a wrong device date: only records older than the 3 months are ever removed
   * (so an earlier date removes nothing), and if the date jumped ahead by more than one month
   * the admin is asked before anything is removed.
   */
  let purgeAsked = false;
  function purgeOld(confirmed = false) {
    const cur = monthOf(today());
    const minMonth = keptMonths()[MONTHS_KEPT - 1];
    const min = `${minMonth}-01`;
    if (!confirmed && data.lastMonth && cur > addMonths(data.lastMonth, 1)) {
      const hasOld = [...data.payments, ...data.adjustments].some((r) => r.month < minMonth)
        || Object.values(data.attendance).some((days) => Object.keys(days).some((date) => date < min));
      if (hasOld) {
        if (!purgeAsked) {
          purgeAsked = true;
          confirmBox({
            title: 'Is the date correct?',
            message: `This device says today is ${longDate(today())}, but the app was last used in ${monthName(data.lastMonth)}. If the date is correct, records before ${monthName(minMonth)} will now be removed. If it is wrong, choose Cancel and correct the date on this device.`,
            okText: 'Date is correct',
            danger: true,
          }).then((ok) => { if (ok) { purgeOld(true); render(); } });
        }
        return false;
      }
    }
    purgeAsked = false;
    let changed = data.lastMonth !== cur;
    data.lastMonth = cur;
    for (const days of Object.values(data.attendance)) {
      for (const date of Object.keys(days)) {
        if (date < min) { delete days[date]; changed = true; }
      }
    }
    const keep = (r) => r.month >= minMonth;
    const payments = data.payments.filter(keep);
    const adjustments = data.adjustments.filter(keep);
    if (payments.length !== data.payments.length || adjustments.length !== data.adjustments.length) changed = true;
    data.payments = payments;
    data.adjustments = adjustments;
    // Salary settings older than the kept months: only the one still in effect is needed.
    for (const e of data.employees) {
      const older = e.salaries.filter((x) => x.from < minMonth);
      if (older.length > 1 || (older.length === 1 && older[0].from !== '')) {
        e.salaries = [{ ...older[older.length - 1], from: '' }, ...e.salaries.filter((x) => x.from >= minMonth)];
        changed = true;
      }
    }
    if (changed) write();
    return changed;
  }

  // Another tab changed the data: reload it.
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) { data = load(); render(); }
  });

  // ================= data operations =================
  const sortedEmployees = () => [...data.employees].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const findEmployee = (id) => data.employees.find((e) => e.id === id);
  const getEntry = (empId, date) => (data.attendance[empId] || {})[date] || null;
  const newId = () => 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  function setEntry(empId, date, status, ot) {
    if (!findEmployee(empId) || !STATUS[status] || !dateAllowed(date)) return false;
    if (!data.attendance[empId]) data.attendance[empId] = {};
    data.attendance[empId][date] = { s: status, ot: round2(Number(ot) || 0) };
    return save();
  }

  function deleteEntry(empId, date) {
    if (data.attendance[empId]) delete data.attendance[empId][date];
    return save();
  }

  /** Monthly totals for one employee. */
  function monthTotals(empId, month) {
    const t = { present: 0, absent: 0, half: 0, leave: 0, dd: 0, ot: 0, payable: 0, marked: 0 };
    const days = data.attendance[empId] || {};
    for (const [date, r] of Object.entries(days)) {
      if (monthOf(date) !== month) continue;
      t.marked++;
      if (r.s === 'P') t.present++;
      else if (r.s === 'A') t.absent++;
      else if (r.s === 'H') t.half++;
      else if (r.s === 'L') t.leave++;
      else if (r.s === 'DD') t.dd++;
      t.payable += STATUS[r.s].pay;
      t.ot += Number(r.ot) || 0;
    }
    t.ot = round2(t.ot);
    // Leave is paid or unpaid according to the employee's own setting.
    t.paidLeave = paidLeaveDays(getSalary(findEmployee(empId), month), t.leave);
    t.unpaidLeave = t.leave - t.paidLeave;
    t.payable = round2(t.payable + t.paidLeave);
    return t;
  }

  /** Salary settings of an employee for a month: the latest ones starting in or before it. */
  function getSalary(emp, month) {
    const list = emp && emp.salaries && emp.salaries.length ? emp.salaries : [{ from: '', ...DEFAULT_SALARY }];
    let cur = list[0];
    for (const s of list) if (s.from <= month) cur = s;
    return cur;
  }

  const SALARY_KEYS = Object.keys(DEFAULT_SALARY);
  const sameSalary = (a, b) => SALARY_KEYS.every((k) => a[k] === b[k]);

  /** Use new settings from a month onwards ('' = every month). Earlier months keep their settings. */
  function applySalary(emp, from, settings) {
    const earlier = from === '' ? [] : emp.salaries.filter((x) => x.from < from);
    emp.salaries = [...earlier, { from, ...settings }].sort(bySalaryFrom);
  }

  function paidLeaveDays(s, leaveDays) {
    if (s.leaveMode === 'paid') return leaveDays;
    if (s.leaveMode === 'limit') return Math.min(leaveDays, s.leaveLimit);
    return 0;
  }

  function leavePolicyText(s) {
    if (s.leaveMode === 'paid') return 'All leave paid';
    if (s.leaveMode === 'limit') return `Paid up to ${s.leaveLimit} day${s.leaveLimit === 1 ? '' : 's'} per month`;
    return 'Leave unpaid';
  }

  const basisDays = (s, month) => (s.basis === 'month' ? daysInMonth(month) : s.basis);
  const basisText = (s, month) => (s.basis === 'month' ? `${daysInMonth(month)} days in ${monthName(month).split(' ')[0]}` : `${s.basis} days`);

  const recordsFor = (list, empId, month) =>
    list.filter((r) => r.emp === empId && r.month === month).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.at - b.at));

  /**
   * Complete salary calculation for one employee and month. Every line is rounded to
   * paise and totals are sums of the shown lines, so the numbers always add up on screen.
   *
   *   Days pay       = (Present + Half Day × 0.5 + Double Duty + Paid Leave) × Daily salary
   *   Extra duty     = Double Duty days × Extra duty rate (default: daily salary)
   *   OT pay         = OT hours × OT rate (default: daily salary ÷ 8)
   *   Gross          = Days pay + Extra duty + OT pay + Additional payments
   *   Final salary   = Gross − Advance − Deductions
   *   Remaining      = Final salary − Salary payments already made
   * The advance is subtracted once (in Final salary) and is NOT part of "Already paid".
   */
  function salaryCalc(emp, month) {
    const s = getSalary(emp, month);
    const t = monthTotals(emp.id, month);
    const divisor = basisDays(s, month);
    const daily = s.monthly / divisor;
    const baseDays = round2(t.present + t.half * 0.5 + t.dd + t.paidLeave);
    // Multiply before dividing, so a full month pays exactly the monthly salary.
    const daysPay = round2((baseDays * s.monthly) / divisor);
    const extraRate = s.extraRate != null ? s.extraRate : daily;
    const extraPay = s.extraRate != null ? round2(t.dd * s.extraRate) : round2((t.dd * s.monthly) / divisor);
    const otRate = s.otRate != null ? s.otRate : daily / OT_AUTO_HOURS;
    const otPay = s.otRate != null ? round2(t.ot * s.otRate) : round2((t.ot * s.monthly) / divisor / OT_AUTO_HOURS);
    const adjustments = recordsFor(data.adjustments, emp.id, month);
    const payments = recordsFor(data.payments, emp.id, month);
    const additions = adjustments.filter((r) => r.type === 'addition');
    const deductionsList = adjustments.filter((r) => r.type === 'deduction');
    const advancesList = payments.filter((r) => r.type === 'advance');
    const salaryPayments = payments.filter((r) => r.type === 'salary');
    const addTotal = sum(additions);
    const deductions = sum(deductionsList);
    const advance = sum(advancesList);
    const paid = sum(salaryPayments);
    const extraEarnings = round2(extraPay + otPay + addTotal);
    const gross = round2(daysPay + extraEarnings);
    const final = round2(gross - advance - deductions);
    const remaining = round2(final - paid);
    return {
      t, divisor, daily, baseDays, daysPay, extraRate, extraPay, otRate, otPay,
      additions, deductionsList, advancesList, salaryPayments, payments, adjustments,
      addTotal, deductions, advance, paid, extraEarnings, gross, final, remaining,
    };
  }

  // ================= UI: toast & modal =================
  let toastTimer;
  function toast(msg, isError = false, ms = 2600) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' err' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
  }

  let modalOnClose = null;
  let lastFocus = null;
  function openModal(html, onClose) {
    lastFocus = document.activeElement;
    const modal = $('#modal');
    modal.querySelector('.modal-card').innerHTML = html;
    modal.hidden = false;
    document.body.classList.add('modal-open');
    modalOnClose = onClose || null;
    const first = modal.querySelector('[autofocus], input, button.btn-primary, button');
    if (first) first.focus();
    return modal.querySelector('.modal-card');
  }
  function closeModal(result) {
    const modal = $('#modal');
    if (modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('modal-open');
    const cb = modalOnClose;
    modalOnClose = null;
    if (cb) cb(result);
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus();
  }
  $('#modal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(false); });

  /** Confirmation dialog. Resolves true/false. */
  function confirmBox({ title, message, okText = 'Yes', danger = false }) {
    return new Promise((resolve) => {
      const card = openModal(
        `<h2 id="modal-title">${esc(title)}</h2>
         <p class="sub">${esc(message)}</p>
         <div class="modal-actions">
           <button class="btn" data-close>Cancel</button>
           <button class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" data-ok>${esc(okText)}</button>
         </div>`,
        resolve
      );
      card.querySelector('[data-ok]').addEventListener('click', () => closeModal(true));
      card.querySelector('[data-ok]').focus();
    });
  }

  // ================= routing =================
  const state = {
    dashMonth: keptMonths()[0],
    markDate: today(),
    empMonth: keptMonths()[0],
    salMonth: keptMonths()[0],
    dlMonth: keptMonths()[0], // download record: month and employee ('' = all)
    dlEmp: '',
  };

  function parseRoute() {
    const hash = location.hash.replace(/^#/, '') || '/';
    const [path, query = ''] = hash.split('?');
    const parts = path.split('/').filter(Boolean);
    return { parts, params: new URLSearchParams(query) };
  }

  function render() {
    const { parts } = parseRoute();
    const view = parts[0] || 'dashboard';
    document.querySelectorAll('[data-nav]').forEach((a) => {
      const active = a.dataset.nav === (view === 'employee' ? 'employees' : view);
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    // A new month may have started (e.g. app left open overnight): remove the oldest month
    // and keep the selected months valid.
    purgeOld();
    const months = keptMonths();
    if (!months.includes(state.dashMonth)) state.dashMonth = months[0];
    if (!months.includes(state.empMonth)) state.empMonth = months[0];
    if (!months.includes(state.salMonth)) state.salMonth = months[0];
    if (!months.includes(state.dlMonth)) state.dlMonth = months[0];
    if (!findEmployee(state.dlEmp)) state.dlEmp = '';
    // A new day started while the app was open: Mark Attendance moves to the new day.
    if (state.lastToday !== today()) {
      if (state.lastToday) state.markDate = today();
      state.lastToday = today();
    }
    if (!dateAllowed(state.markDate)) state.markDate = today();

    const app = $('#app');
    if (view === 'dashboard') renderDashboard(app);
    else if (view === 'mark') renderMark(app);
    else if (view === 'employees') renderEmployees(app);
    else if (view === 'employee' && findEmployee(parts[1])) renderEmployee(app, parts[1]);
    else if (view === 'salary') renderSalary(app);
    else if (view === 'backup') renderBackup(app);
    else { location.hash = '#/'; return; }
  }

  let lastView = '';
  window.addEventListener('hashchange', () => {
    closeModal(false);
    render();
    const v = location.hash;
    if (v !== lastView) { window.scrollTo(0, 0); lastView = v; }
  });

  function monthChips(selected, attr) {
    return `<div class="chips" role="group" aria-label="Choose month">${keptMonths()
      .map((m) => `<button class="chip ${m === selected ? 'active' : ''}" ${attr}="${m}" aria-pressed="${m === selected}">${esc(monthName(m))}</button>`)
      .join('')}</div>`;
  }

  function emptyEmployees() {
    return `<div class="card empty-state">
      <h2>No employees yet</h2>
      <p>Add your employees first, then you can mark attendance.</p>
      <a class="btn btn-primary" href="#/employees">Add Employees</a>
    </div>`;
  }

  // ================= view: dashboard =================
  function renderDashboard(app) {
    const month = state.dashMonth;
    const emps = sortedEmployees();
    const t0 = today();
    const markedToday = emps.filter((e) => getEntry(e.id, t0)).length;

    const grand = { present: 0, absent: 0, half: 0, leave: 0, dd: 0, ot: 0, payable: 0 };
    const rows = emps.map((e) => {
      const t = monthTotals(e.id, month);
      for (const k in grand) grand[k] += t[k];
      return `<tr data-emp="${esc(e.id)}" tabindex="0" aria-label="Open ${esc(e.name)}">
        <td data-label="Name"><div class="name">${esc(e.name)}</div></td>
        <td data-label="Present">${t.present}</td>
        <td data-label="Absent">${t.absent}</td>
        <td data-label="Half Day">${t.half}</td>
        <td data-label="Leave">${t.leave}</td>
        <td data-label="OT (hrs)">${fmt(t.ot)}</td>
        <td data-label="Double Duty">${t.dd}</td>
        <td data-label="Payable Days" class="pay">${fmt(t.payable)}</td>
      </tr>`;
    });

    app.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Dashboard</h1>
          <div class="sub">${emps.length} employees · Today marked: ${markedToday} of ${emps.length}</div>
        </div>
        <a class="btn btn-primary" href="#/mark">Mark Attendance</a>
      </div>
      <div class="card">${monthChips(month, 'data-month')}</div>
      ${emps.length === 0 ? emptyEmployees() : `
      <div class="table-wrap">
        <table class="summary">
          <thead><tr>
            <th>Employee</th><th>Present</th><th>Absent</th><th>Half Day</th><th>Leave</th>
            <th>OT (hrs)</th><th>Double Duty</th><th>Payable Days</th>
          </tr></thead>
          <tbody>${rows.join('')}</tbody>
          <tfoot><tr>
            <td data-label="">Total (${emps.length} employees)</td>
            <td data-label="Present">${grand.present}</td>
            <td data-label="Absent">${grand.absent}</td>
            <td data-label="Half Day">${grand.half}</td>
            <td data-label="Leave">${grand.leave}</td>
            <td data-label="OT (hrs)">${fmt(grand.ot)}</td>
            <td data-label="Double Duty">${grand.dd}</td>
            <td data-label="Payable Days">${fmt(grand.payable)}</td>
          </tr></tfoot>
        </table>
      </div>
      <div class="payable-bar">
        <span class="label">Total Payable Days — ${esc(monthName(month))}</span>
        <span class="value" data-testid="grand-payable">${fmt(grand.payable)}</span>
        <span class="note">Present = 1 · Half Day = 0.5 · Double Duty = 2 (1 + 1 additional) · Absent = 0 · Leave = paid or unpaid as set for each employee · OT counted in hours</span>
      </div>
      <p class="muted small">Tap an employee to see their calendar and edit entries.</p>`}
    `;

    app.querySelectorAll('[data-month]').forEach((b) =>
      b.addEventListener('click', () => { state.dashMonth = b.dataset.month; render(); }));
    app.querySelectorAll('tr[data-emp]').forEach((tr) => {
      const go = () => { state.empMonth = month; location.hash = `#/employee/${tr.dataset.emp}`; };
      tr.addEventListener('click', go);
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    });
  }

  // ================= view: mark attendance (one date, all employees) =================
  function renderMark(app) {
    const { params } = parseRoute();
    const qd = params.get('date');
    if (qd && dateAllowed(qd)) state.markDate = qd;
    const date = state.markDate;
    const emps = sortedEmployees();
    const marked = emps.filter((e) => getEntry(e.id, date)).length;

    app.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Mark Attendance</h1>
          <div class="sub">${esc(longDate(date))} · Marked ${marked} of ${emps.length}</div>
        </div>
        <button class="btn btn-primary" data-act="mark-all" ${emps.length ? '' : 'disabled'}>Mark All</button>
      </div>
      <div class="card row date-bar">
        <button class="btn btn-icon" data-act="prev" aria-label="Previous day" ${addDays(date, -1) < minDate() ? 'disabled' : ''}>◀</button>
        <input class="input input-date" type="date" id="mark-date" value="${date}" min="${minDate()}" max="${maxDate()}" aria-label="Date">
        <button class="btn btn-icon" data-act="next" aria-label="Next day" ${addDays(date, 1) > maxDate() ? 'disabled' : ''}>▶</button>
        <button class="btn" data-act="today" ${date === today() ? 'disabled' : ''}>Today</button>
      </div>
      ${emps.length === 0 ? emptyEmployees() : `
      <p class="muted small">Tap a button to save instantly: P = Present, A = Absent, HD = Half Day, L = Leave, DD = Double Duty. Enter OT hours after choosing a status.</p>
      <div class="mark-list">${emps.map((e) => markRow(e, date)).join('')}</div>`}
    `;

    $('#mark-date', app).addEventListener('change', (e) => {
      const v = e.target.value;
      if (dateAllowed(v)) { state.markDate = v; history.replaceState(null, '', '#/mark'); render(); }
      else { toast(`Choose a date between ${longDate(minDate())} and today.`, true); e.target.value = date; }
    });
    app.querySelector('[data-act="prev"]').addEventListener('click', () => goMarkDate(addDays(date, -1)));
    app.querySelector('[data-act="next"]').addEventListener('click', () => goMarkDate(addDays(date, 1)));
    app.querySelector('[data-act="today"]').addEventListener('click', () => goMarkDate(today()));
    app.querySelector('[data-act="mark-all"]').addEventListener('click', () => markAllDialog(date));

    app.querySelectorAll('.mark-row').forEach((row) => {
      const empId = row.dataset.emp;
      row.querySelectorAll('.status-btn').forEach((b) =>
        b.addEventListener('click', () => {
          const cur = getEntry(empId, date);
          if (setEntry(empId, date, b.dataset.s, cur ? cur.ot : 0)) refreshMarkRow(row, empId, date);
        }));
      const ot = row.querySelector('.ot-input');
      ot.addEventListener('change', () => {
        const cur = getEntry(empId, date);
        if (!cur) return;
        const v = ot.value === '' ? 0 : Number(ot.value);
        if (!Number.isFinite(v) || v < 0 || v > 24) { toast('OT hours must be between 0 and 24.', true); ot.value = cur.ot || ''; return; }
        if (setEntry(empId, date, cur.s, v)) { toast(`OT saved: ${fmt(v)} hrs`); }
      });
      row.querySelector('[data-act="clear"]').addEventListener('click', async () => {
        const e = findEmployee(empId);
        const ok = await confirmBox({ title: 'Delete entry?', message: `Remove ${e.name}'s attendance for ${longDate(date)}?`, okText: 'Delete', danger: true });
        if (ok && deleteEntry(empId, date)) { refreshMarkRow(row, empId, date); toast('Entry deleted'); }
      });
    });
  }

  function goMarkDate(d) {
    if (!dateAllowed(d)) return;
    state.markDate = d;
    history.replaceState(null, '', '#/mark');
    render();
  }

  function markRow(e, date) {
    const cur = getEntry(e.id, date);
    return `<div class="mark-row ${cur ? 'marked' : 'unmarked'}" data-emp="${esc(e.id)}">
      <div class="who"><div class="name">${esc(e.name)}</div></div>
      <div class="ot-box">
        <label for="ot-${esc(e.id)}">OT hrs</label>
        <input class="input ot-input" id="ot-${esc(e.id)}" type="number" inputmode="decimal" min="0" max="24" step="0.5"
          value="${cur && cur.ot ? cur.ot : ''}" placeholder="0" ${cur ? '' : 'disabled title="Choose a status first"'}>
        <button class="btn btn-icon btn-danger" data-act="clear" aria-label="Delete entry for ${esc(e.name)}" ${cur ? '' : 'disabled'}>✕</button>
      </div>
      <div class="status-group" role="group" aria-label="Status for ${esc(e.name)}">
        ${STATUS_ORDER.map((s) => `<button class="status-btn ${s} ${cur && cur.s === s ? 'on' : ''}" data-s="${s}"
          aria-pressed="${!!(cur && cur.s === s)}" title="${STATUS[s].label}">${STATUS[s].short}</button>`).join('')}
      </div>
    </div>`;
  }

  /** Update one row and the header counter without re-rendering the page (keeps scroll position). */
  function refreshMarkRow(row, empId, date) {
    const cur = getEntry(empId, date);
    row.classList.toggle('marked', !!cur);
    row.classList.toggle('unmarked', !cur);
    row.querySelectorAll('.status-btn').forEach((b) => {
      const on = !!(cur && cur.s === b.dataset.s);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
    });
    const ot = row.querySelector('.ot-input');
    ot.disabled = !cur;
    ot.title = cur ? '' : 'Choose a status first';
    ot.value = cur && cur.ot ? cur.ot : '';
    row.querySelector('[data-act="clear"]').disabled = !cur;
    const emps = data.employees;
    const marked = emps.filter((e) => getEntry(e.id, date)).length;
    const sub = $('#app .page-head .sub');
    if (sub) sub.textContent = `${longDate(date)} · Marked ${marked} of ${emps.length}`;
  }

  function markAllDialog(date) {
    const emps = data.employees;
    const unmarked = emps.filter((e) => !getEntry(e.id, date)).length;
    let chosen = 'P';
    const card = openModal(`
      <h2 id="modal-title">Mark All</h2>
      <p class="sub">${esc(longDate(date))} · ${unmarked} of ${emps.length} not marked yet</p>
      <p style="margin:0 0 8px;font-weight:600">Mark everyone as:</p>
      <div class="status-group" role="group" aria-label="Status for everyone">
        ${STATUS_ORDER.map((s) => `<button class="status-btn big ${s} ${s === chosen ? 'on' : ''}" data-s="${s}" aria-pressed="${s === chosen}">${STATUS[s].label}</button>`).join('')}
      </div>
      <label class="row" style="margin-top:16px;gap:10px;cursor:pointer">
        <input type="checkbox" id="overwrite" style="width:22px;height:22px">
        <span>Also change employees who are already marked</span>
      </label>
      <div class="modal-actions">
        <button class="btn" data-close>Cancel</button>
        <button class="btn btn-primary" data-ok>Apply</button>
      </div>`);
    card.querySelectorAll('.status-btn').forEach((b) =>
      b.addEventListener('click', () => {
        chosen = b.dataset.s;
        card.querySelectorAll('.status-btn').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', x === b);
        });
      }));
    card.querySelector('[data-ok]').addEventListener('click', () => {
      const overwrite = card.querySelector('#overwrite').checked;
      if (!dateAllowed(date)) { toast('This date can no longer be changed.', true); return; }
      let n = 0;
      for (const e of data.employees) {
        const cur = getEntry(e.id, date);
        if (cur && !overwrite) continue;
        if (!data.attendance[e.id]) data.attendance[e.id] = {};
        data.attendance[e.id][date] = { s: chosen, ot: cur ? cur.ot : 0 };
        n++;
      }
      if (save()) {
        closeModal(true);
        render();
        toast(n ? `${n} employee${n === 1 ? '' : 's'} marked ${STATUS[chosen].label}` : 'Everyone was already marked');
      }
    });
  }

  // ================= view: employees =================
  function renderEmployees(app) {
    const emps = sortedEmployees();
    app.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Employees</h1>
          <div class="sub">${emps.length} employee${emps.length === 1 ? '' : 's'}</div>
        </div>
        <button class="btn btn-primary" data-act="add">+ Add Employee</button>
      </div>
      ${emps.length === 0 ? `<div class="card empty-state"><h2>No employees yet</h2><p>Tap “Add Employee” to add your first employee.</p></div>` : `
      <div class="emp-list">
        ${emps.map((e) => `
          <div class="emp-item" data-emp="${esc(e.id)}">
            <div class="avatar" aria-hidden="true">${esc(e.name.charAt(0).toUpperCase())}</div>
            <div class="info">
              <div class="name">${esc(e.name)}</div>
              ${e.mobile ? `<div class="meta">${esc(e.mobile)}</div>` : ''}
            </div>
            <a class="btn btn-sm" href="#/employee/${esc(e.id)}">Attendance</a>
            <button class="btn btn-sm" data-act="edit">Edit</button>
            <button class="btn btn-sm btn-danger" data-act="delete">Delete</button>
          </div>`).join('')}
      </div>`}
    `;
    app.querySelector('[data-act="add"]').addEventListener('click', () => employeeForm(null));
    app.querySelectorAll('.emp-item').forEach((item) => {
      const emp = findEmployee(item.dataset.emp);
      item.querySelector('[data-act="edit"]').addEventListener('click', () => employeeForm(emp));
      item.querySelector('[data-act="delete"]').addEventListener('click', () => deleteEmployee(emp));
    });
  }

  /** Add or edit an employee. forMonth: month whose salary settings are shown (default: this month). */
  function employeeForm(emp, forMonth) {
    const kept = keptMonths();
    const month = kept.includes(forMonth) ? forMonth : kept[0];
    const sal = emp ? getSalary(emp, month) : DEFAULT_SALARY;
    // The first time a salary is set it applies to every month. Later changes ask from which month.
    const salarySetBefore = !!emp && emp.salaries.some((x) => x.monthly > 0);
    const basisSel = sal.basis === 'month' ? 'month' : [30, 26].includes(sal.basis) ? String(sal.basis) : 'custom';
    const card = openModal(`
      <h2 id="modal-title">${emp ? 'Edit Employee' : 'Add Employee'}</h2>
      <p class="sub">${emp ? 'Update the details and tap Save.' : 'Only the name is required.'}</p>
      <form id="emp-form" novalidate>
        <label class="field"><span>Employee Name</span>
          <input class="input" name="name" maxlength="80" autocomplete="off" value="${esc(emp ? emp.name : '')}" autofocus></label>
        <label class="field"><span>Mobile Number <span class="muted">(optional)</span></span>
          <input class="input" name="mobile" type="tel" inputmode="tel" maxlength="20" autocomplete="off" value="${esc(emp ? emp.mobile : '')}"></label>

        <fieldset class="salary-fields">
          <legend>Salary settings</legend>
          <label class="field"><span>Monthly salary (₹)</span>
            <input class="input" name="monthly" type="number" inputmode="decimal" min="0" step="1" value="${sal.monthly || ''}" placeholder="e.g. 15000"></label>
          <label class="field"><span>Daily salary = monthly salary ÷</span>
            <select class="input" name="basis">
              <option value="month" ${basisSel === 'month' ? 'selected' : ''}>Days in the month (28–31)</option>
              <option value="30" ${basisSel === '30' ? 'selected' : ''}>30 days</option>
              <option value="26" ${basisSel === '26' ? 'selected' : ''}>26 days</option>
              <option value="custom" ${basisSel === 'custom' ? 'selected' : ''}>Custom number of days</option>
            </select></label>
          <label class="field" data-show="custom" ${basisSel === 'custom' ? '' : 'hidden'}><span>Custom days</span>
            <input class="input" name="basisCustom" type="number" inputmode="numeric" min="1" max="31" step="1" value="${basisSel === 'custom' ? sal.basis : ''}"></label>
          <p class="hint" id="daily-preview"></p>
          <p class="hint">Days without any mark are not paid. If weekly off days are included in the salary, choose 26 days.</p>
          <label class="field"><span>Extra duty payment per Double Duty day (₹)</span>
            <input class="input" name="extraRate" type="number" inputmode="decimal" min="0" step="0.01" value="${sal.extraRate ?? ''}" placeholder="Empty = same as daily salary"></label>
          <label class="field"><span>Overtime rate per hour (₹)</span>
            <input class="input" name="otRate" type="number" inputmode="decimal" min="0" step="0.01" value="${sal.otRate ?? ''}" placeholder="Empty = daily salary ÷ 8 hours"></label>
          <label class="field"><span>Leave</span>
            <select class="input" name="leaveMode">
              <option value="unpaid" ${sal.leaveMode === 'unpaid' ? 'selected' : ''}>Unpaid leave</option>
              <option value="paid" ${sal.leaveMode === 'paid' ? 'selected' : ''}>Paid leave (all leave days)</option>
              <option value="limit" ${sal.leaveMode === 'limit' ? 'selected' : ''}>Paid up to a number of days per month</option>
            </select></label>
          <label class="field" data-show="limit" ${sal.leaveMode === 'limit' ? '' : 'hidden'}><span>Paid leave days per month</span>
            <input class="input" name="leaveLimit" type="number" inputmode="numeric" min="0" max="31" step="1" value="${sal.leaveMode === 'limit' ? sal.leaveLimit : ''}"></label>
          ${salarySetBefore ? `<label class="field"><span>Use changed salary settings from</span>
            <select class="input" name="applyFrom">
              ${kept.map((m, i) => (i === kept.length - 1
                ? `<option value="" ${m === month ? 'selected' : ''}>All ${MONTHS_KEPT} months (from ${esc(monthName(m))})</option>`
                : `<option value="${m}" ${m === month ? 'selected' : ''}>${esc(monthName(m))} onwards</option>`)).join('')}
            </select></label>
          <p class="hint">Earlier months keep their old salary settings, so past salary reports do not change.</p>` : ''}
        </fieldset>

        <div class="error" id="form-error" hidden></div>
        <div class="modal-actions">
          <button type="button" class="btn" data-close>Cancel</button>
          <button type="submit" class="btn btn-primary">${emp ? 'Save' : 'Add Employee'}</button>
        </div>
      </form>`);
    const f = $('#emp-form', card);
    f.name.focus();
    const optNum = (v) => (String(v).trim() === '' ? null : Number(v));
    const readBasis = () => (f.basis.value === 'month' ? 'month' : f.basis.value === 'custom' ? optNum(f.basisCustom.value) : Number(f.basis.value));
    function preview() {
      card.querySelector('[data-show="custom"]').hidden = f.basis.value !== 'custom';
      card.querySelector('[data-show="limit"]').hidden = f.leaveMode.value !== 'limit';
      const monthly = optNum(f.monthly.value);
      const basis = readBasis();
      const el = $('#daily-preview', card);
      if (!monthly || !(basis === 'month' || basis >= 1)) { el.textContent = 'Daily salary is shown here after you enter the monthly salary.'; return; }
      const days = basis === 'month' ? daysInMonth(month) : basis;
      const daily = monthly / days;
      el.textContent = `Daily salary: ${money(daily)} (${money(monthly)} ÷ ${days} days${basis === 'month' ? ` in ${monthName(month)}` : ''}) · Auto OT rate: ${money(daily / OT_AUTO_HOURS)}/hr`;
    }
    f.addEventListener('input', preview);
    f.addEventListener('change', preview);
    preview();

    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const name = f.name.value.trim().replace(/\s+/g, ' ');
      const mobile = f.mobile.value.trim();
      const err = $('#form-error', card);
      const fail = (msg, field) => { err.textContent = msg; err.hidden = false; f[field].focus(); };
      if (!name) return fail('Please enter the employee name.', 'name');
      if (mobile && !/^\+?[0-9][0-9 -]{5,18}$/.test(mobile)) return fail('Mobile number should contain only digits.', 'mobile');

      const amountOk = (v) => v === null || (Number.isFinite(v) && v >= 0 && v <= MAX_AMOUNT);
      const monthly = optNum(f.monthly.value);
      if (!amountOk(monthly)) return fail('Monthly salary must be 0 or more.', 'monthly');
      const basis = readBasis();
      if (basis !== 'month' && !(Number.isInteger(basis) && basis >= 1 && basis <= 31)) return fail('Custom days must be a whole number from 1 to 31.', 'basisCustom');
      const extraRate = optNum(f.extraRate.value);
      if (!amountOk(extraRate)) return fail('Extra duty payment must be 0 or more.', 'extraRate');
      const otRate = optNum(f.otRate.value);
      if (!amountOk(otRate)) return fail('Overtime rate must be 0 or more.', 'otRate');
      const leaveMode = f.leaveMode.value;
      let leaveLimit = 0;
      if (leaveMode === 'limit') {
        leaveLimit = optNum(f.leaveLimit.value);
        if (!(Number.isInteger(leaveLimit) && leaveLimit >= 0 && leaveLimit <= 31)) return fail('Paid leave days must be a whole number from 0 to 31.', 'leaveLimit');
      }
      const salary = normSalary({ monthly: monthly || 0, basis, extraRate, otRate, leaveMode, leaveLimit });

      let message = emp ? 'Employee updated' : `${name} added`;
      if (emp) {
        const live = findEmployee(emp.id); // may have changed in another tab
        if (!live) return fail('This employee was deleted in another tab.', 'name');
        Object.assign(live, { name, mobile });
        if (!sameSalary(sal, salary)) {
          const from = salarySetBefore ? f.applyFrom.value : '';
          applySalary(live, from, salary);
          message = from ? `Salary updated from ${monthName(from)} onwards` : 'Salary updated for all months';
        }
      } else {
        data.employees.push({ id: newId(), name, mobile, salaries: [{ from: '', ...salary }] });
      }
      if (save()) {
        closeModal(true);
        render();
        toast(message);
      }
    });
  }

  async function deleteEmployee(emp) {
    const count = Object.keys(data.attendance[emp.id] || {}).length;
    const money_ = data.payments.filter((r) => r.emp === emp.id).length + data.adjustments.filter((r) => r.emp === emp.id).length;
    const ok = await confirmBox({
      title: `Delete ${emp.name}?`,
      message: `This removes the employee, all ${count} attendance entr${count === 1 ? 'y' : 'ies'} and ${money_} payment/salary record${money_ === 1 ? '' : 's'}. This cannot be undone.`,
      okText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    data.employees = data.employees.filter((e) => e.id !== emp.id);
    delete data.attendance[emp.id];
    data.payments = data.payments.filter((r) => r.emp !== emp.id);
    data.adjustments = data.adjustments.filter((r) => r.emp !== emp.id);
    if (save()) { render(); toast(`${emp.name} deleted`); }
  }

  // ================= view: one employee (calendar + totals) =================
  function renderEmployee(app, empId) {
    const emp = findEmployee(empId);
    const month = state.empMonth;
    const t = monthTotals(empId, month);
    const first = parseDate(`${month}-01`);
    const n = daysInMonth(month);
    const t0 = today();
    const tab = parseRoute().params.get('tab') === 'salary' ? 'salary' : 'attendance';

    let cells = WEEKDAYS.map((w) => `<div class="cal-head">${w}</div>`).join('');
    for (let i = 0; i < first.getDay(); i++) cells += `<div class="cal-day empty" aria-hidden="true"></div>`;
    for (let d = 1; d <= n; d++) {
      const date = `${month}-${pad(d)}`;
      const r = getEntry(empId, date);
      const allowed = dateAllowed(date);
      const label = `${longDate(date)}: ${r ? STATUS[r.s].label + (r.ot ? `, OT ${r.ot} hours` : '') : 'not marked'}`;
      cells += `<button class="cal-day ${r ? r.s : ''} ${date === t0 ? 'today' : ''}" data-date="${date}" ${allowed ? '' : 'disabled'} aria-label="${esc(label)}">
        <span class="num">${d}</span>
        ${r ? `<span class="tag ${r.s}">${STATUS[r.s].short}</span>` : ''}
        ${r && r.ot ? `<span class="tag ot">+${fmt(r.ot)}<wbr>h</span>` : ''}
      </button>`;
    }

    app.innerHTML = `
      <div class="page-head">
        <div>
          <a href="#/employees" class="small">← All employees</a>
          <h1 style="margin-top:4px">${esc(emp.name)}</h1>
          ${emp.mobile ? `<div class="sub">${esc(emp.mobile)}</div>` : ''}
        </div>
        <div class="head-actions">
          <button class="btn" data-act="record">Download Record</button>
          <button class="btn" data-act="edit">Edit Employee</button>
        </div>
      </div>
      <div class="tabs" role="tablist">
        <a role="tab" class="tab ${tab === 'attendance' ? 'active' : ''}" aria-selected="${tab === 'attendance'}" href="#/employee/${esc(emp.id)}">Attendance</a>
        <a role="tab" class="tab ${tab === 'salary' ? 'active' : ''}" aria-selected="${tab === 'salary'}" href="#/employee/${esc(emp.id)}?tab=salary">Salary &amp; Payments</a>
      </div>
      <div class="card">${monthChips(month, 'data-month')}</div>
      ${tab === 'salary' ? employeeSalaryHtml(emp, month) : `
      <div class="card">
        <div class="row" style="margin-bottom:12px">
          <h2>${esc(monthName(month))}</h2>
          <span class="spacer"></span>
          <span class="muted small">Tap a day to add, edit or delete</span>
        </div>
        <div class="calendar">${cells}</div>
        <div class="legend">
          ${STATUS_ORDER.map((s) => `<span><span class="tag ${s}">${STATUS[s].short}</span>${STATUS[s].label}</span>`).join('')}
          <span><span class="tag ot">+2h</span>Overtime hours</span>
        </div>
      </div>

      <h2 style="margin:4px 0 10px">Monthly Totals</h2>
      <div class="stats">
        <div class="stat p"><div class="label">Present</div><div class="value" data-total="present">${t.present}</div></div>
        <div class="stat a"><div class="label">Absent</div><div class="value" data-total="absent">${t.absent}</div></div>
        <div class="stat h"><div class="label">Half Day</div><div class="value" data-total="half">${t.half}</div></div>
        <div class="stat l"><div class="label">Leave</div><div class="value" data-total="leave">${t.leave}</div></div>
        <div class="stat dd"><div class="label">Double Duty</div><div class="value" data-total="dd">${t.dd}</div></div>
        <div class="stat ot"><div class="label">OT Hours</div><div class="value" data-total="ot">${fmt(t.ot)}</div></div>
      </div>
      <div class="payable-bar">
        <span class="label">Total Payable Days</span>
        <span class="value" data-total="payable">${fmt(t.payable)}</span>
        <span class="note">${t.present} Present + ${t.half} × 0.5 Half Day + ${t.dd} × 2 Double Duty + ${t.paidLeave} paid leave (${esc(leavePolicyText(getSalary(emp, month)))}) · OT: ${fmt(t.ot)} hrs (separate)</span>
      </div>`}
    `;

    app.querySelector('[data-act="edit"]').addEventListener('click', () => employeeForm(emp, month));
    app.querySelector('[data-act="record"]').addEventListener('click', () => {
      state.dlEmp = emp.id;
      state.dlMonth = month;
      location.hash = '#/backup';
    });
    app.querySelectorAll('[data-month]').forEach((b) =>
      b.addEventListener('click', () => { state.empMonth = b.dataset.month; render(); }));
    app.querySelectorAll('.cal-day[data-date]').forEach((b) =>
      b.addEventListener('click', () => entryDialog(emp, b.dataset.date)));
    if (tab === 'salary') bindEmployeeSalary(app, emp, month);
  }

  /** Add / edit / delete one attendance entry. */
  function entryDialog(emp, date) {
    if (!dateAllowed(date)) return;
    const cur = getEntry(emp.id, date);
    let chosen = cur ? cur.s : null;
    const card = openModal(`
      <h2 id="modal-title">${esc(emp.name)}</h2>
      <p class="sub">${esc(longDate(date))} · ${cur ? 'Edit entry' : 'New entry'}</p>
      <div class="status-group" role="group" aria-label="Status">
        ${STATUS_ORDER.map((s) => `<button class="status-btn big ${s} ${s === chosen ? 'on' : ''}" data-s="${s}" aria-pressed="${s === chosen}">${STATUS[s].label}</button>`).join('')}
      </div>
      <label class="field" style="margin-top:16px"><span>Overtime (OT) hours</span>
        <input class="input" id="entry-ot" type="number" inputmode="decimal" min="0" max="24" step="0.5" value="${cur && cur.ot ? cur.ot : ''}" placeholder="0"></label>
      <div class="error" id="entry-error" hidden></div>
      <div class="modal-actions">
        ${cur ? '<button class="btn btn-danger" data-act="delete">Delete</button>' : ''}
        <button class="btn" data-close>Cancel</button>
        <button class="btn btn-primary" data-ok>Save</button>
      </div>`);
    const err = $('#entry-error', card);
    card.querySelectorAll('.status-btn').forEach((b) =>
      b.addEventListener('click', () => {
        chosen = b.dataset.s;
        err.hidden = true;
        card.querySelectorAll('.status-btn').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', x === b);
        });
      }));
    card.querySelector('[data-ok]').addEventListener('click', () => {
      const raw = $('#entry-ot', card).value;
      const ot = raw === '' ? 0 : Number(raw);
      if (!chosen) { err.textContent = 'Please choose Present, Absent, Half Day, Leave or Double Duty.'; err.hidden = false; return; }
      if (!Number.isFinite(ot) || ot < 0 || ot > 24) { err.textContent = 'OT hours must be between 0 and 24.'; err.hidden = false; return; }
      if (setEntry(emp.id, date, chosen, ot)) { closeModal(true); render(); toast('Attendance saved'); }
    });
    const del = card.querySelector('[data-act="delete"]');
    if (del) {
      del.addEventListener('click', () => {
        closeModal(false);
        confirmBox({ title: 'Delete entry?', message: `Remove ${emp.name}'s attendance for ${longDate(date)}?`, okText: 'Delete', danger: true })
          .then((ok) => { if (ok && deleteEntry(emp.id, date)) { render(); toast('Entry deleted'); } });
      });
    }
  }

  // ================= salary: employee tab =================
  const TYPE_LABEL = { ...PAYMENT_TYPES, ...ADJUST_TYPES };
  const listOf = (type) => (PAYMENT_TYPES[type] ? 'payments' : 'adjustments');

  const signOf = (type) => (type === 'addition' ? '+' : type === 'deduction' ? '−' : '');
  function recordLine(r) {
    const sign = signOf(r.type);
    return `<li class="rec" data-rec="${esc(r.id)}" data-list="${listOf(r.type)}">
      <div class="rec-main">
        <span class="tag-type ${r.type}">${esc(TYPE_LABEL[r.type])}</span>
        <span class="rec-date">${esc(longDate(r.date))}</span>
        ${r.remarks ? `<div class="rec-remarks">${esc(r.remarks)}</div>` : ''}
      </div>
      <span class="rec-amt ${r.type}">${sign ? sign + ' ' : ''}${money(r.amount)}</span>
      <button class="btn btn-sm btn-danger" data-act="del-rec" aria-label="Delete ${esc(TYPE_LABEL[r.type])} of ${money(r.amount)} on ${esc(longDate(r.date))}">Delete</button>
    </li>`;
  }

  function recordList(title, items, totalText, emptyText) {
    return `<div class="card">
      <div class="row" style="margin-bottom:8px"><h2>${title}</h2><span class="spacer"></span>
        <strong>${totalText}</strong></div>
      ${items.length ? `<ul class="rec-list">${items.map(recordLine).join('')}</ul>` : `<p class="muted" style="margin:0">${emptyText}</p>`}
    </div>`;
  }

  function employeeSalaryHtml(emp, month) {
    const s = getSalary(emp, month);
    const c = salaryCalc(emp, month);
    const t = c.t;
    const formula = `${money(s.monthly)} ÷ ${c.divisor}`;
    const nextChange = emp.salaries.find((x) => x.from > month);
    const settingsNote = s.from
      ? `Salary settings in use from ${monthName(s.from)}`
      : nextChange
        ? `Earlier salary settings (changed from ${monthName(nextChange.from)})`
        : '';
    const line = (label, detail, amount, cls = '') =>
      `<tr class="${cls}"><td>${label}${detail ? `<div class="detail">${detail}</div>` : ''}</td><td class="amt">${amount}</td></tr>`;
    const section = (label) => `<tr class="section"><td colspan="2">${label}</td></tr>`;
    const items = (list, label, sign) =>
      list.length
        ? list.map((r) => line(label, `${esc(longDate(r.date))}${r.remarks ? ' · ' + esc(r.remarks) : ''}`, `${sign} ${money(r.amount)}`)).join('')
        : line(label, 'None', `${sign} ${money(0)}`);

    const balances = keptMonths().map((m) => ({ m, c: salaryCalc(emp, m) }));
    const balTotal = round2(balances.reduce((n, b) => n + b.c.remaining, 0));

    return `
      ${s.monthly > 0 ? '' : `<div class="card notice">
        <strong>Monthly salary is not set for ${esc(emp.name)}.</strong>
        <p class="muted" style="margin:6px 0 12px">Set the salary to calculate pay. Payments can still be recorded.</p>
        <button class="btn btn-primary" data-act="salary-settings">Set Salary</button>
      </div>`}

      <div class="stats money">
        <div class="stat"><div class="label">Final Salary</div><div class="value" data-sal="final">${money(c.final)}</div></div>
        <div class="stat"><div class="label">Already Paid</div><div class="value" data-sal="paid">${money(c.paid)}</div></div>
        <div class="stat ${c.remaining < 0 ? 'a' : 'dd'}"><div class="label">${c.remaining < 0 ? 'Overpaid' : 'Remaining Balance'}</div>
          <div class="value" data-sal="remaining">${money(Math.abs(c.remaining))}</div></div>
      </div>

      <div class="action-grid">
        <button class="btn btn-primary" data-new="salary">+ Salary Payment</button>
        <button class="btn" data-new="advance">+ Advance</button>
        <button class="btn" data-new="addition">+ Additional Payment</button>
        <button class="btn btn-danger" data-new="deduction">+ Deduction</button>
      </div>

      <div class="card">
        <div class="row" style="margin-bottom:8px">
          <h2>Salary Report — ${esc(monthName(month))}</h2><span class="spacer"></span>
          <button class="btn btn-sm" data-act="salary-settings">Salary Settings</button>
        </div>
        <table class="calc">
          <tbody>
            ${line('Monthly salary', esc(settingsNote), money(s.monthly))}
            ${line('Daily salary', `${formula} (${esc(basisText(s, month))})`, money(c.daily))}
            ${section('Days counted for pay')}
            ${line('Present', `${t.present} × 1`, daysText(t.present))}
            ${line('Half Day', `${t.half} × 0.5`, daysText(t.half * 0.5))}
            ${line('Double Duty — normal day', `${t.dd} × 1 (the extra day is paid below)`, daysText(t.dd))}
            ${line('Leave', `${t.leave} leave: ${t.paidLeave} paid, ${t.unpaidLeave} unpaid (setting: ${esc(leavePolicyText(s))})`, daysText(t.paidLeave))}
            ${line('Absent', `${t.absent} × 0`, '0 days')}
            ${line('<strong>Days pay</strong>', `${daysText(c.baseDays)} × ${formula}`, money(c.daysPay), 'subtotal')}
            ${section('Extra earnings')}
            ${line('Extra duty (Double Duty extra day)', s.extraRate != null ? `${t.dd} × ${money(s.extraRate)} (set rate)` : `${t.dd} × daily salary (${formula})`, `+ ${money(c.extraPay)}`)}
            ${line('Overtime', s.otRate != null ? `${fmt(t.ot)} hrs × ${money(s.otRate)}/hr (set rate)` : `${fmt(t.ot)} hrs × ${formula} ÷ ${OT_AUTO_HOURS} hrs (≈ ${money(c.otRate)}/hr)`, `+ ${money(c.otPay)}`)}
            ${items(c.additions, 'Additional payment', '+')}
            ${line('<strong>Gross earnings</strong>', 'Days pay + extra duty + overtime + additional payments', money(c.gross), 'subtotal')}
            ${section('Less')}
            ${items(c.advancesList, 'Advance', '−')}
            ${items(c.deductionsList, 'Deduction', '−')}
            ${line('<strong>Final salary</strong>', 'Gross earnings − advance − deductions', money(c.final), 'total')}
            ${items(c.salaryPayments, 'Salary paid', '−')}
            ${line(`<strong>${c.remaining < 0 ? 'Overpaid' : 'Remaining balance'}</strong>`, 'Final salary − salary payments (advance is already counted above, not again)', money(Math.abs(c.remaining)), 'total big')}
          </tbody>
        </table>
        <p class="muted small" style="margin:10px 0 0"><strong>Total payable days: ${fmt(t.payable)}</strong> — counted as Present = 1, Half Day = 0.5, Double Duty = 2, paid leave = 1, Absent = 0.</p>
      </div>

      ${recordList('Payment History', c.salaryPayments, `Paid ${money(c.paid)}`, 'No salary payments for this month yet.')}
      ${recordList('Advance History', c.advancesList, `Advance ${money(c.advance)}`, 'No advance taken this month.')}
      ${recordList('Additional Payments &amp; Deductions', c.adjustments, `+ ${money(c.addTotal)} / − ${money(c.deductions)}`, 'None for this month.')}

      <div class="card">
        <h2 style="margin-bottom:8px">Balance — last ${MONTHS_KEPT} months</h2>
        <table class="calc">
          <tbody>
            ${balances.map((b) => line(esc(monthName(b.m)), `Final ${money(b.c.final)} · Paid ${money(b.c.paid)}`, money(b.c.remaining))).join('')}
            ${line('<strong>Total remaining</strong>', '', money(balTotal), 'total')}
          </tbody>
        </table>
      </div>`;
  }

  function bindEmployeeSalary(app, emp, month) {
    app.querySelectorAll('[data-new]').forEach((b) =>
      b.addEventListener('click', () => recordDialog(emp, b.dataset.new, month)));
    app.querySelectorAll('[data-act="salary-settings"]').forEach((b) => b.addEventListener('click', () => employeeForm(emp, month)));
    app.querySelectorAll('[data-act="del-rec"]').forEach((b) => {
      const li = b.closest('.rec');
      b.addEventListener('click', () => deleteRecord(li.dataset.list, li.dataset.rec));
    });
  }

  /** Add a salary payment, advance, additional payment or deduction. */
  function recordDialog(emp, type, month, prefill) {
    const v = prefill || { amount: '', date: today(), month, remarks: '' };
    const isPayment = !!PAYMENT_TYPES[type];
    const help = {
      salary: 'Money paid to the employee from this month’s salary. Part payments are fine — record each one.',
      advance: 'Money given in advance. It is subtracted from this month’s final salary.',
      addition: 'Bonus, allowance or any other extra amount added to the salary.',
      deduction: 'Fine, damage, or any other amount taken off the salary.',
    }[type];
    const card = openModal(`
      <h2 id="modal-title">${esc(TYPE_LABEL[type])}</h2>
      <p class="sub">${esc(emp.name)} · <span id="rec-balance"></span></p>
      <form id="rec-form" novalidate>
        <label class="field"><span>Amount (₹)</span>
          <input class="input" name="amount" type="number" inputmode="decimal" min="0" step="0.01" value="${esc(v.amount)}" autofocus></label>
        <label class="field"><span>${isPayment ? 'Payment date' : 'Date'}</span>
          <input class="input" name="date" type="date" min="${minDate()}" max="${maxDate()}" value="${esc(v.date)}"></label>
        <label class="field"><span>For salary month</span>
          <select class="input" name="month">${keptMonths().map((m) => `<option value="${m}" ${m === v.month ? 'selected' : ''}>${esc(monthName(m))}</option>`).join('')}</select></label>
        <label class="field"><span>Remarks <span class="muted">(optional)</span></span>
          <input class="input" name="remarks" maxlength="200" autocomplete="off" value="${esc(v.remarks)}" placeholder="${type === 'deduction' ? 'e.g. Fine' : type === 'addition' ? 'e.g. Festival bonus' : 'e.g. Cash / UPI'}"></label>
        <p class="hint">${esc(help)}</p>
        <div class="error" id="rec-error" hidden></div>
        <div class="modal-actions">
          <button type="button" class="btn" data-close>Cancel</button>
          <button type="submit" class="btn btn-primary">Save</button>
        </div>
      </form>`);
    const f = $('#rec-form', card);
    f.amount.focus();
    const showBalance = () => {
      const c = salaryCalc(emp, f.month.value);
      $('#rec-balance', card).textContent = `${monthName(f.month.value)} remaining: ${money(c.remaining)}`;
    };
    f.month.addEventListener('change', showBalance);
    showBalance();

    let busy = false;
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (busy) return; // ignore double taps
      const err = $('#rec-error', card);
      const fail = (msg, field) => { err.textContent = msg; err.hidden = false; f[field].focus(); };
      const vals = { amount: f.amount.value.trim(), date: f.date.value, month: f.month.value, remarks: f.remarks.value.trim().slice(0, 200) };
      const amount = round2(Number(vals.amount));
      if (vals.amount === '' || !Number.isFinite(amount) || amount <= 0) return fail('Please enter an amount greater than 0.', 'amount');
      if (amount > MAX_AMOUNT) return fail('This amount is too large.', 'amount');
      if (!dateAllowed(vals.date)) return fail(`Choose a date between ${longDate(minDate())} and today.`, 'date');
      if (!keptMonths().includes(vals.month)) return fail('Choose a salary month.', 'month');
      busy = true;

      const listName = listOf(type);
      const page = location.hash;
      const reopen = () => { if (location.hash === page) recordDialog(emp, type, month, vals); };
      // Same person, date and amount = probably the same money. For payments this also catches
      // cash entered once as an advance and again as salary, or under two different months.
      const dup = data[listName].find((r) =>
        r.emp === emp.id && r.date === vals.date && r.amount === amount && (isPayment || (r.type === type && r.month === vals.month)));
      if (dup) {
        closeModal(false);
        const again = await confirmBox({
          title: 'Possible duplicate',
          message: `${TYPE_LABEL[dup.type]} of ${money(dup.amount)} on ${longDate(dup.date)} for ${monthName(dup.month)} is already recorded for ${emp.name}. Add this ${TYPE_LABEL[type].toLowerCase()} only if it is separate money.`,
          okText: 'Add anyway',
          danger: true,
        });
        if (!again) return reopen();
      }
      const before = salaryCalc(emp, vals.month);
      if (type === 'salary' && amount > before.remaining) {
        closeModal(false);
        const over = await confirmBox({
          title: 'More than the balance',
          message: `${money(amount)} is more than the remaining balance of ${money(before.remaining)} for ${monthName(vals.month)}. Record it anyway?`,
          okText: 'Record anyway',
          danger: true,
        });
        if (!over) return reopen();
      }
      // The data may have been refreshed while a question was open, so check again before saving.
      if (!findEmployee(emp.id) || !keptMonths().includes(vals.month)) {
        closeModal(false);
        toast('Not saved: this employee or month is no longer available.', true);
        return;
      }
      const rec = { id: newId(), emp: emp.id, month: vals.month, date: vals.date, type, amount, remarks: vals.remarks, at: Date.now() };
      data[listName].push(rec);
      if (!save()) { busy = false; return; }
      closeModal(true);
      state.empMonth = vals.month;
      render();
      toast(`${TYPE_LABEL[type]} of ${money(amount)} saved`);
    });
  }

  async function deleteRecord(listName, id) {
    const r = data[listName].find((x) => x.id === id);
    if (!r) return;
    const emp = findEmployee(r.emp);
    const ok = await confirmBox({
      title: `Delete ${TYPE_LABEL[r.type].toLowerCase()}?`,
      message: `${TYPE_LABEL[r.type]} of ${money(r.amount)} on ${longDate(r.date)}${emp ? ` for ${emp.name}` : ''} will be removed and the balance recalculated.`,
      okText: 'Delete',
      danger: true,
    });
    if (!ok) return;
    data[listName] = data[listName].filter((x) => x.id !== id);
    if (save()) { render(); toast('Record deleted'); }
  }

  // ================= view: salary dashboard =================
  function renderSalary(app) {
    const month = state.salMonth;
    const emps = sortedEmployees();
    const keys = ['present', 'absent', 'half', 'leave', 'dd', 'ot'];
    const money_ = ['monthly', 'extraEarnings', 'advance', 'deductions', 'final', 'paid', 'remaining'];
    const g = Object.fromEntries([...keys, ...money_].map((k) => [k, 0]));
    const rows = emps.map((e) => {
      const c = salaryCalc(e, month);
      const monthly = getSalary(e, month).monthly;
      for (const k of keys) g[k] += c.t[k];
      g.monthly += monthly;
      for (const k of money_.slice(1)) g[k] += c[k];
      return `<tr data-emp="${esc(e.id)}" tabindex="0" aria-label="Open salary of ${esc(e.name)}">
        <td data-label="Name"><div class="name">${esc(e.name)}</div></td>
        <td data-label="Monthly Salary">${monthly > 0 ? money(monthly) : '<span class="muted">Not set</span>'}</td>
        <td data-label="Present">${c.t.present}</td>
        <td data-label="Absent">${c.t.absent}</td>
        <td data-label="Half Day">${c.t.half}</td>
        <td data-label="Leave">${c.t.leave}</td>
        <td data-label="Double Duty">${c.t.dd}</td>
        <td data-label="OT Hours">${fmt(c.t.ot)}</td>
        <td data-label="Extra Earnings">${money(c.extraEarnings)}</td>
        <td data-label="Advance Taken">${money(c.advance)}</td>
        <td data-label="Total Deductions">${money(c.deductions)}</td>
        <td data-label="Final Salary" class="pay">${money(c.final)}</td>
        <td data-label="Already Paid">${money(c.paid)}</td>
        <td data-label="Remaining Balance" class="pay ${c.remaining < 0 ? 'neg' : ''}">${money(c.remaining)}</td>
      </tr>`;
    });
    for (const k of [...keys, ...money_]) g[k] = round2(g[k]);

    const kept = keptMonths();
    const oldest = kept[kept.length - 1];
    const unpaidOldest = emps.filter((e) => salaryCalc(e, oldest).remaining > 0).length;

    app.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Salary</h1>
          <div class="sub">${esc(monthName(month))} · ${emps.length} employees</div>
        </div>
      </div>
      <div class="card">${monthChips(month, 'data-month')}</div>
      ${emps.length === 0 ? emptyEmployees() : `
      <div class="stats money">
        <div class="stat"><div class="label">Total Final Salary</div><div class="value" data-grand="final">${money(g.final)}</div></div>
        <div class="stat"><div class="label">Already Paid</div><div class="value" data-grand="paid">${money(g.paid)}</div></div>
        <div class="stat dd"><div class="label">Remaining Balance</div><div class="value" data-grand="remaining">${money(g.remaining)}</div></div>
      </div>
      ${unpaidOldest > 0 ? `<div class="card notice"><strong>${unpaidOldest === 1 ? '1 employee still has' : `${unpaidOldest} employees still have`} a remaining balance for ${esc(monthName(oldest))}.</strong>
        That month is removed automatically when ${esc(monthName(addMonths(kept[0], 1)))} starts, so please record any payments before then.</div>` : ''}
      <div class="table-wrap table-scroll">
        <table class="summary salary-table">
          <thead><tr>
            <th>Employee</th><th>Monthly Salary</th><th>Present</th><th>Absent</th><th>Half Day</th><th>Leave</th>
            <th>Double Duty</th><th>OT Hours</th><th>Extra Earnings</th><th>Advance Taken</th><th>Total Deductions</th>
            <th>Final Salary</th><th>Already Paid</th><th>Remaining Balance</th>
          </tr></thead>
          <tbody>${rows.join('')}</tbody>
          <tfoot><tr>
            <td data-label="">Total</td>
            <td data-label="Monthly Salary">${money(g.monthly)}</td>
            <td data-label="Present">${g.present}</td>
            <td data-label="Absent">${g.absent}</td>
            <td data-label="Half Day">${g.half}</td>
            <td data-label="Leave">${g.leave}</td>
            <td data-label="Double Duty">${g.dd}</td>
            <td data-label="OT Hours">${fmt(g.ot)}</td>
            <td data-label="Extra Earnings">${money(g.extraEarnings)}</td>
            <td data-label="Advance Taken">${money(g.advance)}</td>
            <td data-label="Total Deductions">${money(g.deductions)}</td>
            <td data-label="Final Salary">${money(g.final)}</td>
            <td data-label="Already Paid">${money(g.paid)}</td>
            <td data-label="Remaining Balance">${money(g.remaining)}</td>
          </tr></tfoot>
        </table>
      </div>
      <p class="muted small">Extra Earnings = extra duty pay + overtime pay + additional payments. Final Salary = days pay + extra earnings − advance − deductions. Remaining = Final Salary − Already Paid (salary payments; the advance is not counted twice). Tap an employee for the full calculation and to record payments.</p>`}
    `;
    app.querySelectorAll('[data-month]').forEach((b) =>
      b.addEventListener('click', () => { state.salMonth = b.dataset.month; render(); }));
    app.querySelectorAll('tr[data-emp]').forEach((tr) => {
      const go = () => { state.empMonth = month; location.hash = `#/employee/${tr.dataset.emp}?tab=salary`; };
      tr.addEventListener('click', go);
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
    });
  }

  // ================= view: backup =================
  function renderBackup(app) {
    const entries = Object.values(data.attendance).reduce((n, d) => n + Object.keys(d).length, 0);
    app.innerHTML = `
      <div class="page-head">
        <div>
          <h1>Download &amp; Backup</h1>
          <div class="sub">${data.employees.length} employees · ${entries} attendance entries · ${data.payments.length} payments/advances · ${data.adjustments.length} additional payments/deductions saved in this browser</div>
        </div>
      </div>
      ${data.employees.length === 0 ? '' : `<div class="card">
        <h2>Download record</h2>
        <p class="muted">Choose an employee and a month. The file shows the attendance, salary and payments, ready to send.</p>
        <div class="dl-fields">
          <label class="field"><span>Employee</span>
            <select class="input" id="dl-emp">
              <option value="">All employees</option>
              ${sortedEmployees().map((e) => `<option value="${esc(e.id)}" ${e.id === state.dlEmp ? 'selected' : ''}>${esc(e.name)}${e.mobile ? ` · ${esc(e.mobile)}` : ''}</option>`).join('')}
            </select></label>
          <label class="field"><span>Month</span>
            <select class="input" id="dl-month">
              ${keptMonths().map((m) => `<option value="${m}" ${m === state.dlMonth ? 'selected' : ''}>${esc(monthName(m))}</option>`).join('')}
            </select></label>
        </div>
        <div class="dl-actions">
          <button class="btn btn-primary" data-act="photo" ${state.dlEmp ? '' : 'hidden'}>Download Photo (table)</button>
          <button class="btn ${state.dlEmp ? '' : 'btn-primary'}" data-act="csv">Download CSV (Excel / Sheets)</button>
        </div>
      </div>`}
      <div class="card">
        <h2>Full backup</h2>
        <p class="muted">This file is only for putting your data back into this website, for example on a new phone. It is not for reading or sending. Keep it safe — data is stored only in this browser, so clearing browser data or changing phone/computer will lose it.</p>
        <button class="btn" data-act="export">Download Backup</button>
      </div>
      <div class="card">
        <h2>Import backup</h2>
        <p class="muted">Restore from a backup file. This <strong>replaces</strong> all current employees, salaries, attendance and payments in this browser. Records older than the latest ${MONTHS_KEPT} months are not kept.</p>
        <input type="file" id="import-file" accept=".json,application/json" hidden>
        <button class="btn" data-act="import">Choose Backup File</button>
      </div>
    `;
    if (data.employees.length) {
      $('#dl-emp', app).addEventListener('change', (e) => { state.dlEmp = e.target.value; render(); $('#dl-emp').focus(); });
      $('#dl-month', app).addEventListener('change', (e) => { state.dlMonth = e.target.value; });
      app.querySelector('[data-act="csv"]').addEventListener('click', downloadCsv);
      app.querySelector('[data-act="photo"]').addEventListener('click', downloadPhoto);
    }
    app.querySelector('[data-act="export"]').addEventListener('click', exportBackup);
    const file = $('#import-file', app);
    app.querySelector('[data-act="import"]').addEventListener('click', () => file.click());
    file.addEventListener('change', () => {
      const f = file.files[0];
      file.value = '';
      if (f) importBackup(f);
    });
  }

  function saveFile(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportBackup() {
    saveFile(new Blob([JSON.stringify({ app: 'attendance', exported_at: new Date().toISOString(), ...data }, null, 2)], { type: 'application/json' }), `attendance-backup-${today()}.json`);
    toast('Backup downloaded');
  }

  // ================= download record (CSV / photo) =================
  const fileName = (name, month, ext) =>
    `${name.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'employee'}-${monthName(month).replace(' ', '-')}.${ext}`;

  /** Days of the month up to today. */
  function recordDays(month) {
    const out = [];
    for (let d = 1; d <= daysInMonth(month); d++) {
      const date = `${month}-${pad(d)}`;
      if (date <= today()) out.push(date);
    }
    return out;
  }

  /** Everything about one employee for one month. Amounts are signed, so the salary column adds up. */
  function personRecord(emp, month) {
    const s = getSalary(emp, month);
    const c = salaryCalc(emp, month);
    const t = c.t;
    const formula = `${money(s.monthly)} ÷ ${c.divisor}`;
    const items = (list, label, sign) =>
      list.map((r) => ({ label, detail: longDate(r.date) + (r.remarks ? ` · ${r.remarks}` : ''), amount: sign * r.amount }));
    return {
      totals: [
        ['Present', t.present], ['Absent', t.absent], ['Half Day', t.half], ['Leave', t.leave],
        ['Double Duty', t.dd], ['OT Hours', round2(t.ot)], ['Payable Days', round2(t.payable)],
      ],
      salary: [
        { label: 'Monthly salary', detail: s.monthly > 0 ? '' : 'Not set', amount: s.monthly, info: true },
        { label: 'Days pay', detail: `${daysText(c.baseDays)} × ${formula}`, amount: c.daysPay },
        { label: 'Extra duty (Double Duty)', detail: s.extraRate != null ? `${t.dd} × ${money(s.extraRate)}` : `${t.dd} × ${formula}`, amount: c.extraPay },
        { label: 'Overtime', detail: s.otRate != null ? `${fmt(t.ot)} hrs × ${money(s.otRate)}` : `${fmt(t.ot)} hrs × ${formula} ÷ ${OT_AUTO_HOURS} hrs`, amount: c.otPay },
        ...items(c.additions, 'Additional payment', 1),
        ...items(c.advancesList, 'Advance', -1),
        ...items(c.deductionsList, 'Deduction', -1),
        { label: 'Final salary', detail: '', amount: c.final, total: true },
        ...items(c.salaryPayments, 'Salary paid', -1),
        { label: c.remaining < 0 ? 'Overpaid' : 'Remaining balance', detail: '', amount: c.remaining, total: true },
      ],
      days: recordDays(month).map((date) => {
        const r = getEntry(emp.id, date);
        return { date, s: r ? r.s : '', status: r ? STATUS[r.s].label : 'Not marked', ot: r ? r.ot : 0 };
      }),
    };
  }

  /** CSV text. The first character lets Excel read ₹ and Hindi names; text that looks like a formula is made harmless. */
  function csvText(rows) {
    const cell = (v) => {
      if (typeof v === 'number') return String(v);
      let x = String(v ?? '');
      if (/^\s*[=+\-@]/.test(x)) x = `'${x}`;
      return /[",\r\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
    };
    return '\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
  }

  function personCsv(emp, month) {
    const r = personRecord(emp, month);
    return csvText([
      ['Employee', emp.name], ...(emp.mobile ? [['Mobile', emp.mobile]] : []), ['Month', monthName(month)], [],
      ['Attendance total', 'Count'], ...r.totals, [],
      ['Salary', 'Details', 'Amount (Rs)'], ...r.salary.map((x) => [x.label, x.detail, x.amount]), [],
      ['Date', 'Attendance', 'OT Hours'], ...r.days.map((d) => [longDate(d.date), d.status, d.ot]),
    ]);
  }

  function allCsv(month) {
    const days = recordDays(month);
    const head = ['Employee', 'Mobile', 'Monthly Salary', 'Present', 'Absent', 'Half Day', 'Leave', 'Double Duty', 'OT Hours', 'Payable Days',
      'Extra Earnings', 'Advance Taken', 'Total Deductions', 'Final Salary', 'Already Paid', 'Remaining Balance'];
    const rows = sortedEmployees().map((e) => {
      const c = salaryCalc(e, month);
      const t = c.t;
      return [e.name, e.mobile, getSalary(e, month).monthly, t.present, t.absent, t.half, t.leave, t.dd, round2(t.ot), round2(t.payable),
        c.extraEarnings, c.advance, c.deductions, c.final, c.paid, c.remaining,
        ...days.map((date) => {
          const r = getEntry(e.id, date);
          return r ? STATUS[r.s].label + (r.ot ? ` + ${fmt(r.ot)}h OT` : '') : '';
        })];
    });
    const total = head.map((h, i) => (i === 0 ? 'Total' : i === 1 ? '' : round2(rows.reduce((n, r) => n + r[i], 0))));
    const short = monthName(month).slice(0, 3);
    return csvText([[...head, ...days.map((d) => `${Number(d.slice(8))} ${short}`)], ...rows, total]);
  }

  function downloadCsv() {
    const emp = findEmployee(state.dlEmp);
    const month = state.dlMonth;
    const text = emp ? personCsv(emp, month) : allCsv(month);
    saveFile(new Blob([text], { type: 'text/csv;charset=utf-8' }), fileName(emp ? emp.name : 'All employees', month, 'csv'));
    toast('CSV downloaded');
  }

  /** Draw one employee's record as a picture that opens on any phone. */
  function recordCanvas(emp, month) {
    const r = personRecord(emp, month);
    const W = 1080, M = 36, IN = W - 2 * M;
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d');
    const css = getComputedStyle(document.documentElement);
    const color = (n) => css.getPropertyValue(n).trim();
    const font = (size, weight = 400) => { g.font = `${weight} ${size}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif`; };
    const wrap = (text, width) => {
      const lines = [''];
      const add = (piece) => {
        const next = lines[lines.length - 1] + piece;
        if (g.measureText(next).width <= width || !lines[lines.length - 1]) lines[lines.length - 1] = next;
        else lines.push(piece.trimStart());
      };
      for (const word of String(text).split(/(?=\s)/)) {
        if (g.measureText(word).width <= width) add(word);
        else for (const ch of word) add(ch); // one very long word
      }
      return lines;
    };
    const draw = (paint) => {
      const box = (x, y, w, h, fill) => { if (paint) { g.fillStyle = fill; g.fillRect(x, y, w, h); } };
      const text = (v, x, y, fill, align = 'left') => { if (paint) { g.fillStyle = fill; g.textAlign = align; g.fillText(v, x, y); } };
      g.textBaseline = 'middle';
      let y = 0;
      font(46, 700);
      const names = wrap(emp.name, IN);
      const headH = names.length * 56 + 92;
      box(0, 0, W, headH, color('--blue'));
      names.forEach((n, i) => text(n, M, 52 + i * 56, '#fff'));
      font(30);
      text(`Attendance & Salary · ${monthName(month)}${emp.mobile ? ` · ${emp.mobile}` : ''}`, M, headH - 40, '#fff');
      y = headH + 24;

      // attendance totals
      const cw = IN / r.totals.length;
      r.totals.forEach(([label, n], i) => {
        box(M + i * cw + 3, y, cw - 6, 104, color('--blue-light'));
        font(36, 700); text(String(n), M + (i + .5) * cw, y + 38, color('--blue-dark'), 'center');
        font(20, 600); text(label, M + (i + .5) * cw, y + 80, color('--muted'), 'center');
      });
      y += 104 + 30;

      // salary
      font(30, 700); text('Salary', M, y + 18, color('--blue-dark')); y += 44;
      for (const x of r.salary) {
        font(26);
        const detail = x.detail ? wrap(x.detail, 440) : [];
        const h = Math.max(52, detail.length * 32 + 20);
        if (x.total) box(M, y, IN, h, color('--blue-dark'));
        else box(M, y + h - 2, IN, 2, color('--line'));
        const ink = x.total ? '#fff' : color('--text');
        font(27, x.total ? 700 : 600); text(x.label, M + 12, y + h / 2, ink);
        font(26); detail.forEach((d, i) => text(d, M + 350, y + h / 2 + (i - (detail.length - 1) / 2) * 32, color('--muted')));
        font(28, 700); text(money(x.amount), W - M - 12, y + h / 2, x.amount < 0 && !x.total ? color('--a') : ink, 'right');
        y += h;
      }
      y += 30;

      // day by day, in two columns
      font(30, 700); text('Attendance day by day', M, y + 18, color('--blue-dark')); y += 44;
      const per = Math.ceil(r.days.length / 2);
      const colW = (IN - 24) / 2;
      r.days.forEach((d, i) => {
        const x = M + (i < per ? 0 : colW + 24);
        const top = y + (i % per) * 46;
        box(x, top + 1, colW, 44, d.s ? color(`--${d.s.toLowerCase()}-bg`) : '#f8fafc');
        font(25, 600); text(parseDate(d.date).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }), x + 12, top + 24, color('--text'));
        font(25, d.s ? 700 : 400); text(d.status, x + 180, top + 24, color(d.s ? `--${d.s.toLowerCase()}` : '--muted'));
        if (d.ot) { font(24, 600); text(`OT ${fmt(d.ot)}h`, x + colW - 12, top + 24, color('--blue-dark'), 'right'); }
      });
      return y + per * 46 + M;
    };
    canvas.width = W;
    canvas.height = Math.ceil(draw(false)); // first pass only measures
    g.fillStyle = '#fff';
    g.fillRect(0, 0, W, canvas.height);
    draw(true);
    return canvas;
  }

  function downloadPhoto() {
    const emp = findEmployee(state.dlEmp);
    const month = state.dlMonth;
    if (!emp) return;
    recordCanvas(emp, month).toBlob((blob) => {
      if (!blob) { toast('Could not make the photo. Please download the CSV.', true); return; }
      saveFile(blob, fileName(emp.name, month, 'png'));
      toast('Photo downloaded');
    }, 'image/png');
  }

  function importBackup(file) {
    if (file.size > 5 * 1024 * 1024) { toast('This file is too large to be a backup.', true); return; }
    const reader = new FileReader();
    reader.onerror = () => toast('Could not read the file.', true);
    reader.onload = async () => {
      let parsed;
      try { parsed = JSON.parse(reader.result); } catch { toast('This file is not a valid backup.', true); return; }
      const problem = validateData(parsed);
      if (problem) { toast(problem, true); return; }
      const incoming = normalize(parsed);
      const entries = Object.values(incoming.attendance).reduce((n, d) => n + Object.keys(d).length, 0);
      const moneyRecs = incoming.payments.length + incoming.adjustments.length;
      const ok = await confirmBox({
        title: 'Replace current data?',
        message: `The backup has ${incoming.employees.length} employees, ${entries} attendance entries and ${moneyRecs} payment/salary records. Current data in this browser (${data.employees.length} employees) will be replaced. Records older than ${monthName(keptMonths()[MONTHS_KEPT - 1])} are not kept.`,
        okText: 'Import',
        danger: true,
      });
      if (!ok) return;
      incoming.lastMonth = ''; // the clock check starts fresh for imported data
      data = incoming;
      if (save()) { render(); toast('Backup imported'); }
    };
    reader.readAsText(file);
  }

  // ================= start =================
  render();
  if (loadProblem) toast(loadProblem, true, 15000);
  // If the app stays open while a new month starts, refresh so the oldest month is removed.
  const checkNewMonth = () => { if (!document.hidden && !purgeAsked && monthOf(today()) !== data.lastMonth) render(); };
  setInterval(checkNewMonth, 60 * 1000);
  document.addEventListener('visibilitychange', checkNewMonth);
})();
