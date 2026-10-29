/* Mirevale — all behaviour. Small init functions, run on DOMContentLoaded. */
"use strict";

const PRODUCTS = [
  { id: "nocturne",  name: "Nocturne",      family: "Floral", basePrice: 185, notes: "Night cereus, pear skin, white musk", img: "assets/img/scent-nocturne.png" },
  { id: "verdigris", name: "Verdigris",     family: "Green",  basePrice: 165, notes: "Fig leaf, oakmoss, wet stone",        img: "assets/img/scent-verdigris.png" },
  { id: "ember",     name: "Ember Vespers", family: "Amber",  basePrice: 210, notes: "Frankincense, red orchid, smoked cedar", img: "assets/img/scent-ember.png" },
  { id: "discovery", name: "Discovery Set", family: "Floral", basePrice: 95,  notes: "Four 2 ml decants of the house",     img: "assets/img/texture.png" }
];

const ARTICLES = [
  {
    meta: "Field notes · 4 min read",
    title: "Why moonflowers only bloom for one night",
    body: [
      "The moonflower (Ipomoea alba) keeps its bud furled all day, tight as a fist. Only after the last light leaves the glasshouse does it unwind — and it has roughly one night before the petals curl and fall.",
      "That single night sets our whole calendar. In July we pick in shifts between midnight and three, when the scent is at its coolest and brightest. What we miss, we lose; there is no second bloom to fall back on."
    ]
  },
  {
    meta: "Atelier · 6 min read",
    title: "Inside eleven nights of distillation",
    body: [
      "A Mirevale essence is not rushed through steel columns. The copper stills run at low heat for eleven consecutive nights, each night's distillate tasted and logged before the next begins.",
      "By the fifth night the green edges soften; by the ninth the resinous heart arrives. On the eleventh night we stop — not because the plant is spent, but because the essence has learned to speak quietly."
    ]
  },
  {
    meta: "Rituals · 3 min read",
    title: "The quiet art of layering scent",
    body: [
      "Layering is not about wearing two perfumes at once. It is about one scent's base meeting another's heart: Verdigris under Nocturne turns the pear skin greener; Ember Vespers over either leaves a dusk-like trail.",
      "Start with the heavier scent on pulse points, let it settle for ten minutes, then mist the lighter one once, from a distance. Two mists are almost always more than enough."
    ]
  }
];

const CURRENCIES = {
  EUR: { rate: 1,    locale: "de-IE", label: "EUR €" },
  USD: { rate: 1.08, locale: "en-US", label: "USD $" },
  GBP: { rate: 0.86, locale: "en-GB", label: "GBP £" }
};
const state = { currency: "EUR", bag: 0 };

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const productById = (id) => PRODUCTS.find((p) => p.id === id);

/* keeps Tab focus inside a dialog; returns a release function */
function trapFocus(container) {
  const handler = (e) => {
    if (e.key !== "Tab") return;
    const focusables = $$("button, input, select, a[href]", container).filter((el) => !el.hidden && !el.closest("[hidden]"));
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  container.addEventListener("keydown", handler);
  return () => container.removeEventListener("keydown", handler);
}

/* ---------------- prices ---------------- */
function formatPrice(baseEur) {
  const c = CURRENCIES[state.currency];
  return new Intl.NumberFormat(c.locale, {
    style: "currency", currency: state.currency, maximumFractionDigits: 0
  }).format(baseEur * c.rate);
}

function renderPrices() {
  $$("[data-base-price]").forEach((el) => {
    const base = Number(el.dataset.basePrice);
    const card = el.closest(".card");
    const sizeSel = card ? $("[data-size]", card) : null;
    const mult = sizeSel ? Number(sizeSel.value) : 1;
    el.textContent = formatPrice(base * mult);
  });
  $("#currency-label").textContent = CURRENCIES[state.currency].label;
}

function initCurrency() {
  $$("[data-currency]").forEach((btn) => {
    btn.setAttribute("aria-current", String(btn.dataset.currency === state.currency));
    btn.addEventListener("click", () => {
      state.currency = btn.dataset.currency;
      $$("[data-currency]").forEach((b) => b.setAttribute("aria-current", String(b === btn)));
      renderPrices();
      closeAllDropdowns();
    });
  });
  $$("[data-size]").forEach((sel) => sel.addEventListener("change", renderPrices));
}

/* ---------------- header ---------------- */
function initHeader() {
  const header = $("#site-header");
  const onScroll = () => header.classList.toggle("scrolled", window.scrollY > 24);
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });

  $("#back-top").addEventListener("click", () => window.scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" }));
  $("#bag-open").addEventListener("click", () => {
    toast(state.bag ? `Your bag holds <em>${state.bag}</em> item${state.bag === 1 ? "" : "s"}. Checkout opens with the full boutique.` : "Your bag is empty — the collection awaits.");
  });
  $$("[data-social]").forEach((a) => a.addEventListener("click", (e) => {
    e.preventDefault();
    toast(`Mirevale on ${a.dataset.social} — demo link in this preview.`);
  }));
}

/* ---------------- dropdowns ---------------- */
let hoverCloseTimer = null;

function closeAllDropdowns() {
  $$("[data-dropdown].is-open").forEach((item) => {
    item.classList.remove("is-open");
    $("[data-dropdown-trigger]", item).setAttribute("aria-expanded", "false");
  });
}

function openDropdown(item) {
  closeAllDropdowns();
  item.classList.add("is-open");
  $("[data-dropdown-trigger]", item).setAttribute("aria-expanded", "true");
}

function initDropdowns() {
  $$("[data-dropdown]").forEach((item) => {
    const trigger = $("[data-dropdown-trigger]", item);
    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (item.classList.contains("is-open")) {
        item.classList.remove("is-open");
        trigger.setAttribute("aria-expanded", "false");
      } else {
        openDropdown(item);
      }
    });
    // hover-open on desktop pointers
    item.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "mouse" || !window.matchMedia("(min-width: 900px)").matches) return;
      clearTimeout(hoverCloseTimer);
      openDropdown(item);
    });
    item.addEventListener("pointerleave", (e) => {
      if (e.pointerType !== "mouse") return;
      hoverCloseTimer = setTimeout(() => {
        item.classList.remove("is-open");
        trigger.setAttribute("aria-expanded", "false");
      }, 250);
    });
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest("[data-dropdown]")) closeAllDropdowns();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const open = $("[data-dropdown].is-open");
    if (!open) return;
    closeAllDropdowns();
    $("[data-dropdown-trigger]", open).focus();
  });

  // mega-menu links: close, reset any filter hiding the card, then flash it
  $$("[data-mega]").forEach((a) => a.addEventListener("click", () => {
    closeAllDropdowns();
    const card = $(`.card[data-product="${a.dataset.mega}"]`);
    if (card) {
      resetFilter();
      card.classList.remove("is-flash");
      void card.offsetWidth;
      card.classList.add("is-flash");
    }
  }));
}

/* ---------------- mobile menu ---------------- */
function initMobileMenu() {
  const menu = $("#mobile-menu");
  const openBtn = $("#menu-open");
  const closeBtn = $("#menu-close");

  let releaseTrap = null;
  const open = () => {
    menu.hidden = false;
    void menu.offsetWidth;
    menu.classList.add("is-open");
    openBtn.setAttribute("aria-expanded", "true");
    document.body.classList.add("modal-open");
    releaseTrap = trapFocus(menu);
    closeBtn.focus();
  };
  const close = () => {
    if (releaseTrap) { releaseTrap(); releaseTrap = null; }
    menu.classList.remove("is-open");
    openBtn.setAttribute("aria-expanded", "false");
    document.body.classList.remove("modal-open");
    setTimeout(() => { menu.hidden = true; }, reducedMotion() ? 0 : 350);
    openBtn.focus();
  };

  openBtn.addEventListener("click", open);
  closeBtn.addEventListener("click", close);
  $$("a", menu).forEach((a) => a.addEventListener("click", close));

  const accTrigger = $(".mm-acc-trigger", menu);
  const acc = $("#mm-fragrances");
  accTrigger.addEventListener("click", () => {
    const open = accTrigger.getAttribute("aria-expanded") === "true";
    accTrigger.setAttribute("aria-expanded", String(!open));
    acc.classList.toggle("is-open", !open);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu.classList.contains("is-open")) close();
  });
}

/* ---------------- search ---------------- */
function initSearch() {
  const overlay = $("#search-overlay");
  const input = $("#search-input");
  const results = $("#search-results");

  const render = () => {
    const q = input.value.trim().toLowerCase();
    const hits = PRODUCTS.filter((p) =>
      !q || [p.name, p.family, p.notes].join(" ").toLowerCase().includes(q)
    );
    if (hits.length) {
      results.innerHTML = hits.map((p) => `
        <li>
          <img src="${p.img}" alt="" width="44" height="56">
          <span><span class="sr-name">${p.name}</span><br><span class="sr-meta">${p.family} · ${p.notes}</span></span>
          <span class="sr-price" data-base-price="${p.basePrice}">${formatPrice(p.basePrice)}</span>
          <button class="btn btn-ghost btn-sm" type="button" data-add="${p.id}">Add</button>
        </li>`).join("");
    } else {
      // user text goes through textContent, never innerHTML
      results.innerHTML = "";
      const li = document.createElement("li");
      li.className = "sr-empty";
      li.textContent = `Nothing under the glass matches “${input.value.trim()}”.`;
      results.appendChild(li);
    }
    renderPrices();
  };

  let releaseTrap = null;
  const open = () => {
    overlay.hidden = false;
    void overlay.offsetWidth;
    overlay.classList.add("is-open");
    document.body.classList.add("modal-open");
    releaseTrap = trapFocus(overlay);
    input.value = "";
    render();
    input.focus();
  };
  const close = () => {
    if (releaseTrap) { releaseTrap(); releaseTrap = null; }
    overlay.classList.remove("is-open");
    document.body.classList.remove("modal-open");
    setTimeout(() => { overlay.hidden = true; }, reducedMotion() ? 0 : 300);
    $("#search-open").focus();
  };

  $("#search-open").addEventListener("click", open);
  $("#search-close").addEventListener("click", close);
  input.addEventListener("input", render);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && overlay.classList.contains("is-open")) close();
  });
}

/* ---------------- bag + toasts ---------------- */
function toast(html) {
  const box = $("#toasts");
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = html;
  box.appendChild(el);
  requestAnimationFrame(() => el.classList.add("is-in"));
  setTimeout(() => {
    el.classList.remove("is-in");
    setTimeout(() => el.remove(), 450);
  }, 3600);
}

function sizeLabelFor(productId) {
  const sel = $(`.card[data-product="${productId}"] [data-size]`);
  return sel ? sel.options[sel.selectedIndex].text.replace(" ", "") : "50ml";
}

function addToBag(productId, sizeText) {
  const p = productById(productId);
  if (!p) return;
  state.bag += 1;
  const badge = $("#bag-count");
  badge.textContent = String(state.bag);
  badge.classList.add("has-items");
  badge.classList.remove("bump");
  void badge.offsetWidth;
  badge.classList.add("bump");
  toast(`<em>${p.name} ${sizeText || "50ml"}</em> added to your bag`);
}

function initCart() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-add]");
    if (!btn) return;
    addToBag(btn.dataset.add, sizeLabelFor(btn.dataset.add));
  });
  $$(".heart-btn").forEach((btn) => btn.addEventListener("click", () => {
    const on = btn.getAttribute("aria-pressed") === "true";
    btn.setAttribute("aria-pressed", String(!on));
    toast(on ? "Removed from your wishlist." : `<em>${btn.getAttribute("aria-label").replace("Add ", "").replace(" to wishlist", "")}</em> saved to your wishlist.`);
  }));
}

/* ---------------- filters ---------------- */
let resetFilter = () => {};

function initFilters() {
  const tabs = $$(".filter-tab");
  const underline = $("#filter-underline");
  const cards = $$("#card-grid .card");

  const moveUnderline = (tab) => {
    underline.style.width = `${tab.offsetWidth}px`;
    underline.style.transform = `translateX(${tab.offsetLeft}px)`;
  };

  const apply = (filter) => {
    cards.forEach((card) => {
      const match = filter === "all" || card.dataset.family === filter;
      if (match) {
        card.classList.remove("is-gone");
        requestAnimationFrame(() => card.classList.remove("is-out"));
      } else {
        card.classList.add("is-out");
        setTimeout(() => { if (card.classList.contains("is-out")) card.classList.add("is-gone"); }, reducedMotion() ? 0 : 350);
      }
    });
  };

  const selectTab = (tab) => {
    tabs.forEach((t) => { t.classList.toggle("is-active", t === tab); t.setAttribute("aria-selected", String(t === tab)); });
    moveUnderline(tab);
    apply(tab.dataset.filter);
  };

  tabs.forEach((tab) => tab.addEventListener("click", () => selectTab(tab)));
  resetFilter = () => selectTab(tabs[0]);

  moveUnderline(tabs[0]);
  window.addEventListener("resize", () => moveUnderline($(".filter-tab.is-active")));
}

/* ---------------- 3D tilt ---------------- */
function initTilt() {
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches || reducedMotion()) return;
  $$("[data-tilt]").forEach((card) => {
    const glare = $(".card-glare", card);
    card.addEventListener("pointermove", (e) => {
      const r = card.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      const y = (e.clientY - r.top) / r.height;
      card.style.transform = `perspective(900px) rotateY(${(x - 0.5) * 7}deg) rotateX(${(0.5 - y) * 7}deg) translateY(-4px)`;
      if (glare) { glare.style.setProperty("--gx", `${x * 100}%`); glare.style.setProperty("--gy", `${y * 100}%`); }
    });
    card.addEventListener("pointerleave", () => { card.style.transform = ""; });
  });
}

/* ---------------- notes tabs ---------------- */
function initNotesTabs() {
  const tabs = $$(".note-tab");
  const figures = $$("[data-note-panel]");
  const panels = $$("[data-note-panel-text]");

  const select = (tab) => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.classList.toggle("is-active", on);
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    const key = tab.dataset.noteTab;
    figures.forEach((f) => f.classList.toggle("is-active", f.dataset.notePanel === key));
    panels.forEach((p) => {
      if (p.dataset.notePanelText === key) { p.hidden = false; requestAnimationFrame(() => p.classList.add("is-active")); }
      else { p.classList.remove("is-active"); setTimeout(() => { if (!p.classList.contains("is-active")) p.hidden = true; }, reducedMotion() ? 0 : 500); }
    });
  };

  tabs.forEach((tab) => tab.addEventListener("click", () => select(tab)));
  $("#note-tabs").addEventListener("keydown", (e) => {
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    let next = null;
    if (e.key === "ArrowRight") next = tabs[(i + 1) % tabs.length];
    if (e.key === "ArrowLeft") next = tabs[(i - 1 + tabs.length) % tabs.length];
    if (e.key === "Home") next = tabs[0];
    if (e.key === "End") next = tabs[tabs.length - 1];
    if (next) { e.preventDefault(); next.focus(); select(next); }
  });
}

/* ---------------- accordion (FAQ) ---------------- */
function initAccordion() {
  const groups = $$("[data-accordion]");
  groups.forEach((group) => {
    const trigger = $(".acc-trigger", group);
    const panel = $(".acc-panel", group);
    trigger.addEventListener("click", () => {
      const wasOpen = trigger.getAttribute("aria-expanded") === "true";
      // one open at a time
      groups.forEach((g) => {
        const t = $(".acc-trigger", g), p = $(".acc-panel", g);
        t.setAttribute("aria-expanded", "false");
        p.classList.remove("is-open");
        setTimeout(() => { if (!p.classList.contains("is-open")) p.hidden = true; }, reducedMotion() ? 0 : 450);
      });
      if (!wasOpen) {
        trigger.setAttribute("aria-expanded", "true");
        panel.hidden = false;
        requestAnimationFrame(() => panel.classList.add("is-open"));
      }
    });
  });
}

/* ---------------- quiz ---------------- */
function initQuiz() {
  const questions = $$(".quiz-q");
  const bar = $("#quiz-bar");
  const back = $("#quiz-back");
  const next = $("#quiz-next");
  const retake = $("#quiz-retake");
  const result = $("#quiz-result");
  const answers = [null, null, null];
  let current = 0;

  const show = () => {
    questions.forEach((q, i) => { q.hidden = i !== current; });
    bar.style.width = `${((current + 1) / questions.length) * 100}%`;
    back.disabled = current === 0;
    next.disabled = answers[current] === null;
    next.textContent = current === questions.length - 1 ? "See your match" : "Next";
  };

  questions.forEach((q, qi) => {
    $$(".chip", q).forEach((chip) => chip.addEventListener("click", () => {
      $$(".chip", q).forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
      chip.setAttribute("aria-pressed", "true");
      answers[qi] = chip.dataset.vote;
      next.disabled = false;
    }));
  });

  back.addEventListener("click", () => { if (current > 0) { current -= 1; show(); } });
  next.addEventListener("click", () => {
    if (answers[current] === null) return;
    if (current < questions.length - 1) { current += 1; show(); return; }
    // tally votes; tie → Nocturne (first wins)
    const votes = { nocturne: 0, verdigris: 0, ember: 0 };
    answers.forEach((a) => { if (a) votes[a] += 1; });
    const winner = Object.keys(votes).reduce((best, id) => (votes[id] > votes[best] ? id : best), "nocturne");
    const p = productById(winner);
    $("#quiz-result-img").src = p.img;
    $("#quiz-result-img").alt = `${p.name} bottle`;
    $("#quiz-result-family").textContent = p.family;
    $("#quiz-result-name").textContent = p.name;
    $("#quiz-result-notes").textContent = p.notes;
    const priceEl = $("#quiz-result-price");
    priceEl.dataset.basePrice = String(p.basePrice);
    renderPrices();
    $("#quiz-result-add").dataset.add = p.id;
    questions.forEach((q) => { q.hidden = true; });
    result.hidden = false;
    bar.style.width = "100%";
    next.hidden = true;
    back.hidden = true;
    retake.hidden = false;
  });

  retake.addEventListener("click", () => {
    answers.fill(null);
    current = 0;
    $$(".chip").forEach((c) => c.setAttribute("aria-pressed", "false"));
    result.hidden = true;
    next.hidden = false;
    back.hidden = false;
    retake.hidden = true;
    show();
  });

  show();
}

/* ---------------- modals ---------------- */
let lastFocused = null;

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  lastFocused = document.activeElement;
  modal.hidden = false;
  void modal.offsetWidth;
  modal.classList.add("is-open");
  document.body.classList.add("modal-open");
  const first = $(".modal-card", modal);
  const focusables = $$("button, input, select, a[href]", first).filter((el) => !el.hidden && !el.closest("[hidden]"));
  (focusables[0] || first).focus({ preventScroll: true });
}

function closeModal(modal) {
  modal.classList.remove("is-open");
  document.body.classList.remove("modal-open");
  setTimeout(() => { modal.hidden = true; }, reducedMotion() ? 0 : 400);
  if (lastFocused) lastFocused.focus();
}

function initModals() {
  $$("[data-modal-open]").forEach((btn) => btn.addEventListener("click", () => openModal(btn.dataset.modalOpen)));

  $$(".modal").forEach((modal) => {
    $$("[data-modal-close]", modal).forEach((el) => el.addEventListener("click", () => closeModal(modal)));
    trapFocus(modal);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const open = $$(".modal.is-open");
    if (open.length) closeModal(open[open.length - 1]);
  });

  // consultation form
  const form = $("#consult-form");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("#c-name").value.trim();
    const email = $("#c-email").value.trim();
    const date = $("#c-date").value;
    const err = $("#consult-error");
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !date) {
      err.hidden = false;
      return;
    }
    err.hidden = true;
    $("[data-modal-stage='form']", form.closest(".modal")).hidden = true;
    $("[data-modal-stage='success']", form.closest(".modal")).hidden = false;
  });

  // journal modal
  $$("[data-article]").forEach((link) => link.addEventListener("click", (e) => {
    e.preventDefault();
    const a = ARTICLES[Number(link.dataset.article)];
    $("#journal-meta").textContent = a.meta;
    $("#journal-title").textContent = a.title;
    $("#journal-article").innerHTML = a.body.map((p) => `<p>${p}</p>`).join("");
    openModal("modal-journal");
  }));
}

/* ---------------- newsletter ---------------- */
function initNewsletter() {
  const form = $("#newsletter-form");
  const email = $("#nl-email");
  const error = $("#nl-error");
  const success = $("#nl-success");

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const ok = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.value.trim());
    if (!ok) {
      error.hidden = false;
      form.classList.add("is-error");
      form.classList.remove("shake");
      void form.offsetWidth;
      form.classList.add("shake");
      email.focus();
      return;
    }
    error.hidden = true;
    form.hidden = true;
    success.hidden = false;
  });
  email.addEventListener("input", () => { form.classList.remove("is-error"); error.hidden = true; });
}

/* ---------------- reveal on scroll ---------------- */
function initReveal() {
  const items = $$(".reveal, .reveal-clip");
  if (reducedMotion() || !("IntersectionObserver" in window)) {
    items.forEach((el) => el.classList.add("is-visible"));
    return;
  }
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) { entry.target.classList.add("is-visible"); io.unobserve(entry.target); }
    });
  }, { threshold: 0.15, rootMargin: "0px 0px -40px 0px" });
  items.forEach((el) => io.observe(el));
}

/* ---------------- stat counters ---------------- */
function initCounters() {
  const nums = $$("[data-count]");
  const run = (el) => {
    const target = Number(el.dataset.count);
    if (reducedMotion()) { el.textContent = String(target); return; }
    const dur = 1400;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / dur);
      el.textContent = String(Math.round(target * (1 - Math.pow(1 - t, 3))));
      if (t < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => { if (entry.isIntersecting) { run(entry.target); io.unobserve(entry.target); } });
  }, { threshold: 0.6 });
  nums.forEach((el) => io.observe(el));
}

/* ---------------- parallax (one rAF-throttled scroll loop) ---------------- */
function initParallax() {
  const layers = $$("[data-parallax]");
  if (!layers.length || reducedMotion() || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  let ticking = false;
  const update = () => {
    ticking = false;
    const vh = window.innerHeight;
    layers.forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.bottom < -200 || r.top > vh + 200) return;
      const progress = (r.top + r.height / 2 - vh / 2) / vh;
      el.style.transform = `translateY(${(-progress * Number(el.dataset.parallax) * 100).toFixed(1)}px)`;
    });
  };
  window.addEventListener("scroll", () => {
    if (!ticking) { ticking = true; requestAnimationFrame(update); }
  }, { passive: true });
  window.addEventListener("resize", update);
  update();
}

/* ---------------- cursor glow + magnetic buttons ---------------- */
function initCursorGlow() {
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches || reducedMotion()) return;
  const hero = $(".hero");
  const glow = $("#hero-glow");
  hero.addEventListener("pointermove", (e) => {
    const r = hero.getBoundingClientRect();
    glow.style.setProperty("--mx", `${e.clientX - r.left}px`);
    glow.style.setProperty("--my", `${e.clientY - r.top}px`);
  });

  $$("[data-magnetic]").forEach((btn) => {
    btn.addEventListener("pointermove", (e) => {
      const r = btn.getBoundingClientRect();
      btn.style.transform = `translate(${(e.clientX - r.left - r.width / 2) * 0.18}px, ${(e.clientY - r.top - r.height / 2) * 0.28}px)`;
    });
    btn.addEventListener("pointerleave", () => { btn.style.transform = ""; });
  });
}

/* ---------------- boot ---------------- */
document.addEventListener("DOMContentLoaded", () => {
  initHeader();
  initDropdowns();
  initMobileMenu();
  initCurrency();
  initSearch();
  initCart();
  initFilters();
  initTilt();
  initNotesTabs();
  initAccordion();
  initQuiz();
  initModals();
  initNewsletter();
  initReveal();
  initCounters();
  initParallax();
  initCursorGlow();
  renderPrices();
});
