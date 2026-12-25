// 1С Project Copilot — «Секретарь»: место, рабочие сессии и перерывы, сообщения таймера.
// Таймер и записи живут в ядре; страница показывает «сейчас», ведёт обратный отсчёт и забирает сообщения
// об окончании сессий (опрос раз в 5 с). Использует общие функции из app.js: $, el, setText.
"use strict";

const SEC = {
  person: "",
  state: null,
  skew: 0,              // часы сервера минус часы браузера, мс
  shown: new Set(),     // id показанных сообщений таймера
  pollTimer: null,
  audio: null,
  ending: false,        // отсчёт дошёл до нуля — ждём сообщение ядра
};
const POLL_MS = 5000;
const LOG_MAX = 150;

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* хранилище недоступно */ }
  },
};
const logKey = () => `copilot.secretary.log.${SEC.person || "-"}`;

async function secApi(path, opts = {}) {
  const r = await fetch(path, { cache: "no-store", ...opts });
  let data = {};
  try { data = await r.json(); } catch (e) { /* пустой ответ */ }
  if (!r.ok) throw new Error(typeof data.detail === "string" ? data.detail : `HTTP ${r.status}`);
  return data;
}
const post = (path, body) => secApi(path, { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body) });

// ---------- сообщения ----------

function addMessage(kind, text, opts = {}) {
  $("sec-empty")?.remove();
  const box = $("sec-messages");
  const cls = kind === "user" ? "msg-user" : kind === "sky" ? "sec-sky" : "msg-bot sec-msg" +
    (kind === "notice" ? " sec-alert" : "") + (kind === "error" ? " error" : "");
  const node = el("div", { class: cls });
  if (kind === "sky") node.append(el("span", { class: "sec-sky-mark", "aria-hidden": "true" }, "✦"));
  else if (opts.meta) node.append(el("div", { class: "msg-meta" }, opts.meta));
  node.append(el("div", { class: "sec-text" }, text));
  box.append(node);
  node.scrollIntoView({ block: "end", behavior: "smooth" });
  if (!opts.restore) {
    const log = store.get(logKey(), []);
    log.push({ kind, text, meta: opts.meta || "" });
    store.set(logKey(), log.slice(-LOG_MAX));
  }
}

function restoreLog() {
  $("sec-messages").replaceChildren(
    el("div", { class: "empty", id: "sec-empty" }, el("h1", {}, "Секретарь"),
      el("p", {}, "Скажите, где вы, и запустите рабочую сессию. По окончании — точное местное время и погода.")));
  for (const m of store.get(logKey(), [])) addMessage(m.kind, m.text, { meta: m.meta, restore: true });
}

async function say(text) {
  addMessage("user", text);
  unlockAudio();
  $("sec-send").disabled = true;
  try {
    const r = await post("/api/secretary/say", { person: SEC.person, text });
    addMessage("bot", r.reply, { meta: r.via === "model" ? "понято моделью" : "" });
    applyState(r.state);
  } catch (e) {
    addMessage("error", `Не получилось: ${e.message}`);
  } finally {
    $("sec-send").disabled = false;
  }
}

// ---------- сигнал и уведомление браузера ----------

function unlockAudio() {
  if (SEC.audio) return;
  try { SEC.audio = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { SEC.audio = null; }
}

function beep() {
  const ctx = SEC.audio;
  if (!ctx) return;
  try {
    ctx.resume();
    [0, 0.35, 0.7].forEach((t, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = i === 2 ? 1046 : 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.28);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + t);
      osc.stop(ctx.currentTime + t + 0.3);
    });
  } catch (e) { /* звук недоступен */ }
}

function notifyBrowser(text) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const [title, ...rest] = text.split("\n");
  try { new Notification(title, { body: rest.join("\n"), tag: "copilot-secretary" }); } catch (e) { /* ничего */ }
}

function initNotifyButton() {
  const btn = $("sec-notify");
  if (!("Notification" in window) || Notification.permission !== "default") return;
  btn.hidden = false;
  btn.addEventListener("click", async () => {
    unlockAudio();
    try { await Notification.requestPermission(); } catch (e) { /* старые браузеры */ }
    btn.hidden = Notification.permission !== "default";
  });
}

// ---------- «сейчас»: часы, сессия, поездки ----------

const fmtCache = new Map();
function formatter(tz, opts) {
  const key = tz + JSON.stringify(opts);
  if (!fmtCache.has(key)) {
    try { fmtCache.set(key, new Intl.DateTimeFormat("ru-RU", { timeZone: tz, ...opts })); }
    catch (e) { fmtCache.set(key, null); }
  }
  return fmtCache.get(key);
}

// Время по поясу места; если браузер не знает пояс — по смещению UTC из ответа ядра
function zoned(date, opts) {
  const st = SEC.state;
  const f = st && formatter(st.tz, opts);
  if (f) return f.format(date);
  const m = /UTC([+-])(\d\d):(\d\d)/.exec(st?.utc_offset || "");
  const shift = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", ...opts }).format(new Date(date.getTime() + shift * 60000));
}

const serverNow = () => new Date(Date.now() + SEC.skew);

function pad(n) { return String(n).padStart(2, "0"); }
function fmtLeft(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function tick() {
  const st = SEC.state;
  if (!st) return;
  const now = serverNow();
  setText("sec-clock", zoned(now, { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  setText("sec-date", `${zoned(now, { weekday: "long", day: "numeric", month: "long" })} · ${st.utc_offset}`);
  const s = st.session;
  if (!s) return;
  const end = new Date(s.ends_at), start = new Date(s.started_at);
  const left = Math.max(0, Math.round((end - now) / 1000));
  setText("sec-left", left ? fmtLeft(left) : "00:00");
  const pct = Math.min(100, Math.max(0, ((now - start) / (end - start)) * 100));
  $("sec-bar-fill").style.width = `${pct}%`;
  $("sec-bar").setAttribute("aria-valuenow", String(Math.round(pct)));
  if (!left && !SEC.ending) {
    SEC.ending = true;
    setText("sec-until", "Время вышло — жду сообщение секретаря…");
    setTimeout(poll, 1500);  // ядро завершает сессию в течение секунды-двух, погода — ещё несколько секунд
  }
}

function applyState(st) {
  if (!st) return;
  SEC.state = st;
  SEC.skew = Date.parse(st.now) - Date.now();
  const p = st.place;
  $("sec-city").replaceChildren(p ? el("b", {}, p.city) : "Место не указано",
    p ? el("span", { class: "hint" }, ` · ${p.country}`) : "");
  const s = st.session;
  $("sec-session").hidden = !s;
  if (s) {
    SEC.ending = s.remaining_s <= 0 && SEC.ending;
    setText("sec-session-title", s.kind === "work" ? `Работа · ${fmtMin(s.minutes)}` : `Перерыв · ${fmtMin(s.minutes)}`);
    $("sec-session").classList.toggle("rest", s.kind === "rest");
    if (s.remaining_s > 0) {
      SEC.ending = false;
      setText("sec-until", `до ${zoned(new Date(s.ends_at), { hour: "2-digit", minute: "2-digit" })} по местному времени`);
    }
  } else SEC.ending = false;
  setText("sec-today", (st.today || "—").replace(/^Сегодня:\s*/, ""));
  const trips = st.upcoming || [];
  $("sec-trips").replaceChildren(...(trips.length ? trips.map((u) => el("li", {},
    el("b", {}, u.city), ` — с ${fmtDay(u.date)}`)) : [el("li", { class: "hint" }, "Запланированных нет")]));
  renderBooks(st.books || []);
  for (const n of st.unread || []) deliver(n);
  tick();
}

// «2026-10-10» → «10 октября, суббота» (день как его назвали, без сдвига поясов)
function fmtDay(iso) {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  if (!y) return "—";
  return new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long", weekday: "long" })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

// Читаемые книги на панели: № , название, страница и прогресс; щелчок — подставить «книга № N, страница »
function renderBooks(books) {
  const box = $("sec-books");
  if (!books.length) {
    box.replaceChildren(el("li", { class: "hint" }, "Книг в чтении нет — «зарегистрируй книгу Л.Н. Толстой „Война и мир“»"));
    return;
  }
  box.replaceChildren(...books.map((b) => {
    const page = b.page != null ? `стр. ${b.page}${b.total_pages ? ` из ${b.total_pages}` : ""}` : "не отмечали";
    const bar = el("span", { class: "sec-book-bar" }, el("span", { style: `width:${b.percent || 0}%` }));
    const btn = el("button", { type: "button", class: "sec-book", title: "Отметить страницу",
      onclick: () => { const q = $("sec-q"); q.value = `книга № ${b.num}, страница `; q.focus(); } },
      el("b", {}, `№ ${b.num}`), " ", el("span", { class: "sec-book-title" }, b.title),
      el("span", { class: "sec-book-meta" }, page + (b.section ? ` · ${b.section}` : "") + (b.last_text ? ` · ${b.last_text}` : "")),
      b.total_pages ? bar : "");
    return el("li", {}, btn);
  }));
}

function fmtMin(m) {
  const h = Math.floor(m / 60), mi = m % 60;
  return h && mi ? `${h} ч ${mi} мин` : h ? `${h} ч` : `${mi} мин`;
}

async function deliver(n) {
  if (SEC.shown.has(n.id)) return;
  SEC.shown.add(n.id);
  if (n.kind === "astro") {
    addMessage("sky", n.text);
    try { await post(`/api/secretary/notices/${n.id}/read`, { person: SEC.person }); } catch (e) {}
    return;
  }
  addMessage("notice", n.text, { meta: "Таймер" });
  beep();
  notifyBrowser(n.text);
  if (document.hidden) document.title = "⏰ Сессия закончилась — Секретарь";
  try { await post(`/api/secretary/notices/${n.id}/read`, { person: SEC.person }); } catch (e) {}

  // если сессия была привязана к WorkItem — предложить открыть карточку для результата
  const st = SEC.state;
  const wi = st?.session?.work_item_id || n.work_item_id;
  if (wi && n.text && /закончил/i.test(n.text)) {
    setTimeout(() => {
      if (confirm(`Сессия по WorkItem #${wi} завершена. Открыть карточку, чтобы записать результат?`)) {
        openWorkItem(wi);
      }
    }, 600);
  }
}

async function poll() {
  try {
    applyState(await secApi(`/api/secretary/state?person=${encodeURIComponent(SEC.person)}`));
  } catch (e) {
    setText("sec-until", `Нет связи с ядром: ${e.message}`);
  }
}

// ---------- запуск ----------

function setPerson(v) {
  SEC.person = v.trim();
  try { localStorage.setItem("copilot.analyst", SEC.person); } catch (e) { /* ничего */ }
  SEC.shown.clear();
  restoreLog();
  poll();
}

function initSecretary() {
  const form = $("sec-form");
  if (!form) return;
  const q = $("sec-q");
  let saved = "";
  try { saved = localStorage.getItem("copilot.analyst") || ""; } catch (e) { /* ничего */ }
  $("sec-me").value = saved;
  SEC.person = saved.trim();
  $("sec-me").addEventListener("change", () => setPerson($("sec-me").value));

  form.querySelectorAll(".chips button").forEach((b) => b.addEventListener("click", () => say(b.textContent)));
  q.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = q.value.trim();
    if (!text) return;
    q.value = "";
    say(text);
  });
  $("sec-stop").addEventListener("click", () => say("Стоп"));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { document.title = "Секретарь — 1С Project Copilot"; poll(); }
  });
  document.addEventListener("click", unlockAudio, { once: true });
  initNotifyButton();
  restoreLog();
  poll();
  SEC.pollTimer = setInterval(poll, POLL_MS);
  setInterval(tick, 1000);
}

initSecretary();

// ---------- очередь WorkItem с редактируемой карточкой ----------

const STATUSES = [
  { value: "ready", label: "Готово к работе" },
  { value: "in_progress", label: "В работе" },
  { value: "done", label: "Выполнено" },
  { value: "blocked", label: "Заблокировано" },
];

async function loadQueue(mode = "plan") {
  const box = $("sec-queue");
  if (!box) return;
  box.innerHTML = `<li class="hint">Загрузка…</li>`;
  try {
    const r = await fetch(`/api/work-items/queue?mode=${mode}&limit=${mode === "focus" ? 2 : 8}`, { cache: "no-store" });
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
    box.replaceChildren();
    if (!data.items || !data.items.length) {
      box.append(el("li", { class: "hint" }, "Очередь пуста"));
      return;
    }
    for (const it of data.items) {
      const li = el("li", { class: "sec-queue-item", style: "cursor:pointer" });
      li.append(el("div", { class: "sec-queue-title" }, `#${it.id} ${it.title}`));
      li.append(el("div", { class: "sec-queue-meta" },
        `${it.status} · ${it.priority} · score ${it.score}`));
      li.addEventListener("click", () => openWorkItem(it.id));
      box.append(li);
    }
  } catch (e) {
    box.innerHTML = `<li class="hint">Не удалось загрузить: ${e.message}</li>`;
  }
}

async function openWorkItem(id) {
  try {
    const r = await fetch(`/api/work-items/${id}`, { cache: "no-store" });
    const item = await r.json();
    if (!r.ok) throw new Error(item.detail || `HTTP ${r.status}`);
    showWorkItemModal(item);
  } catch (e) {
    alert(`Не удалось открыть WorkItem #${id}: ${e.message}`);
  }
}

function showWorkItemModal(item) {
  let modal = $("wi-modal");
  if (!modal) {
    modal = el("div", { id: "wi-modal", class: "modal", style: "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:1000" });
    modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
    document.body.append(modal);
  }

  const card = el("div", { class: "card", style: "max-width:640px;width:92%;max-height:86vh;overflow:auto;background:#fff;padding:1.4rem 1.6rem;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.18)" });

  card.append(el("h2", { style: "margin:0 0 1rem;font-size:1.35rem" }, `#${item.id} ${item.title || ""}`));

  // Статус
  const statusRow = el("div", { style: "display:flex;align-items:center;gap:.6rem;margin-bottom:.8rem" });
  statusRow.append(el("label", { style: "min-width:90px;font-weight:500" }, "Статус:"));
  const statusSel = el("select", { style: "flex:1;padding:.35rem .5rem;border:1px solid #ccc;border-radius:4px" });
  for (const s of STATUSES) {
    const opt = el("option", { value: s.value }, s.label);
    if (s.value === item.status) opt.selected = true;
    statusSel.append(opt);
  }
  statusRow.append(statusSel);
  card.append(statusRow);

  // Приоритет
  const prioRow = el("div", { style: "display:flex;gap:.5rem;align-items:center;margin:.6rem 0" });
  prioRow.append(el("span", { style: "min-width:7.5rem;color:#555" }, "Приоритет:"));
  const prioSel = el("select", { style: "flex:1;padding:.35rem .5rem;border:1px solid #ccc;border-radius:4px" });
  const PRIORITIES = [
    { value: "low", label: "Низкий" },
    { value: "medium", label: "Средний" },
    { value: "high", label: "Высокий" },
    { value: "critical", label: "Критический" },
  ];
  for (const p of PRIORITIES) {
    const opt = el("option", { value: p.value }, p.label);
    if (p.value === (item.priority || "medium")) opt.selected = true;
    prioSel.append(opt);
  }
  prioRow.append(prioSel);
  card.append(prioRow);

  // Зависимости
  const depsRow = el("div", { style: "margin:.6rem 0" });
  depsRow.append(el("label", { style: "display:block;font-weight:500;margin-bottom:.25rem" }, "Зависимости (ID через запятую)"));
  const depsInput = el("input", {
    type: "text",
    placeholder: "например: 12, 45, 78",
    style: "width:100%;padding:.45rem .5rem;border:1px solid #ccc;border-radius:4px;font-family:inherit",
    value: (item.depends_on || []).join(", "),
  });
  depsRow.append(depsInput);
  const depsHint = el("div", { style: "font-size:.85rem;color:#666;margin-top:.25rem" }, 
    item.depends_on?.length ? `Сейчас зависит от: ${item.depends_on.join(", ")}` : "Нет зависимостей");
  depsRow.append(depsHint);
  card.append(depsRow);

  if (item.source_type) {
    card.append(el("p", { style: "margin:.2rem 0 .8rem;color:#555" }, `Источник: ${item.source_type}${item.source_id ? " #" + item.source_id : ""}`));
  }

  // Родительская задача
  if (item.parent) {
    const p = item.parent;
    const parentRow = el("div", { style: "margin:.4rem 0 .8rem;display:flex;align-items:center;gap:.5rem" });
    parentRow.append(el("span", { style: "color:#555" }, "Родитель:"));
    const link = el("a", { href: "#", style: "color:#0B6B63;font-weight:500;text-decoration:underline;cursor:pointer" },
      `#${p.id} ${p.title || ""}` + (p.kind ? ` (${p.kind})` : ""));
    link.addEventListener("click", (e) => {
      e.preventDefault();
      openTask(p.id);
    });
    parentRow.append(link);
    if (p.status) parentRow.append(el("span", { class: "hint" }, ` · ${p.status}`));
    card.append(parentRow);
  } else if (item.parent_task_id) {
    card.append(el("p", { style: "margin:.2rem 0 .8rem;color:#888" }, `Родительская задача #${item.parent_task_id} (не найдена)`));
  }

  // Описание (редактируемое)
  card.append(el("label", { style: "display:block;font-weight:500;margin:.6rem 0 .25rem" }, "Описание / инструкция"));
  const desc = el("textarea", { rows: "4", style: "width:100%;padding:.5rem;border:1px solid #ccc;border-radius:4px;font-family:inherit;resize:vertical" }, item.description || "");
  card.append(desc);

  // Заметки / действия
  card.append(el("label", { style: "display:block;font-weight:500;margin:.8rem 0 .25rem" }, "Заметки / что сделано"));
  const notes = el("textarea", { rows: "3", style: "width:100%;padding:.5rem;border:1px solid #ccc;border-radius:4px;font-family:inherit;resize:vertical" }, item.notes || "");
  card.append(notes);

  // Результат
  card.append(el("label", { style: "display:block;font-weight:500;margin:.8rem 0 .25rem" }, "Результат"));
  const result = el("textarea", { rows: "3", style: "width:100%;padding:.5rem;border:1px solid #ccc;border-radius:4px;font-family:inherit;resize:vertical" }, item.result || "");
  card.append(result);

  // История изменений
  const histBlock = el("div", { style: "margin:1rem 0 .6rem" });
  histBlock.append(el("label", { style: "display:block;font-weight:500;margin-bottom:.35rem" }, "История изменений"));
  const histList = el("div", { style: "border:1px solid #e0e0e0;border-radius:6px;max-height:220px;overflow:auto;background:#fafafa" });
  histList.append(el("div", { style: "padding:.6rem .8rem;color:#888" }, "Загрузка…"));
  histBlock.append(histList);
  card.append(histBlock);

  // загружаем историю асинхронно
  fetch(`/api/work-items/${item.id}/events`)
    .then(r => r.ok ? r.json() : [])
    .then(events => {
      histList.innerHTML = "";
      if (!events.length) {
        histList.append(el("div", { style: "padding:.6rem .8rem;color:#888" }, "Пока нет событий"));
        return;
      }
      events.forEach(ev => {
        const row = el("div", { style: "padding:.45rem .8rem;border-bottom:1px solid #f0f0f0;font-size:.9rem" });
        const when = ev.created_at ? new Date(ev.created_at).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
        const typeMap = { status_change: "Статус", result: "Результат", priority: "Приоритет", depends: "Зависимости" };
        const type = typeMap[ev.event_type] || ev.event_type;
        let text = type;
        if (ev.old_value && ev.new_value) text += `: ${ev.old_value} → ${ev.new_value}`;
        else if (ev.new_value) text += `: ${String(ev.new_value).slice(0, 120)}`;
        row.append(el("span", { style: "color:#666;margin-right:.6rem" }, when));
        row.append(el("span", {}, text));
        histList.append(row);
      });
    })
    .catch(() => {
      histList.innerHTML = "";
      histList.append(el("div", { style: "padding:.6rem .8rem;color:#c00" }, "Не удалось загрузить историю"));
    });

  const buttons = el("div", { style: "display:flex;gap:.6rem;margin-top:1.2rem;justify-content:flex-end;flex-wrap:wrap" });
  const startBtn = el("button", { class: "btn", type: "button", style: "background:#0B6B63;color:#fff" }, "Начать 20 мин");
  const saveBtn = el("button", { class: "btn primary", type: "button" }, "Сохранить");
  const closeBtn = el("button", { class: "btn", type: "button" }, "Закрыть");
  buttons.append(startBtn, saveBtn, closeBtn);
  card.append(buttons);

  startBtn.addEventListener("click", async () => {
    startBtn.disabled = true;
    statusMsg.textContent = "Запускаю сессию…";
    try {
      const r = await fetch("/api/secretary/start-work", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ person: SEC.person, minutes: 20, work_item_id: item.id }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
      statusMsg.textContent = data.reply || "Сессия запущена";
      statusMsg.style.color = "#0B6B63";
      // обновить статус на in_progress локально
      statusSel.value = "in_progress";
      setTimeout(() => modal.remove(), 800);
      // обновить состояние секретаря
      poll();
    } catch (e) {
      statusMsg.textContent = `Ошибка запуска: ${e.message}`;
      statusMsg.style.color = "#c00";
    } finally {
      startBtn.disabled = false;
    }
  });

  const statusMsg = el("p", { class: "hint", style: "margin:.6rem 0 0;min-height:1.2em" });
  card.append(statusMsg);

  closeBtn.addEventListener("click", () => modal.remove());

  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    statusMsg.textContent = "Сохраняю…";
    try {
      const depsRaw = depsInput.value.trim();
      const depends_on = depsRaw
        ? depsRaw.split(/[,\s]+/).map(x => parseInt(x, 10)).filter(n => !isNaN(n) && n > 0)
        : [];

      const payload = {
        status: statusSel.value,
        priority: prioSel.value,
        description: desc.value,
        notes: notes.value,
        result: result.value,
        depends_on,
        version: item.version,  // правку поверх чужих изменений ядро отклонит (409)
        actor: SEC.person,
      };
      const r = await fetch(`/api/work-items/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      let data = {};
      try { data = await r.json(); } catch (e) { /* not json */ }
      if (!r.ok) {
        let msg = data.detail;
        if (Array.isArray(msg)) msg = msg.map(x => x.msg || JSON.stringify(x)).join("; ");
        else if (msg && typeof msg === "object") msg = msg.message || JSON.stringify(msg);
        throw new Error(msg || `HTTP ${r.status}`);
      }
      statusMsg.textContent = "Сохранено";
      statusMsg.style.color = "#0B6B63";
      // обновить очередь
      loadQueue();

// открыть карточку WorkItem по хешу #wi-ID
const m = location.hash.match(/^#wi-(\d+)$/);
if (m) setTimeout(() => openWorkItem(Number(m[1])), 400);

      setTimeout(() => modal.remove(), 600);
    } catch (e) {
      statusMsg.textContent = `Ошибка: ${e.message}`;
      statusMsg.style.color = "#c00";
    } finally {
      saveBtn.disabled = false;
    }
  });

  modal.replaceChildren(card);
}


async function openTask(id) {
  try {
    const r = await fetch(`/api/tasks/${id}`, { cache: "no-store" });
    const task = await r.json();
    if (!r.ok) throw new Error(task.detail || `HTTP ${r.status}`);
    showTaskModal(task);
  } catch (e) {
    alert(`Не удалось открыть задачу #${id}: ${e.message}`);
  }
}

function showTaskModal(task) {
  let modal = $("task-modal");
  if (!modal) {
    modal = el("div", { id: "task-modal", class: "modal", style: "position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:1100" });
    modal.addEventListener("click", (e) => { if (e.target === modal) modal.remove(); });
    document.body.append(modal);
  }

  const card = el("div", { class: "card", style: "max-width:640px;width:92%;max-height:86vh;overflow:auto;background:#fff;padding:1.4rem 1.6rem;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.2)" });

  const kindLabel = task.kind === "subtask" ? "Подзадача" : "Задача";
  card.append(el("h2", { style: "margin:0 0 1rem;font-size:1.35rem" }, `#${task.id} ${task.title || ""}`));
  card.append(el("p", { style: "margin:.2rem 0 .6rem;color:#555" }, `${kindLabel} · статус: ${task.status || "—"}`));

  if (task.description) {
    card.append(el("label", { style: "display:block;font-weight:500;margin:.6rem 0 .25rem" }, "Описание"));
    card.append(el("div", { style: "white-space:pre-wrap;padding:.5rem;background:#f8f8f8;border-radius:4px;margin-bottom:.8rem" }, task.description));
  }
  if (task.result) {
    card.append(el("label", { style: "display:block;font-weight:500;margin:.6rem 0 .25rem" }, "Результат"));
    card.append(el("div", { style: "white-space:pre-wrap;padding:.5rem;background:#f8f8f8;border-radius:4px;margin-bottom:.8rem" }, task.result));
  }

  const close = el("button", { class: "btn", style: "margin-top:1rem" }, "Закрыть");
  close.addEventListener("click", () => modal.remove());
  card.append(close);

  modal.replaceChildren(card);
}

document.addEventListener("DOMContentLoaded", () => {
  $("queue-focus")?.addEventListener("click", () => loadQueue("focus"));
  $("queue-plan")?.addEventListener("click", () => loadQueue("plan"));
  loadQueue("plan");
});
