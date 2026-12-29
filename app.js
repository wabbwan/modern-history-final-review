(function () {
  "use strict";

  const STORAGE_KEY = "modern_history_quiz_v1";
  const DISPLAY_KEYS = ["A", "B", "C", "D"];

  // ---------- 题库加载与索引 ----------
  const CHAPTERS = (window.QUIZ_DATA_PARTS || []).slice();
  const ALL_QUESTIONS = [];
  const QUESTION_MAP = new Map();
  const CHAPTER_MAP = new Map();

  CHAPTERS.forEach((ch) => {
    CHAPTER_MAP.set(ch.id, ch);
    ch.singleCount = 0;
    ch.multiCount = 0;
    ch.questions.forEach((q) => {
      q.chapterId = ch.id;
      q.chapterShort = ch.shortTitle;
      q.chapterTitle = ch.title;
      q.globalIndex = ALL_QUESTIONS.length;
      q.answer = (q.answer || []).slice().sort();
      if (q.type === "single") ch.singleCount += 1;
      else ch.multiCount += 1;
      ALL_QUESTIONS.push(q);
      QUESTION_MAP.set(q.id, q);
    });
  });

  const STUDY_NOTES = window.STUDY_NOTES || { timeline: [], comparisons: [] };

  // ---------- 状态持久化 ----------
  function defaultState() {
    return {
      stats: {},       // { [id]: { attempts, correct, wrong, streak, lastCorrect, inWrong, lastAt } }
      favorites: {},   // { [id]: true }
      memos: {},       // { [id]: string }
      currentStreak: 0,
      lastQid: ALL_QUESTIONS[0] ? ALL_QUESTIONS[0].id : null,
      prefs: {
        theme: "light",
        dismissNotice: false,
        autoNext: false,
        graduateStreak: 2,
        multiPartialTip: true,
        shuffleChoices: false,
        sheetOpen: window.innerWidth > 960
      }
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        stats: parsed.stats && typeof parsed.stats === "object" ? parsed.stats : {},
        favorites: parsed.favorites && typeof parsed.favorites === "object" ? parsed.favorites : {},
        memos: parsed.memos && typeof parsed.memos === "object" ? parsed.memos : {},
        prefs: { ...base.prefs, ...(parsed.prefs || {}) }
      };
    } catch {
      return defaultState();
    }
  }

  let state = loadState();

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // ignore storage quota errors
    }
  }

  // ---------- 当前会话状态 ----------
  let activeView = "home";
  let session = {
    mode: "sequential", // sequential | shuffle | weak | memorize | wrong | fav | chapter | search | exam
    title: "顺序刷题",
    scope: "全部章节",
    chapterId: null,
    baseIds: [],
    ids: [],
    index: 0,
    filter: "all", // all | single | multi | unmastered
    shuffleOrder: false,
    shuffleChoices: false,
    maskAnswer: false,
    choiceMaps: {},   // { [qid]: ['C','A','D','B'] } original keys in displayed order
    // 始终按原始选项键存储，确保随时切换“打乱选项”都不会错位
    selections: {},   // { [qid]: ['A', ...] } original keys selected
    submitted: {},    // { [qid]: { correct, selectedOrig, skipped } }
    revealed: {},     // { [qid]: true } memorize mode
    exam: null        // { singleScore: 1, multiScore: 2, durationSec, startedAt, endAt, timerId }
  };

  let searchState = {
    query: "",
    chapter: "all",
    tag: "all",
    showAns: true,
    limit: 40,
    filteredIds: []
  };

  let lastExamResult = null;
  let autoNextTimer = null;
  let toastTimer = null;

  // ---------- DOM 引用 ----------
  const $ = (id) => document.getElementById(id);

  // ---------- 工具函数 ----------
  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function highlightText(text, query) {
    const safeText = escapeHtml(text);
    const trimmed = (query || "").trim();
    if (!trimmed) return safeText;
    const parts = trimmed.split(/\s+/).filter(Boolean).map((p) =>
      escapeHtml(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    );
    if (!parts.length) return safeText;
    const re = new RegExp("(" + parts.join("|") + ")", "gi");
    return safeText.replace(re, "<mark>$1</mark>");
  }

  function shuffleArray(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2200);
  }

  function getStat(qid) {
    return state.stats[qid] || null;
  }

  function isMastered(qid) {
    const s = getStat(qid);
    if (!s || !s.attempts) return false;
    const need = Number(state.prefs.graduateStreak);
    if (s.inWrong) return false;
    return s.lastCorrect === true && (need === 0 || s.streak >= 1);
  }

  function isInWrong(qid) {
    const s = getStat(qid);
    return !!(s && s.inWrong);
  }

  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function getChoiceOrder(q) {
    if (!session.shuffleChoices) {
      return DISPLAY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(q.options, k));
    }
    if (!session.choiceMaps[q.id]) {
      const origKeys = DISPLAY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(q.options, k));
      session.choiceMaps[q.id] = shuffleArray(origKeys);
    }
    return session.choiceMaps[q.id];
  }

  function getCorrectDisplayKeys(q) {
    const order = getChoiceOrder(q);
    return q.answer
      .map((origKey) => DISPLAY_KEYS[order.indexOf(origKey)])
      .filter(Boolean)
      .sort();
  }

  function getWrongIds() {
    return ALL_QUESTIONS.filter((q) => isInWrong(q.id)).map((q) => q.id);
  }

  function getFavIds() {
    return ALL_QUESTIONS.filter((q) => !!state.favorites[q.id]).map((q) => q.id);
  }

  // ---------- 主题 ----------
  function applyTheme() {
    if (state.prefs.theme === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
  }

  // ---------- 视图切换 ----------
  function switchView(view) {
    clearTimeout(autoNextTimer);
    activeView = view;
    document.querySelectorAll(".view").forEach((el) => el.classList.remove("active"));
    const target = $("view-" + view);
    if (target) target.classList.add("active");

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      const match = btn.dataset.view === view || (view === "result" && btn.dataset.view === "practice");
      btn.classList.toggle("active", match);
    });

    if (view === "home") renderHome();
    if (view === "search") renderSearch();
    if (view === "notes") renderNotes();
    if (view === "practice") renderPractice();
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  // ---------- 统计计算 ----------
  function computeOverview() {
    let answered = 0;
    let mastered = 0;
    let wrongCount = 0;
    let totalAttempts = 0;
    let totalCorrect = 0;
    ALL_QUESTIONS.forEach((q) => {
      const s = getStat(q.id);
      if (s && s.attempts > 0) {
        answered += 1;
        totalAttempts += s.attempts;
        totalCorrect += s.correct || 0;
        if (s.inWrong) wrongCount += 1;
        else if (s.lastCorrect) mastered += 1;
      }
    });
    const learning = answered - mastered;
    const favCount = getFavIds().length;
    const accuracy = totalAttempts > 0 ? Math.round((totalCorrect / totalAttempts) * 100) : null;
    return {
      total: ALL_QUESTIONS.length,
      answered,
      mastered,
      learning,
      unseen: ALL_QUESTIONS.length - answered,
      wrongCount,
      favCount,
      accuracy
    };
  }

  // ---------- 渲染总览 ----------
  function renderHome() {
    const ov = computeOverview();
    $("noticeBanner").classList.toggle("hidden", !!state.prefs.dismissNotice);
    $("streakNum").textContent = state.currentStreak || 0;
    $("kpiAnswered").textContent = ov.answered;
    $("kpiTotal").textContent = ov.total;
    $("kpiMastered").textContent = ov.mastered;
    $("kpiAccuracy").textContent = ov.accuracy === null ? "--" : ov.accuracy + "%";
    $("kpiWrong").textContent = ov.wrongCount;
    $("kpiStarred").textContent = ov.favCount;
    $("wrongCountBadge").textContent = ov.wrongCount;
    $("favCountBadge").textContent = ov.favCount;

    const mPct = (ov.mastered / ov.total) * 100;
    const lPct = (ov.learning / ov.total) * 100;
    $("barMastered").style.width = mPct.toFixed(2) + "%";
    $("barLearning").style.width = lPct.toFixed(2) + "%";
    $("legMastered").textContent = ov.mastered;
    $("legLearning").textContent = ov.learning;
    $("legNew").textContent = ov.unseen;

    const lastQ = QUESTION_MAP.get(state.lastQid);
    if (lastQ && ov.answered > 0) {
      $("resumeMeta").textContent = `接上 ${lastQ.chapterShort} · 第 ${lastQ.globalIndex + 1} 题`;
    } else {
      $("resumeMeta").textContent = "从第 1 题开始";
    }

    $("weakMeta").textContent = ov.wrongCount > 0 ? `${ov.wrongCount} 道错题优先` : "优先未刷题目";

    const grid = $("chapterGrid");
    grid.innerHTML = CHAPTERS.map((ch) => {
      let chAns = 0, chOk = 0, chAttempts = 0, chCorrect = 0, chWrong = 0;
      ch.questions.forEach((q) => {
        const s = getStat(q.id);
        if (s && s.attempts > 0) {
          chAns += 1;
          chAttempts += s.attempts;
          chCorrect += s.correct || 0;
          if (s.inWrong) chWrong += 1;
          else if (s.lastCorrect) chOk += 1;
        }
      });
      const pct = ch.questions.length ? Math.round((chOk / ch.questions.length) * 100) : 0;
      const acc = chAttempts ? `正确率 ${Math.round((chCorrect / chAttempts) * 100)}%` : "尚未作答";
      const countParts = [];
      if (ch.singleCount) countParts.push(`单选 ${ch.singleCount}`);
      if (ch.multiCount) countParts.push(`多选 ${ch.multiCount}`);
      return `
        <article class="chapter-card">
          <div class="ch-head">
            <h3 class="ch-title">${escapeHtml(ch.title)}</h3>
            <span class="ch-counts">${countParts.join(" · ")}</span>
          </div>
          <div class="ch-progress-row">
            <div class="ch-bar"><div class="ch-bar-fill" style="width:${pct}%"></div></div>
            <span class="ch-stat-text">${chOk}/${ch.questions.length} · ${acc}</span>
          </div>
          <div class="ch-actions">
            <button class="primary-btn" data-ch-practice="${ch.id}" type="button">刷本章</button>
            <button class="secondary-btn" data-ch-memo="${ch.id}" type="button">背本章</button>
            ${chWrong > 0 ? `<button class="ch-wrong-chip" data-ch-wrong="${ch.id}" type="button">错题 ${chWrong}</button>` : ""}
          </div>
        </article>
      `;
    }).join("");

    grid.querySelectorAll("[data-ch-practice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ch = CHAPTER_MAP.get(btn.dataset.chPractice);
        startSession({
          mode: "chapter",
          title: "分章练习",
          scope: ch.shortTitle,
          chapterId: ch.id,
          baseIds: ch.questions.map((q) => q.id),
          shuffleChoices: state.prefs.shuffleChoices
        });
      });
    });

    grid.querySelectorAll("[data-ch-memo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ch = CHAPTER_MAP.get(btn.dataset.chMemo);
        startSession({
          mode: "memorize",
          title: "背题速记",
          scope: ch.shortTitle,
          chapterId: ch.id,
          baseIds: ch.questions.map((q) => q.id),
          maskAnswer: false
        });
      });
    });

    grid.querySelectorAll("[data-ch-wrong]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ch = CHAPTER_MAP.get(btn.dataset.chWrong);
        const ids = ch.questions.filter((q) => isInWrong(q.id)).map((q) => q.id);
        startSession({
          mode: "wrong",
          title: "错题本",
          scope: ch.shortTitle,
          chapterId: ch.id,
          baseIds: ids
        });
      });
    });
  }

  // ---------- 启动会话 ----------
  function stopExamTimer() {
    if (session.exam && session.exam.timerId) {
      clearInterval(session.exam.timerId);
      session.exam.timerId = null;
    }
  }

  function applySessionFilter(resetIndexToFirst) {
    let list = session.baseIds.slice();
    if (session.filter === "single") {
      list = list.filter((id) => QUESTION_MAP.get(id).type === "single");
    } else if (session.filter === "multi") {
      list = list.filter((id) => QUESTION_MAP.get(id).type === "multi");
    } else if (session.filter === "unmastered") {
      list = list.filter((id) => !isMastered(id));
    }
    if (session.shuffleOrder && session.mode !== "exam") {
      list = shuffleArray(list);
    }
    session.ids = list;
    if (resetIndexToFirst) session.index = 0;
    else if (session.index >= session.ids.length) session.index = Math.max(0, session.ids.length - 1);
  }

  function startSession(opts) {
    stopExamTimer();
    clearTimeout(autoNextTimer);

    const baseIds = (opts.baseIds || ALL_QUESTIONS.map((q) => q.id)).slice();
    session = {
      mode: opts.mode || "sequential",
      title: opts.title || "顺序刷题",
      scope: opts.scope || "全部章节",
      chapterId: opts.chapterId || null,
      baseIds,
      ids: baseIds.slice(),
      index: 0,
      filter: opts.filter || "all",
      shuffleOrder: !!opts.shuffleOrder,
      shuffleChoices: !!opts.shuffleChoices,
      maskAnswer: !!opts.maskAnswer,
      choiceMaps: {},
      selections: {},
      submitted: {},
      revealed: {},
      exam: opts.exam || null
    };

    if (session.mode !== "exam") {
      applySessionFilter(true);
    }

    if (opts.startQid) {
      const idx = session.ids.indexOf(opts.startQid);
      if (idx >= 0) session.index = idx;
    }

    if (session.exam && session.exam.durationSec > 0) {
      session.exam.timerId = setInterval(updateExamTimer, 1000);
    }

    switchView("practice");
    if (session.exam) updateExamTimer();
  }

  function startWeakSession() {
    const ranked = ALL_QUESTIONS.slice().sort((a, b) => {
      const sa = getStat(a.id);
      const sb = getStat(b.id);
      const wa = sa && sa.inWrong ? 3 : !sa || !sa.attempts ? 2 : sa.lastCorrect ? 0 : 2.5;
      const wb = sb && sb.inWrong ? 3 : !sb || !sb.attempts ? 2 : sb.lastCorrect ? 0 : 2.5;
      if (wa !== wb) return wb - wa;
      const errA = sa ? sa.wrong || 0 : 0;
      const errB = sb ? sb.wrong || 0 : 0;
      if (errA !== errB) return errB - errA;
      return a.globalIndex - b.globalIndex;
    });
    startSession({
      mode: "weak",
      title: "薄弱题强化",
      scope: "错题与未掌握优先",
      baseIds: ranked.map((q) => q.id),
      shuffleChoices: state.prefs.shuffleChoices
    });
  }

  // ---------- 模拟测验 ----------
  function openExamModal() {
    const checks = $("examChapterChecks");
    checks.innerHTML = CHAPTERS.map((ch) => `
      <label class="inline-check">
        <input type="checkbox" name="examCh" value="${ch.id}" checked />
        <span>${escapeHtml(ch.shortTitle)} <small class="muted">(${ch.questions.length}题)</small></span>
      </label>
    `).join("");
    $("examShuffleChoices").checked = !!state.prefs.shuffleChoices;
    $("examFormError").classList.add("hidden");
    $("examModal").classList.remove("hidden");
  }

  function startExamFromModal() {
    const checkedCh = Array.from(document.querySelectorAll('input[name="examCh"]:checked')).map((el) => el.value);
    const errEl = $("examFormError");
    if (!checkedCh.length) {
      errEl.textContent = "请至少选择一个章节范围。";
      errEl.classList.remove("hidden");
      return;
    }
    const pool = ALL_QUESTIONS.filter((q) => checkedCh.includes(q.chapterId));
    const singlePool = shuffleArray(pool.filter((q) => q.type === "single"));
    const multiPool = shuffleArray(pool.filter((q) => q.type === "multi"));
    const wantS = Math.max(0, Math.min(singlePool.length, parseInt($("examSingleCount").value, 10) || 0));
    const wantM = Math.max(0, Math.min(multiPool.length, parseInt($("examMultiCount").value, 10) || 0));
    const durationMin = Math.max(0, Math.min(180, parseInt($("examDuration").value, 10) || 0));

    if (wantS + wantM === 0) {
      errEl.textContent = "单选题和多选题总数不能为 0。";
      errEl.classList.remove("hidden");
      return;
    }

    const chosen = [
      ...singlePool.slice(0, wantS),
      ...multiPool.slice(0, wantM)
    ].map((q) => q.id);

    const scopeText = checkedCh.length === CHAPTERS.length
      ? `全书 ${wantS}单+${wantM}多`
      : `${checkedCh.length}章 ${wantS}单+${wantM}多`;

    $("examModal").classList.add("hidden");
    startSession({
      mode: "exam",
      title: "模拟测验",
      scope: scopeText,
      baseIds: chosen,
      shuffleChoices: $("examShuffleChoices").checked,
      exam: {
        singleScore: 1,
        multiScore: 2,
        durationSec: durationMin * 60,
        startedAt: Date.now(),
        endAt: durationMin > 0 ? Date.now() + durationMin * 60 * 1000 : null,
        timerId: null
      }
    });
  }

  function updateExamTimer() {
    if (!session.exam || !session.exam.endAt) return;
    const remain = Math.max(0, Math.ceil((session.exam.endAt - Date.now()) / 1000));
    const el = $("examTimer");
    el.textContent = formatDuration(remain);
    el.classList.toggle("urgent", remain <= 120);
    if (remain <= 0) {
      stopExamTimer();
      showToast("时间到，已自动交卷");
      submitExam();
    }
  }

  function submitExam() {
    if (!session.exam) return;
    stopExamTimer();

    const elapsedSec = Math.round((Date.now() - session.exam.startedAt) / 1000);
    let score = 0, maxScore = 0, correctCount = 0;
    let sTotal = 0, sCorrect = 0, mTotal = 0, mCorrect = 0;
    const chMap = {};
    const details = [];

    session.ids.forEach((qid) => {
      const q = QUESTION_MAP.get(qid);
      const pts = q.type === "single" ? session.exam.singleScore : session.exam.multiScore;
      maxScore += pts;
      const selOrig = (session.selections[qid] || []).slice().sort();
      const corOrig = q.answer.slice().sort();
      const isOk = arraysEqual(selOrig, corOrig);
      if (isOk) {
        score += pts;
        correctCount += 1;
      }
      if (q.type === "single") {
        sTotal += 1;
        if (isOk) sCorrect += 1;
      } else {
        mTotal += 1;
        if (isOk) mCorrect += 1;
      }
      if (!chMap[q.chapterId]) {
        chMap[q.chapterId] = { id: q.chapterId, title: q.chapterTitle, total: 0, correct: 0 };
      }
      chMap[q.chapterId].total += 1;
      if (isOk) chMap[q.chapterId].correct += 1;

      recordAttempt(qid, isOk);
      const order = getChoiceOrder(q).slice();
      const origToDisp = (k) => DISPLAY_KEYS[order.indexOf(k)];
      details.push({
        qid,
        order,
        selectedDisp: selOrig.map(origToDisp).filter(Boolean).sort(),
        correctDisp: corOrig.map(origToDisp).filter(Boolean).sort(),
        isOk
      });
    });

    lastExamResult = {
      score,
      maxScore,
      total: session.ids.length,
      correctCount,
      elapsedSec,
      sTotal, sCorrect, mTotal, mCorrect,
      chapters: CHAPTERS.filter((ch) => chMap[ch.id]).map((ch) => chMap[ch.id]),
      details
    };

    session.exam = null;
    saveState();
    renderExamResult("wrong");
    switchView("result");
  }

  function renderExamResult(reviewFilter) {
    if (!lastExamResult) return;
    const r = lastExamResult;
    const acc = r.total ? Math.round((r.correctCount / r.total) * 100) : 0;
    $("resScore").textContent = r.score;
    $("resMaxScore").textContent = r.maxScore;
    $("resSummary").textContent = `共 ${r.total} 题 · 答对 ${r.correctCount} 题 · 正确率 ${acc}% · 用时 ${formatDuration(r.elapsedSec)}`;
    $("resBreakdown").innerHTML = `
      <span class="res-chip">单选：${r.sCorrect} / ${r.sTotal}</span>
      <span class="res-chip">多选：${r.mCorrect} / ${r.mTotal}</span>
      <span class="res-chip">错题/未答：${r.total - r.correctCount}</span>
    `;

    $("resRetryWrongBtn").disabled = r.total - r.correctCount === 0;

    $("resChapterList").innerHTML = r.chapters.map((c) => {
      const pct = c.total ? Math.round((c.correct / c.total) * 100) : 0;
      return `
        <div class="ch-report-row">
          <span class="ch-report-name">${escapeHtml(c.title)}</span>
          <div class="ch-bar"><div class="ch-bar-fill" style="width:${pct}%"></div></div>
          <span class="ch-report-val">${c.correct} / ${c.total} (${pct}%)</span>
        </div>
      `;
    }).join("");

    document.querySelectorAll("[data-res-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.resFilter === reviewFilter);
    });

    const items = reviewFilter === "wrong" ? r.details.filter((d) => !d.isOk) : r.details;
    const listEl = $("resReviewList");
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-state"><h3>全部答对！</h3><p>本次测验没有错题，可以切换“全部题目”回看解析。</p></div>`;
      return;
    }

    listEl.innerHTML = items.map((d, idx) => {
      const q = QUESTION_MAP.get(d.qid);
      const optsHtml = d.order.map((origKey, i) => {
        const disp = DISPLAY_KEYS[i];
        const isAns = d.correctDisp.includes(disp);
        const isWrongPicked = !isAns && d.selectedDisp.includes(disp);
        const cls = isAns ? "is-ans" : isWrongPicked ? "is-user-wrong" : "";
        return `<div class="browse-opt ${cls}"><strong>${disp}.</strong> ${escapeHtml(q.options[origKey])}</div>`;
      }).join("");
      const userStr = d.selectedDisp.length ? d.selectedDisp.join("、") : "未作答";
      return `
        <article class="browse-card">
          <div class="browse-head">
            <div class="browse-meta">
              <span class="q-index">#${idx + 1}</span>
              <span class="q-type-pill ${q.type === "multi" ? "multi" : ""}">${q.type === "multi" ? "多选" : "单选"}</span>
              <span class="q-ch-pill">${escapeHtml(q.chapterShort)}</span>
              <span class="q-status-pill ${d.isOk ? "ok" : "err"}">${d.isOk ? "答对" : "答错 / 未答"}</span>
            </div>
          </div>
          <p class="browse-q">${escapeHtml(q.q)}</p>
          <div class="browse-opts">${optsHtml}</div>
          <div class="browse-ans-line">
            <span>正确答案：<strong style="color:var(--ok)">${d.correctDisp.join("、")}</strong></span>
            <span>你的选择：<strong style="color:${d.isOk ? "var(--ok)" : "var(--err)"}">${userStr}</strong></span>
          </div>
          ${q.note ? `<div class="browse-note">${escapeHtml(q.note)}</div>` : ""}
        </article>
      `;
    }).join("");
  }

  // ---------- 记录答题统计 ----------
  function recordAttempt(qid, isCorrect) {
    const prev = state.stats[qid] || { attempts: 0, correct: 0, wrong: 0, streak: 0, lastCorrect: false, inWrong: false, lastAt: 0 };
    prev.attempts += 1;
    prev.lastAt = Date.now();
    prev.lastCorrect = isCorrect;
    if (isCorrect) {
      prev.correct += 1;
      prev.streak += 1;
      state.currentStreak = (state.currentStreak || 0) + 1;
      const need = Number(state.prefs.graduateStreak);
      if (prev.inWrong && need > 0 && prev.streak >= need) {
        prev.inWrong = false;
      }
    } else {
      prev.wrong += 1;
      prev.streak = 0;
      prev.inWrong = true;
      state.currentStreak = 0;
    }
    state.stats[qid] = prev;
    saveState();
  }

  // ---------- 渲染刷题视图 ----------
  function renderPractice() {
    const isExam = session.mode === "exam";
    const isMemo = session.mode === "memorize";

    $("sessionBadge").textContent = session.title;
    $("sessionScope").textContent = session.scope;
    $("controlsStrip").classList.toggle("hidden", isExam);
    $("examTimer").classList.toggle("hidden", !(isExam && session.exam && session.exam.endAt));
    $("maskToggleWrap").classList.toggle("hidden", !isMemo);
    $("switchPracticeModeBtn").textContent = isMemo ? "切到刷题" : "切到背题";
    $("optShuffleOrder").checked = session.shuffleOrder;
    $("optShuffleChoices").checked = session.shuffleChoices;
    $("optMaskAnswer").checked = session.maskAnswer;

    document.querySelectorAll("#typeFilterPills .pill").forEach((p) => {
      p.classList.toggle("active", p.dataset.filter === session.filter);
    });

    const layout = document.querySelector(".practice-layout");
    layout.classList.toggle("sheet-collapsed", !state.prefs.sheetOpen);

    // 统计会话进度
    if (isExam) {
      const answeredCnt = session.ids.filter((id) => (session.selections[id] || []).length > 0).length;
      $("sessionStat").textContent = `已答 ${answeredCnt} / ${session.ids.length}`;
      $("sessionProgressFill").style.width = (session.ids.length ? (answeredCnt / session.ids.length) * 100 : 0) + "%";
    } else {
      let okCnt = 0, errCnt = 0;
      session.ids.forEach((id) => {
        const sub = session.submitted[id];
        if (sub) {
          if (sub.correct) okCnt += 1;
          else errCnt += 1;
        }
      });
      $("sessionStat").textContent = isMemo
        ? `已浏览 ${session.index + (session.ids.length ? 1 : 0)} / ${session.ids.length}`
        : `本次 对 ${okCnt} · 错 ${errCnt}`;
      const pct = session.ids.length ? ((session.index + 1) / session.ids.length) * 100 : 0;
      $("sessionProgressFill").style.width = pct + "%";
    }

    if (!session.ids.length) {
      $("practiceEmpty").classList.remove("hidden");
      $("questionCard").classList.add("hidden");
      $("submitExamBtn").style.display = "none";
      $("nextBtn").style.display = "none";
      $("prevBtn").style.display = "none";
      $("redoBtn").style.display = "none";
      $("practiceEmptyDesc").textContent =
        session.mode === "wrong" ? "错题本目前是空的，继续保持！" :
        session.mode === "fav" ? "还没有收藏任何题目，刷题时按 F 或点击「收藏」即可加入。" :
        "试试切换题型筛选（全部 / 单选 / 多选）或回到总览。";
      renderSheet();
      return;
    }

    $("practiceEmpty").classList.add("hidden");
    $("questionCard").classList.remove("hidden");
    $("prevBtn").style.display = "";
    $("redoBtn").style.display = isMemo ? "none" : "";

    const qid = session.ids[session.index];
    const q = QUESTION_MAP.get(qid);
    if (session.mode === "sequential" || session.mode === "chapter") {
      state.lastQid = q.id;
      saveState();
    }

    const order = getChoiceOrder(q);
    const origToDisp = (origKey) => DISPLAY_KEYS[order.indexOf(origKey)];
    const corDisp = getCorrectDisplayKeys(q);
    const selectedOrig = session.selections[q.id] || [];
    const selectedDisp = selectedOrig.map(origToDisp).filter(Boolean).sort();
    const sub = session.submitted[q.id] || null;
    const subSelectedDisp = sub ? (sub.selectedOrig || []).map(origToDisp).filter(Boolean).sort() : [];
    const isRevealed = isMemo && (!session.maskAnswer || !!session.revealed[q.id]);

    // Meta
    $("qIndexText").textContent = `${session.index + 1} / ${session.ids.length}`;
    const typePill = $("qTypePill");
    typePill.textContent = q.type === "multi" ? "多选题" : "单选题";
    typePill.classList.toggle("multi", q.type === "multi");
    $("qChapterPill").textContent = `${q.chapterShort} · ${q.type === "multi" ? "多选" : "单选"}第${q.num}题`;

    const st = getStat(q.id);
    const stPill = $("qStatusPill");
    if (!isExam && st && st.attempts > 0) {
      stPill.classList.remove("hidden", "ok", "err");
      if (st.inWrong) {
        stPill.classList.add("err");
        stPill.textContent = st.streak > 0 ? `错${st.wrong}次 · 已连对${st.streak}` : `错 ${st.wrong} 次`;
      } else {
        stPill.classList.add("ok");
        stPill.textContent = "已掌握";
      }
    } else {
      stPill.classList.add("hidden");
    }

    // Star
    const starred = !!state.favorites[q.id];
    $("starBtn").classList.toggle("starred", starred);
    $("starIcon").textContent = starred ? "★" : "☆";
    $("starLabel").textContent = starred ? "已收藏" : "收藏";

    // Stem
    $("qStem").textContent = q.q;

    // Options
    const optList = $("optionsList");
    const locked = (!isExam && !!sub) || (isMemo && !session.maskAnswer);

    optList.innerHTML = order.map((origKey, idx) => {
      const disp = DISPLAY_KEYS[idx];
      const isSel = selectedOrig.includes(origKey);
      const isAns = q.answer.includes(origKey);
      let cls = "";
      let badge = "";

      if (isMemo) {
        if (isRevealed && isAns) {
          cls = "correct";
          badge = `<span class="opt-badge">正确答案</span>`;
        } else if (isSel && !isRevealed) {
          cls = "selected";
        }
      } else if (sub && !isExam) {
        if (isAns && isSel) {
          cls = "correct";
          badge = `<span class="opt-badge">选对</span>`;
        } else if (isAns && !isSel) {
          if (q.type === "multi" && selectedOrig.length > 0) {
            cls = "missed";
            badge = `<span class="opt-badge">漏选</span>`;
          } else {
            cls = "correct";
            badge = `<span class="opt-badge">正确</span>`;
          }
        } else if (!isAns && isSel) {
          cls = "wrong";
          badge = `<span class="opt-badge">误选</span>`;
        }
      } else if (isSel) {
        cls = "selected";
      }

      return `
        <button class="option-item ${cls}" type="button" data-orig="${origKey}" ${locked ? "disabled" : ""}>
          <span class="opt-key">${disp}</span>
          <span class="opt-text">${escapeHtml(q.options[origKey])}</span>
          ${badge}
        </button>
      `;
    }).join("");

    optList.querySelectorAll(".option-item").forEach((btn) => {
      btn.addEventListener("click", () => handleSelectOptionByOrig(q, btn.dataset.orig));
    });

    // Submit / hint row
    const hintEl = $("qHint");
    const submitBtn = $("submitAnswerBtn");
    const revealBtn = $("revealBtn");

    if (isMemo) {
      submitBtn.classList.add("hidden");
      if (session.maskAnswer && !isRevealed) {
        hintEl.textContent = "先在脑海回忆答案，或点「显示答案」核对";
        revealBtn.classList.remove("hidden");
        revealBtn.textContent = "显示答案 (S)";
      } else if (session.maskAnswer && isRevealed) {
        hintEl.textContent = "已显示答案，按 Enter 或 → 切下一题";
        revealBtn.classList.remove("hidden");
        revealBtn.textContent = "重新遮罩 (S)";
      } else {
        hintEl.textContent = "背题模式已高亮答案；勾选「遮罩自测」可先回忆";
        revealBtn.classList.add("hidden");
      }
    } else if (isExam) {
      submitBtn.classList.add("hidden");
      revealBtn.classList.add("hidden");
      hintEl.textContent = q.type === "multi"
        ? `多选题（${session.exam.multiScore}分）· 当前已选：${selectedDisp.length ? selectedDisp.join("、") : "未选"}`
        : `单选题（${session.exam.singleScore}分）· 点击选项即可作答`;
    } else if (sub) {
      submitBtn.classList.add("hidden");
      revealBtn.classList.add("hidden");
      hintEl.textContent = "按 Enter 或 → 进入下一题";
    } else if (q.type === "multi") {
      submitBtn.classList.remove("hidden");
      submitBtn.disabled = selectedDisp.length === 0;
      revealBtn.classList.remove("hidden");
      revealBtn.textContent = "直接看答案 (S)";
      hintEl.textContent = selectedDisp.length
        ? `已选 ${selectedDisp.join("、")}，选完后点确认或按 Enter`
        : "本题为多选题，请选择所有正确项后提交";
    } else {
      submitBtn.classList.add("hidden");
      revealBtn.classList.remove("hidden");
      revealBtn.textContent = "直接看答案 (S)";
      hintEl.textContent = "点击选项立即判定（也可按 A-D / 1-4）";
    }

    // Feedback box
    const fb = $("feedbackBox");
    if (!isExam && (sub || isRevealed)) {
      fb.classList.remove("hidden", "is-correct", "is-wrong", "is-memo");
      const origHint = session.shuffleChoices
        ? ` <span class="muted">（原题：${q.answer.join("、")}）</span>`
        : "";
      $("feedbackAns").innerHTML = `答案：${corDisp.map((k) => `<span class="ans-letter">${k}</span>`).join("")}${origHint}`;

      if (isMemo) {
        fb.classList.add("is-memo");
        $("feedbackTitle").textContent = "参考答案";
        $("feedbackDetail").classList.add("hidden");
      } else if (sub.correct) {
        fb.classList.add("is-correct");
        $("feedbackTitle").textContent = "✓ 回答正确";
        $("feedbackDetail").classList.add("hidden");
      } else {
        fb.classList.add("is-wrong");
        $("feedbackTitle").textContent = sub.skipped ? "已查看参考答案" : "✗ 回答有误";
        if (!sub.skipped && q.type === "multi" && state.prefs.multiPartialTip) {
          const missed = corDisp.filter((k) => !subSelectedDisp.includes(k));
          const extra = subSelectedDisp.filter((k) => !corDisp.includes(k));
          const msgs = [];
          if (missed.length) msgs.push(`漏选：${missed.join("、")}`);
          if (extra.length) msgs.push(`误选：${extra.join("、")}`);
          if (msgs.length) {
            $("feedbackDetail").textContent = msgs.join(" · ");
            $("feedbackDetail").classList.remove("hidden");
          } else {
            $("feedbackDetail").classList.add("hidden");
          }
        } else if (!sub.skipped) {
          $("feedbackDetail").textContent = `你的选择：${subSelectedDisp.join("、") || "未作答"}`;
          $("feedbackDetail").classList.remove("hidden");
        } else {
          $("feedbackDetail").classList.add("hidden");
        }
      }

      if (q.note) {
        $("sourceNote").textContent = q.note;
        $("sourceNote").classList.remove("hidden");
      } else {
        $("sourceNote").classList.add("hidden");
      }
    } else {
      fb.classList.add("hidden");
    }

    // Memo
    $("memoBox").classList.toggle("hidden", isExam);
    const memoVal = state.memos[q.id] || "";
    const memoEl = $("memoInput");
    if (memoEl.dataset.qid !== q.id) {
      memoEl.value = memoVal;
      memoEl.dataset.qid = q.id;
      $("memoSaved").textContent = memoVal ? "已保存" : "自动保存";
    }

    // Footer buttons
    $("prevBtn").disabled = session.index === 0;
    const isLast = session.index === session.ids.length - 1;
    if (isExam) {
      $("nextBtn").style.display = isLast ? "none" : "";
      $("submitExamBtn").style.display = "";
      $("submitExamBtn").textContent = isLast ? "交卷看成绩" : "提前交卷";
    } else {
      $("submitExamBtn").style.display = "none";
      $("nextBtn").style.display = "";
      $("nextBtn").disabled = isLast;
      $("nextBtn").textContent = isLast ? "已到最后一题" : "下一题 →";
    }

    renderSheet();
  }

  function renderSheet() {
    const grid = $("sheetGrid");
    const ids = session.ids;
    const isExam = session.mode === "exam";
    let doneCount = 0;

    grid.innerHTML = ids.map((id, i) => {
      const classes = ["sheet-num"];
      if (i === session.index) classes.push("current");
      if (state.favorites[id]) classes.push("starred");
      if (isExam) {
        if ((session.selections[id] || []).length > 0) {
          classes.push("answered");
          doneCount += 1;
        }
      } else if (session.submitted[id]) {
        classes.push(session.submitted[id].correct ? "ok" : "err");
        doneCount += 1;
      }
      return `<button class="${classes.join(" ")}" type="button" data-jump="${i}">${i + 1}</button>`;
    }).join("");

    $("sheetProgressText").textContent = `${doneCount} / ${ids.length}`;

    grid.querySelectorAll("[data-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        clearTimeout(autoNextTimer);
        session.index = Number(btn.dataset.jump);
        renderPractice();
      });
    });

    const curBtn = grid.querySelector(".sheet-num.current");
    if (curBtn) curBtn.scrollIntoView({ block: "nearest" });
  }

  // ---------- 答题交互 ----------
  function handleSelectOptionByOrig(q, origKey) {
    if (!origKey) return;
    if (session.mode === "memorize") return;
    if (session.mode !== "exam" && session.submitted[q.id]) return;

    if (q.type === "single") {
      session.selections[q.id] = [origKey];
      if (session.mode === "exam") {
        renderPractice();
      } else {
        evaluateQuestion(q, false);
      }
    } else {
      const prev = session.selections[q.id] || [];
      const idx = prev.indexOf(origKey);
      if (idx >= 0) prev.splice(idx, 1);
      else prev.push(origKey);
      prev.sort();
      session.selections[q.id] = prev;
      renderPractice();
    }
  }

  function handleSelectOptionByDisp(q, dispKey) {
    const order = getChoiceOrder(q);
    const idx = DISPLAY_KEYS.indexOf(dispKey);
    if (idx >= 0 && order[idx]) {
      handleSelectOptionByOrig(q, order[idx]);
    }
  }

  function evaluateQuestion(q, skipped) {
    const selOrig = (session.selections[q.id] || []).slice().sort();
    const corOrig = q.answer.slice().sort();
    const correct = !skipped && arraysEqual(selOrig, corOrig);
    session.submitted[q.id] = { correct, selectedOrig: selOrig, skipped: !!skipped };
    if (!skipped) recordAttempt(q.id, correct);
    renderPractice();

    if (correct && q.type === "single" && state.prefs.autoNext && session.index < session.ids.length - 1) {
      clearTimeout(autoNextTimer);
      autoNextTimer = setTimeout(() => {
        if (activeView === "practice" && session.ids[session.index] === q.id) {
          goNext();
        }
      }, 700);
    }
  }

  function toggleReveal() {
    if (!session.ids.length) return;
    const q = QUESTION_MAP.get(session.ids[session.index]);
    if (session.mode === "memorize") {
      session.revealed[q.id] = !session.revealed[q.id];
      renderPractice();
    } else if (session.mode !== "exam" && !session.submitted[q.id]) {
      evaluateQuestion(q, true);
    }
  }

  function goPrev() {
    clearTimeout(autoNextTimer);
    if (session.index > 0) {
      session.index -= 1;
      renderPractice();
    }
  }

  function goNext() {
    clearTimeout(autoNextTimer);
    if (session.index < session.ids.length - 1) {
      session.index += 1;
      renderPractice();
    }
  }

  function toggleFavorite(qid) {
    if (!qid) return;
    if (state.favorites[qid]) {
      delete state.favorites[qid];
      showToast("已取消收藏");
    } else {
      state.favorites[qid] = true;
      showToast("已加入收藏夹");
    }
    saveState();
    if (activeView === "practice") renderPractice();
    if (activeView === "search") renderSearchResultsOnly();
  }

  // ---------- 搜题与浏览 ----------
  function initSearchFilters() {
    const chBox = $("searchChapterFilters");
    chBox.innerHTML = `<button class="pill active" data-sch="all" type="button">全部章节</button>` +
      CHAPTERS.map((ch) => `<button class="pill" data-sch="${ch.id}" type="button">${escapeHtml(ch.shortTitle)}</button>`).join("");

    chBox.querySelectorAll("[data-sch]").forEach((btn) => {
      btn.addEventListener("click", () => {
        searchState.chapter = btn.dataset.sch;
        searchState.limit = 40;
        chBox.querySelectorAll(".pill").forEach((p) => p.classList.toggle("active", p === btn));
        renderSearch();
      });
    });

    document.querySelectorAll("#searchTagFilters [data-stag]").forEach((btn) => {
      btn.addEventListener("click", () => {
        searchState.tag = btn.dataset.stag;
        searchState.limit = 40;
        document.querySelectorAll("#searchTagFilters .pill").forEach((p) => p.classList.toggle("active", p === btn));
        renderSearch();
      });
    });
  }

  function renderSearch() {
    const query = ($("searchInput").value || "").trim();
    searchState.query = query;
    searchState.showAns = $("searchShowAns").checked;
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);

    const filtered = ALL_QUESTIONS.filter((q) => {
      if (searchState.chapter !== "all" && q.chapterId !== searchState.chapter) return false;
      if (searchState.tag === "single" && q.type !== "single") return false;
      if (searchState.tag === "multi" && q.type !== "multi") return false;
      if (searchState.tag === "wrong" && !isInWrong(q.id)) return false;
      if (searchState.tag === "star" && !state.favorites[q.id]) return false;
      if (searchState.tag === "note" && !q.note) return false;
      if (searchState.tag === "memo" && !(state.memos[q.id] || "").trim()) return false;

      if (tokens.length) {
        const hay = [
          q.q,
          ...Object.values(q.options),
          q.note || "",
          state.memos[q.id] || "",
          q.chapterTitle
        ].join(" ").toLowerCase();
        return tokens.every((t) => hay.includes(t));
      }
      return true;
    });

    searchState.filteredIds = filtered.map((q) => q.id);
    $("searchCountText").textContent = `找到 ${filtered.length} 题${filtered.length > searchState.limit ? `（当前显示前 ${searchState.limit} 题）` : ""}`;
    $("searchPracticeBtn").disabled = filtered.length === 0;
    renderSearchResultsOnly();
  }

  function renderSearchResultsOnly() {
    const listEl = $("searchResultList");
    const ids = searchState.filteredIds.slice(0, searchState.limit);
    if (!ids.length) {
      listEl.innerHTML = `<div class="empty-state"><h3>没有匹配的题目</h3><p>换个关键词或清空筛选条件试试。</p></div>`;
      $("loadMoreWrap").classList.add("hidden");
      return;
    }

    listEl.innerHTML = ids.map((id) => {
      const q = QUESTION_MAP.get(id);
      const starred = !!state.favorites[q.id];
      const memo = (state.memos[q.id] || "").trim();
      const optsHtml = DISPLAY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(q.options, k)).map((k) => {
        const isAns = searchState.showAns && q.answer.includes(k);
        return `<div class="browse-opt ${isAns ? "is-ans" : ""}"><strong>${k}.</strong> ${highlightText(q.options[k], searchState.query)}</div>`;
      }).join("");

      return `
        <article class="browse-card">
          <div class="browse-head">
            <div class="browse-meta">
              <span class="q-type-pill ${q.type === "multi" ? "multi" : ""}">${q.type === "multi" ? "多选" : "单选"}</span>
              <span class="q-ch-pill">${escapeHtml(q.chapterShort)} · 第${q.num}题</span>
              ${isInWrong(q.id) ? `<span class="q-status-pill err">错题</span>` : isMastered(q.id) ? `<span class="q-status-pill ok">已掌握</span>` : ""}
            </div>
            <div class="browse-meta">
              <button class="star-btn ${starred ? "starred" : ""}" data-bstar="${q.id}" type="button">${starred ? "★ 已收藏" : "☆ 收藏"}</button>
              <button class="ghost-btn" data-bjump="${q.id}" type="button">刷这题 →</button>
            </div>
          </div>
          <p class="browse-q">${highlightText(q.q, searchState.query)}</p>
          <div class="browse-opts">${optsHtml}</div>
          ${searchState.showAns ? `<div class="browse-ans-line"><span>答案：<strong style="color:var(--ok)">${q.answer.join("、")}</strong></span></div>` : ""}
          ${q.note ? `<div class="browse-note">${highlightText(q.note, searchState.query)}</div>` : ""}
          ${memo ? `<div class="browse-memo">我的笔记：${highlightText(memo, searchState.query)}</div>` : ""}
        </article>
      `;
    }).join("");

    listEl.querySelectorAll("[data-bstar]").forEach((btn) => {
      btn.addEventListener("click", () => toggleFavorite(btn.dataset.bstar));
    });
    listEl.querySelectorAll("[data-bjump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        startSession({
          mode: "search",
          title: "检索练习",
          scope: searchState.query ? `关键词：${searchState.query}` : "筛选结果",
          baseIds: searchState.filteredIds,
          startQid: btn.dataset.bjump
        });
      });
    });

    $("loadMoreWrap").classList.toggle("hidden", searchState.filteredIds.length <= searchState.limit);
  }

  // ---------- 速查视图 ----------
  function renderNotes() {
    const compareEl = $("notesComparePanel");
    if (!compareEl.childElementCount) {
      compareEl.innerHTML = STUDY_NOTES.comparisons.map((card) => `
        <article class="compare-card">
          <div class="compare-head">
            <h3>${escapeHtml(card.title)}</h3>
            <span class="mode-tag">${escapeHtml(card.tag)}</span>
          </div>
          <table class="compare-table">
            <tbody>
              ${card.rows.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`).join("")}
            </tbody>
          </table>
        </article>
      `).join("");
    }

    const tlEl = $("notesTimelinePanel");
    if (!tlEl.childElementCount) {
      tlEl.innerHTML = STUDY_NOTES.timeline.map((item) => `
        <article class="tl-item">
          <div>
            <span class="tl-year">${escapeHtml(item.year)}</span>
            <h3 class="tl-title">${escapeHtml(item.title)}</h3>
            <p class="tl-desc">${escapeHtml(item.desc)}</p>
          </div>
          <button class="ghost-btn" data-tl-ch="${item.ch}" type="button" style="flex-shrink:0;">刷本章 →</button>
        </article>
      `).join("");

      tlEl.querySelectorAll("[data-tl-ch]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const ch = CHAPTER_MAP.get(btn.dataset.tlCh);
          if (!ch) return;
          startSession({
            mode: "chapter",
            title: "分章练习",
            scope: ch.shortTitle,
            chapterId: ch.id,
            baseIds: ch.questions.map((q) => q.id)
          });
        });
      });
    }
  }

  // ---------- 设置与导出导入 ----------
  function openSettingsModal() {
    $("prefAutoNext").checked = !!state.prefs.autoNext;
    $("prefGraduateStreak").value = String(state.prefs.graduateStreak);
    $("prefMultiPartialTip").checked = !!state.prefs.multiPartialTip;
    $("resetConfirm").classList.add("hidden");
    $("settingsFeedback").classList.add("hidden");
    $("settingsModal").classList.remove("hidden");
  }

  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function exportProgressJson() {
    const payload = {
      app: "modern-history-quiz-2022",
      exportedAt: new Date().toISOString(),
      data: state
    };
    downloadFile(JSON.stringify(payload, null, 2), "近现代史刷题记录备份.json", "application/json;charset=utf-8");
    showSettingsFeedback("已导出学习记录 JSON 文件");
  }

  function importProgressJson(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const incoming = parsed && parsed.data ? parsed.data : parsed;
        if (!incoming || typeof incoming !== "object" || !incoming.stats) {
          throw new Error("invalid");
        }
        const base = defaultState();
        state = {
          ...base,
          ...incoming,
          prefs: { ...base.prefs, ...(incoming.prefs || {}) }
        };
        saveState();
        applyTheme();
        renderHome();
        showSettingsFeedback("已成功导入学习记录");
      } catch {
        showSettingsFeedback("导入失败：请选择本工具导出的 .json 备份文件", true);
      }
    };
    reader.readAsText(file, "utf-8");
  }

  function exportWrongTxt() {
    const wrongIds = getWrongIds();
    if (!wrongIds.length) {
      showSettingsFeedback("当前错题本为空，无需导出", true);
      return;
    }
    const lines = ["中国近现代史纲要（2022版）· 错题清单", `导出时间：${new Date().toLocaleString("zh-CN")}`, `共 ${wrongIds.length} 题`, ""];
    wrongIds.forEach((id, i) => {
      const q = QUESTION_MAP.get(id);
      const st = getStat(id);
      lines.push(`${i + 1}. [${q.chapterShort} · ${q.type === "multi" ? "多选" : "单选"}第${q.num}题 · 错${st ? st.wrong : 0}次] ${q.q}`);
      DISPLAY_KEYS.forEach((k) => {
        if (q.options[k]) lines.push(`   ${k}. ${q.options[k]}`);
      });
      lines.push(`   参考答案：${q.answer.join("、")}`);
      if (q.note) lines.push(`   ${q.note}`);
      if (state.memos[id]) lines.push(`   我的笔记：${state.memos[id]}`);
      lines.push("");
    });
    downloadFile(lines.join("\n"), "近现代史错题清单.txt", "text/plain;charset=utf-8");
    showSettingsFeedback(`已导出 ${wrongIds.length} 道错题`);
  }

  function showSettingsFeedback(msg, isErr) {
    const el = $("settingsFeedback");
    el.textContent = msg;
    el.style.color = isErr ? "var(--err)" : "var(--ok)";
    el.classList.remove("hidden");
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $("brandBtn").addEventListener("click", () => switchView("home"));

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.dataset.view;
        if (view === "practice" && !session.ids.length && activeView !== "practice") {
          startSession({
            mode: "sequential",
            title: "顺序刷题",
            scope: "全部章节",
            baseIds: ALL_QUESTIONS.map((q) => q.id),
            startQid: state.lastQid
          });
        } else {
          switchView(view);
        }
      });
    });

    $("themeToggle").addEventListener("click", () => {
      state.prefs.theme = state.prefs.theme === "dark" ? "light" : "dark";
      applyTheme();
      saveState();
    });

    $("settingsBtn").addEventListener("click", openSettingsModal);

    $("dismissNotice").addEventListener("click", () => {
      state.prefs.dismissNotice = true;
      saveState();
      $("noticeBanner").classList.add("hidden");
    });

    // Home quick actions
    $("btnResume").addEventListener("click", () => {
      startSession({
        mode: "sequential",
        title: "顺序刷题",
        scope: "全部章节",
        baseIds: ALL_QUESTIONS.map((q) => q.id),
        startQid: state.lastQid,
        shuffleChoices: state.prefs.shuffleChoices
      });
    });

    $("btnWeak").addEventListener("click", startWeakSession);

    $("btnShuffle").addEventListener("click", () => {
      startSession({
        mode: "shuffle",
        title: "随机乱序",
        scope: "全部章节",
        baseIds: ALL_QUESTIONS.map((q) => q.id),
        shuffleOrder: true,
        shuffleChoices: true
      });
    });

    $("btnMemorizeAll").addEventListener("click", () => {
      startSession({
        mode: "memorize",
        title: "背题速记",
        scope: "全部章节",
        baseIds: ALL_QUESTIONS.map((q) => q.id),
        maskAnswer: false
      });
    });

    $("btnOpenExam").addEventListener("click", openExamModal);

    $("btnWrong").addEventListener("click", () => {
      const ids = getWrongIds();
      startSession({
        mode: "wrong",
        title: "错题本",
        scope: "待巩固错题",
        baseIds: ids
      });
    });

    $("btnFav").addEventListener("click", () => {
      const ids = getFavIds();
      startSession({
        mode: "fav",
        title: "收藏夹",
        scope: "我收藏的题目",
        baseIds: ids
      });
    });

    $("btnGoNotes").addEventListener("click", () => switchView("notes"));

    // Practice toolbar
    $("exitSessionBtn").addEventListener("click", () => {
      if (session.mode === "exam" && session.exam) {
        if (!window.confirm("模拟测验进行中，退出将放弃本次成绩，确定返回总览吗？")) return;
        stopExamTimer();
        session.exam = null;
      }
      switchView("home");
    });

    $("toggleSheetBtn").addEventListener("click", () => {
      state.prefs.sheetOpen = !state.prefs.sheetOpen;
      saveState();
      renderPractice();
    });

    $("closeSheetBtn").addEventListener("click", () => {
      state.prefs.sheetOpen = false;
      saveState();
      renderPractice();
    });

    document.querySelectorAll("#typeFilterPills .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        session.filter = btn.dataset.filter;
        applySessionFilter(true);
        renderPractice();
      });
    });

    $("optShuffleOrder").addEventListener("change", (e) => {
      session.shuffleOrder = e.target.checked;
      applySessionFilter(true);
      renderPractice();
    });

    $("optShuffleChoices").addEventListener("change", (e) => {
      session.shuffleChoices = e.target.checked;
      state.prefs.shuffleChoices = e.target.checked;
      session.choiceMaps = {};
      saveState();
      renderPractice();
    });

    $("optMaskAnswer").addEventListener("change", (e) => {
      session.maskAnswer = e.target.checked;
      session.revealed = {};
      renderPractice();
    });

    $("switchPracticeModeBtn").addEventListener("click", () => {
      if (session.mode === "memorize") {
        session.mode = session.chapterId ? "chapter" : "sequential";
        session.title = session.chapterId ? "分章练习" : "顺序刷题";
      } else {
        session.mode = "memorize";
        session.title = "背题速记";
      }
      renderPractice();
    });

    $("emptyBackBtn").addEventListener("click", () => switchView("home"));

    // Question card buttons
    $("starBtn").addEventListener("click", () => {
      if (session.ids.length) toggleFavorite(session.ids[session.index]);
    });

    $("submitAnswerBtn").addEventListener("click", () => {
      if (!session.ids.length) return;
      const q = QUESTION_MAP.get(session.ids[session.index]);
      if ((session.selections[q.id] || []).length > 0) evaluateQuestion(q, false);
    });

    $("revealBtn").addEventListener("click", toggleReveal);

    $("prevBtn").addEventListener("click", goPrev);
    $("nextBtn").addEventListener("click", goNext);

    $("redoBtn").addEventListener("click", () => {
      if (!session.ids.length) return;
      const qid = session.ids[session.index];
      delete session.selections[qid];
      delete session.submitted[qid];
      renderPractice();
    });

    $("submitExamBtn").addEventListener("click", submitExam);

    // Personal memo autosave
    let memoTimer = null;
    $("memoInput").addEventListener("input", (e) => {
      const qid = e.target.dataset.qid;
      if (!qid) return;
      $("memoSaved").textContent = "保存中…";
      clearTimeout(memoTimer);
      memoTimer = setTimeout(() => {
        const val = e.target.value.trim();
        if (val) state.memos[qid] = val;
        else delete state.memos[qid];
        saveState();
        $("memoSaved").textContent = val ? "已保存" : "自动保存";
      }, 280);
    });

    // Result view
    $("resRetryWrongBtn").addEventListener("click", () => {
      if (!lastExamResult) return;
      const wrongIds = lastExamResult.details.filter((d) => !d.isOk).map((d) => d.qid);
      if (!wrongIds.length) return;
      startSession({
        mode: "wrong",
        title: "测验错题重刷",
        scope: `共 ${wrongIds.length} 题`,
        baseIds: wrongIds
      });
    });
    $("resNewExamBtn").addEventListener("click", openExamModal);
    $("resHomeBtn").addEventListener("click", () => switchView("home"));
    document.querySelectorAll("[data-res-filter]").forEach((btn) => {
      btn.addEventListener("click", () => renderExamResult(btn.dataset.resFilter));
    });

    // Search view
    $("searchInput").addEventListener("input", () => {
      searchState.limit = 40;
      renderSearch();
    });
    $("searchShowAns").addEventListener("change", renderSearch);
    $("searchPracticeBtn").addEventListener("click", () => {
      if (!searchState.filteredIds.length) return;
      startSession({
        mode: "search",
        title: "检索练习",
        scope: searchState.query ? `关键词：${searchState.query}` : "筛选结果",
        baseIds: searchState.filteredIds
      });
    });
    $("loadMoreBtn").addEventListener("click", () => {
      searchState.limit += 60;
      renderSearch();
    });

    // Notes tabs
    document.querySelectorAll("#notesTabPills [data-ntab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset.ntab;
        document.querySelectorAll("#notesTabPills .pill").forEach((p) => p.classList.toggle("active", p === btn));
        $("notesComparePanel").classList.toggle("hidden", tab !== "compare");
        $("notesTimelinePanel").classList.toggle("hidden", tab !== "timeline");
      });
    });

    // Modals close
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => $(btn.dataset.close).classList.add("hidden"));
    });
    document.querySelectorAll(".modal-backdrop").forEach((bd) => {
      bd.addEventListener("click", (e) => {
        if (e.target === bd) bd.classList.add("hidden");
      });
    });

    $("startExamConfirmBtn").addEventListener("click", startExamFromModal);

    // Settings
    $("prefAutoNext").addEventListener("change", (e) => {
      state.prefs.autoNext = e.target.checked;
      saveState();
    });
    $("prefGraduateStreak").addEventListener("change", (e) => {
      state.prefs.graduateStreak = Number(e.target.value);
      saveState();
    });
    $("prefMultiPartialTip").addEventListener("change", (e) => {
      state.prefs.multiPartialTip = e.target.checked;
      saveState();
    });
    $("exportProgressBtn").addEventListener("click", exportProgressJson);
    $("importProgressInput").addEventListener("change", (e) => {
      importProgressJson(e.target.files[0]);
      e.target.value = "";
    });
    $("exportWrongTxtBtn").addEventListener("click", exportWrongTxt);

    $("resetTriggerBtn").addEventListener("click", () => {
      $("resetConfirm").classList.remove("hidden");
    });
    $("resetCancelBtn").addEventListener("click", () => {
      $("resetConfirm").classList.add("hidden");
    });
    $("resetConfirmBtn").addEventListener("click", () => {
      stopExamTimer();
      const keepTheme = state.prefs.theme;
      state = defaultState();
      state.prefs.theme = keepTheme;
      saveState();
      session.selections = {};
      session.submitted = {};
      session.revealed = {};
      session.exam = null;
      const memoEl = $("memoInput");
      memoEl.dataset.qid = "";
      memoEl.value = "";
      $("resetConfirm").classList.add("hidden");
      showSettingsFeedback("已清空全部刷题记录");
      renderHome();
      if (activeView === "practice") renderPractice();
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        $("examModal").classList.add("hidden");
        $("settingsModal").classList.add("hidden");
        if (document.activeElement && document.activeElement.id === "memoInput") {
          document.activeElement.blur();
        }
        return;
      }

      if (activeView !== "practice") return;
      if (!$("examModal").classList.contains("hidden") || !$("settingsModal").classList.contains("hidden")) return;
      const tag = document.activeElement ? document.activeElement.tagName : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (!session.ids.length) return;

      const q = QUESTION_MAP.get(session.ids[session.index]);
      const k = e.key.toUpperCase();

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goNext();
      } else if (k === "F") {
        e.preventDefault();
        toggleFavorite(q.id);
      } else if (k === "S") {
        e.preventDefault();
        toggleReveal();
      } else if (["A", "B", "C", "D"].includes(k)) {
        e.preventDefault();
        handleSelectOptionByDisp(q, k);
      } else if (["1", "2", "3", "4"].includes(k)) {
        e.preventDefault();
        handleSelectOptionByDisp(q, DISPLAY_KEYS[Number(k) - 1]);
      } else if (e.key === "Enter" || e.key === " ") {
        if (tag === "BUTTON") return;
        e.preventDefault();
        if (session.mode === "memorize") {
          if (session.maskAnswer && !session.revealed[q.id]) toggleReveal();
          else goNext();
        } else if (session.mode === "exam") {
          if (session.index < session.ids.length - 1) goNext();
        } else if (session.submitted[q.id]) {
          goNext();
        } else if (q.type === "multi" && (session.selections[q.id] || []).length > 0) {
          evaluateQuestion(q, false);
        }
      }
    });
  }

  // ---------- 初始化 ----------
  applyTheme();
  initSearchFilters();
  bindEvents();
  renderHome();
})();
