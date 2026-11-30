/* Hovhannes Barber & Co: on-site booking (calendar, details, confirmation).
   Talks to /api/booking/*, which talks to Square. services.js opens it from each
   Book button through window.HBC_booking. If it's switched off or the browser is too
   old, HBC_booking isn't set and the buttons open Square's own page as before. */
(function () {
  "use strict";

  var C = window.HBC_CONFIG || {};
  var PHONE = "(818) 397-7285";
  var ADDRESS = "5245 Vineland Ave, North Hollywood, CA 91601";

  /* ONSITE_BOOKING in config.js: "on" (everyone), "test" (only in a tab that has opened
     a page with ?booking=test) or "off". */
  function isEnabled() {
    if (!window.HTMLDialogElement || !HTMLDialogElement.prototype.showModal) return false;
    if (!window.crypto || !crypto.randomUUID) return false;
    if (C.ONSITE_BOOKING === "on") return true;
    if (C.ONSITE_BOOKING !== "test") return false;
    var asked = new URLSearchParams(location.search).get("booking") === "test";
    try {
      if (asked) sessionStorage.setItem("hbc:booking-test", "1");
      return sessionStorage.getItem("hbc:booking-test") === "1";
    } catch (err) {
      return asked; // storage blocked
    }
  }
  if (!isEnabled()) return;

  /* Named steps in Microsoft Clarity, to see where people stop. Never send personal details. */
  function track(name) {
    if (typeof window.clarity === "function") window.clarity("event", "booking_" + name);
  }

  /* ---------- State ---------- */

  var ui = null;         // the dialog's elements, built the first time it opens
  var service = null;    // { id, name, meta, image, squareUrl }
  var step = "";         // "time", "details" or "done"
  var view = null;       // the month on screen, as sent by /api/booking/availability
  var timeZone = "America/Los_Angeles"; // the shop's, whatever the visitor's is
  var day = "";          // chosen date at the shop, "2026-12-02"
  var time = "";         // chosen start time, "2026-12-02T18:00:00Z"
  var requestId = "";    // one per booking attempt
  var unconfirmed = null; // a booking we sent without getting a clear answer
  var active = false;    // true from open() until leave()
  var busy = false;      // true while a booking is being sent
  var loadCount = 0;     // ignores answers for a month or service we've left
  var depth = 0;         // how many browser history entries the dialog has added

  /* ---------- Helpers ---------- */

  function h(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      var value = attrs[key];
      if (key === "text") node.textContent = value;
      else if (key === "class") node.className = value;
      else if (key === "onclick") node.addEventListener("click", value);
      else if (value === true) node.setAttribute(key, "");
      else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, value);
    });
    (children || []).forEach(function (child) { if (child) node.append(child); });
    return node;
  }

  function icon(path) {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    var attrs = {
      viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.5",
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true"
    };
    Object.keys(attrs).forEach(function (key) { svg.setAttribute(key, attrs[key]); });
    var p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", path);
    svg.appendChild(p);
    return svg;
  }

  function phoneLink() {
    return h("a", { class: "tel-link", href: "tel:+18183977285", text: PHONE });
  }

  function squareLink() {
    return h("a", {
      href: service.squareUrl, target: "_blank", rel: "noopener",
      onclick: function () { track("went_to_square"); }
    }, ["Book on Square instead", h("span", { class: "sr-only", text: " (opens in a new tab)" })]);
  }

  /* Dates like "2026-12-02" are formatted in UTC so they can't shift to another day. */
  function formatDate(date, options) {
    return new Intl.DateTimeFormat("en-US", Object.assign({ timeZone: "UTC" }, options))
      .format(new Date(date + "T12:00:00Z"));
  }
  function longDate(date) { return formatDate(date, { weekday: "long", month: "long", day: "numeric" }); }

  function formatTime(iso) {
    return new Intl.DateTimeFormat("en-US", { timeZone: timeZone, hour: "numeric", minute: "2-digit" })
      .format(new Date(iso));
  }
  function formatWhen(iso) {
    return new Intl.DateTimeFormat("en-US", { timeZone: timeZone, weekday: "long", month: "long", day: "numeric" })
      .format(new Date(iso)) + " at " + formatTime(iso);
  }
  function shopHour(iso) {
    return Number(new Intl.DateTimeFormat("en-US", { timeZone: timeZone, hour: "numeric", hourCycle: "h23" })
      .format(new Date(iso)));
  }

  function shiftMonth(month, n) {
    var parts = month.split("-");
    return new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1 + n, 1)).toISOString().slice(0, 7);
  }

  /* Resolves to { ok, data }, or rejects if there's no usable answer. */
  function request(url, options, timeoutMs) {
    var abort = new AbortController();
    var timer = setTimeout(function () { abort.abort(); }, timeoutMs);
    return fetch(url, Object.assign({ signal: abort.signal, cache: "no-store" }, options))
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          data = data || {};
          // Vercel's firewall can stop a request before it reaches our API. Its answer doesn't
          // look like ours, but it means this request didn't book anything.
          var blocked = { 403: "rejected", 429: "rate_limited" }[res.status];
          if (blocked && typeof data.error !== "string") data = { error: blocked };
          return { ok: res.ok, data: data };
        });
      })
      .finally(function () { clearTimeout(timer); });
  }

  /* ---------- Dialog ---------- */

  function field(name, label, control, hint) {
    var id = "bk-" + name;
    var error = h("p", { class: "bk-field__error", id: id + "-error", hidden: true });
    control.id = id;
    control.name = name;
    control.setAttribute("aria-describedby", (hint ? id + "-hint " : "") + id + "-error");
    control.addEventListener("input", function () { setFieldError(name, ""); });
    ui.fields[name] = { control: control, error: error };
    return h("div", { class: "bk-field" }, [
      h("label", { for: id }, [label]),
      control,
      hint ? h("p", { class: "bk-field__hint", id: id + "-hint", text: hint }) : null,
      error
    ]);
  }

  function optional(text) {
    return h("span", {}, [text + " ", h("span", { class: "bk-field__optional", text: "(optional)" })]);
  }

  function build() {
    ui = { fields: {} };

    ui.image = h("img", { class: "bk__img", alt: "", width: "56", height: "56" });
    ui.image.addEventListener("error", function () { ui.image.hidden = true; });
    ui.title = h("h2", { class: "bk__title", id: "bk-title", tabindex: "-1" });
    ui.meta = h("p", { class: "bk__meta" });
    ui.close = h("button", { class: "bk__close", type: "button", "aria-label": "Close booking", onclick: close }, [icon("M6 6l12 12M18 6L6 18")]);

    /* Step 1: day and time */
    ui.timeAlert = h("p", { class: "bk-alert", role: "alert", hidden: true });
    ui.month = h("h3", { class: "bk-cal__month", "aria-live": "polite" });
    ui.prev = h("button", { class: "bk-cal__arrow", type: "button", "aria-label": "Previous month", onclick: function () { changeMonth(-1); } }, [icon("M15 5l-7 7 7 7")]);
    ui.next = h("button", { class: "bk-cal__arrow", type: "button", "aria-label": "Next month", onclick: function () { changeMonth(1); } }, [icon("M9 5l7 7-7 7")]);
    ui.grid = h("div", { class: "bk-cal__grid" });
    ui.more = h("button", { class: "bk-link", type: "button", hidden: true, onclick: function () { changeMonth(1); } });
    ui.calendar = h("div", { class: "bk-cal" }, [
      h("div", { class: "bk-cal__nav" }, [ui.prev, ui.month, ui.next]),
      h("div", { class: "bk-cal__week", "aria-hidden": "true" },
        ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map(function (d) { return h("span", { text: d }); })),
      ui.grid,
      ui.more
    ]);
    ui.times = h("div", { class: "bk-times" });
    ui.timeStep = h("div", {}, [ui.timeAlert, h("div", { class: "bk-pick" }, [ui.calendar, ui.times])]);

    /* Step 2: details. Masked, so Clarity recordings never show what people type. */
    ui.detailsTitle = h("h3", { class: "bk-step-title", tabindex: "-1", text: "Your details" });
    ui.chosen = h("p", { class: "bk-chosen__when" });
    ui.change = h("button", { class: "bk-link", type: "button", text: "Change", onclick: function () {
      if (depth === 2) history.back();
      else backToTimes();
    } });
    ui.formAlert = h("div", { class: "bk-alert", role: "alert", hidden: true });
    ui.submit = h("button", { class: "btn btn--green btn--block", type: "submit" });
    ui.extra = h("input", { type: "text", name: "hbc_extra", tabindex: "-1", autocomplete: "off", "aria-hidden": "true" });
    ui.fieldset = h("fieldset", { class: "bk-fields" }, [
      field("name", "Full name", h("input", { type: "text", autocomplete: "name", maxlength: "100", required: true })),
      field("phone", "Mobile number", h("input", { type: "tel", inputmode: "tel", autocomplete: "tel", maxlength: "30", required: true }),
        "So Hovhannes can reach you about your appointment."),
      field("email", optional("Email"), h("input", { type: "email", inputmode: "email", autocomplete: "email", maxlength: "254" })),
      field("note", optional("Anything Hovhannes should know?"), h("textarea", { rows: "2", maxlength: "500" }))
    ]);
    ui.form = h("form", { class: "bk-form", novalidate: true, "data-clarity-mask": "true" }, [
      ui.fieldset,
      h("div", { class: "bk-extra", "aria-hidden": "true" }, [ui.extra]),
      ui.formAlert,
      ui.submit,
      h("p", { class: "bk-small", text: "Your details go to Square, our booking system, to set up your appointment." })
    ]);
    ui.form.addEventListener("submit", function (e) { e.preventDefault(); submit(); });
    ui.form.addEventListener("input", function () { track("details_started"); }, { once: true });
    ui.detailsStep = h("div", { class: "bk-details" }, [
      ui.detailsTitle,
      h("div", { class: "bk-chosen" }, [ui.chosen, ui.change]),
      ui.form
    ]);

    /* Step 3: done */
    ui.doneStep = h("div", { class: "bk-done" });

    ui.body = h("div", { class: "bk__body" }, [ui.timeStep, ui.detailsStep, ui.doneStep]);
    ui.promise = h("p", { class: "bk__promise", text: "No payment now. Pay after your service." });
    ui.dialog = h("dialog", { class: "bk", "aria-labelledby": "bk-title" }, [
      h("div", { class: "bk__head" }, [ui.image, h("div", { class: "bk__service" }, [ui.title, ui.meta]), ui.close]),
      ui.promise,
      ui.body
    ]);
    ui.dialog.addEventListener("cancel", function (e) { e.preventDefault(); close(); }); // Esc key
    ui.dialog.addEventListener("close", onClosed);
    document.body.appendChild(ui.dialog);
  }

  function showStep(name, focusOn) {
    step = name;
    ui.timeStep.hidden = name !== "time";
    ui.detailsStep.hidden = name !== "details";
    ui.doneStep.hidden = name !== "done";
    ui.promise.hidden = name === "done";
    ui.body.scrollTop = 0;
    if (focusOn) focusOn.focus({ preventScroll: true });
  }

  function open(chosen) {
    if (!ui) build();
    // If we still don't know whether a booking went through, always go back to it first,
    // whichever service they tap. Booking something else now could book them twice.
    var resume = Boolean(unconfirmed);
    if (!resume) service = chosen;
    ui.title.textContent = service.name;
    ui.meta.textContent = service.meta;
    ui.meta.hidden = !service.meta;
    ui.image.hidden = !service.image;
    if (service.image) ui.image.src = service.image + "-480.webp";

    active = true;
    document.documentElement.classList.add("booking-open");
    ui.dialog.showModal();
    history.pushState({ hbcBooking: 1 }, "");
    depth = 1;
    track("opened");

    if (resume) {
      showStep("details", ui.detailsTitle);
      return;
    }
    forgetAttempt();
    view = null;
    day = time = "";
    showAlert(ui.timeAlert, null);
    showStep("time", ui.title);
    loadMonth("", 2);
  }

  function close() {
    if (busy || !active) return;
    ui.dialog.close();
    leave();
  }

  /* Unlocks the page and removes the history entries the dialog added. */
  function leave() {
    if (!active) return;
    active = false;
    loadCount += 1;
    document.documentElement.classList.remove("booking-open");
    if (step !== "done") track("left_at_" + step);
    if (depth) {
      var entries = depth;
      depth = 0;
      history.go(-entries);
    }
  }

  /* Browsers can close a dialog themselves (pressing Esc twice, for example). This event
     can also arrive late, after the dialog has been opened again. */
  function onClosed() {
    if (ui.dialog.open) return;
    if (busy) ui.dialog.showModal(); // keep it open until we know whether the booking worked
    else leave();
  }

  /* The phone's Back button: details → calendar → close. */
  window.addEventListener("popstate", function (e) {
    if (!ui || !ui.dialog.open) return;
    depth = (e.state && e.state.hbcBooking) || 0;
    if (busy) return; // wait for the answer, then show it
    if (depth === 0 || step === "done") close();
    else if (depth === 1 && step === "details") backToTimes();
    else if (depth === 2 && step === "time" && time) showDetails();
  });

  function backToTimes() {
    if (unconfirmed) { close(); return; }
    showStep("time", ui.title);
  }

  /* ---------- Step 1: day and time ---------- */

  function showAlert(box, content) {
    box.replaceChildren.apply(box, content || []);
    box.hidden = !content;
  }

  /* With no month, loads the current one. If it's full, looks up to `lookAhead` months on. */
  function loadMonth(month, lookAhead) {
    var ticket = ++loadCount;
    ui.calendar.setAttribute("aria-busy", "true");
    ui.times.replaceChildren(h("p", { class: "bk-times__status", role: "status", text: "Finding open times…" }));
    if (!view) {
      ui.prev.disabled = ui.next.disabled = true;
      ui.month.textContent = "";
      ui.grid.replaceChildren();
      ui.more.hidden = true;
    }

    var url = "/api/booking/availability?service=" + encodeURIComponent(service.id) + (month ? "&month=" + month : "");
    request(url, {}, 30000).then(function (res) {
      if (ticket !== loadCount) return;
      if (!res.ok || !res.data.days) throw new Error(res.data.error || "unavailable");
      if (lookAhead && !Object.keys(res.data.days).length && res.data.month < res.data.lastMonth) {
        loadMonth(shiftMonth(res.data.month, 1), lookAhead - 1);
        return;
      }
      view = res.data;
      timeZone = view.timeZone;
      renderMonth();
    }).catch(function () {
      if (ticket !== loadCount) return;
      track("calendar_error");
      ui.calendar.removeAttribute("aria-busy");
      ui.times.replaceChildren(h("div", { class: "bk-alert", role: "alert" }, [
        h("p", { text: "The calendar isn't loading right now." }),
        h("p", { class: "bk-alert__links" }, [
          h("button", { class: "bk-link", type: "button", text: "Try again", onclick: function () { loadMonth(month, lookAhead); } }),
          squareLink(),
          h("span", {}, ["Call ", phoneLink()])
        ])
      ]));
    });
  }

  function changeMonth(n) {
    if (view && !ui.calendar.hasAttribute("aria-busy")) loadMonth(shiftMonth(view.month, n));
  }

  function updateArrows() {
    ui.prev.disabled = view.month <= view.firstMonth;
    ui.next.disabled = view.month >= view.lastMonth;
  }

  function renderMonth() {
    ui.calendar.removeAttribute("aria-busy");
    ui.month.textContent = formatDate(view.month + "-01", { month: "long", year: "numeric" });
    updateArrows();

    var first = new Date(view.month + "-01T12:00:00Z");
    var count = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    var cells = [];
    for (var n = 1; n <= count; n++) cells.push(dayButton(view.month + "-" + (n < 10 ? "0" + n : n), n));
    cells[0].style.gridColumnStart = String(first.getUTCDay() + 1);
    ui.grid.replaceChildren.apply(ui.grid, cells);

    var openDays = Object.keys(view.days).sort();
    var hasNext = view.month < view.lastMonth;
    // With only a few days left (such as at the end of a month), point to the next month.
    ui.more.hidden = !hasNext || !openDays.length || openDays.length > 3;
    ui.more.textContent = "See " + formatDate(shiftMonth(view.month, 1) + "-01", { month: "long" });
    if (openDays.length) {
      track("times_shown");
      selectDay(openDays.indexOf(day) === -1 ? openDays[0] : day);
      return;
    }
    track("month_full");
    day = "";
    ui.times.replaceChildren(h("div", { class: "bk-times__status", role: "status" }, [
      h("p", { text: "No open times in " + formatDate(view.month + "-01", { month: "long" }) + "." }),
      hasNext ? h("button", { class: "btn btn--outline btn--sm", type: "button", text: "Next month", onclick: function () { changeMonth(1); } }) : null
    ]));
  }

  function dayButton(date, n) {
    var openings = (view.days[date] || []).length;
    var label = longDate(date) + (date === view.today ? " (today)" : "") +
      (openings ? ", " + openings + (openings === 1 ? " open time" : " open times") : ", no open times");
    return h("button", {
      class: "bk-day" + (date === view.today ? " is-today" : ""),
      type: "button",
      text: String(n),
      "data-date": date,
      "aria-label": label,
      "aria-pressed": openings ? "false" : null,
      disabled: !openings,
      onclick: function () {
        selectDay(date);
        // On a phone, the times are below the calendar.
        if (ui.times.offsetTop > ui.calendar.offsetTop) {
          var calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          ui.times.scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" });
        }
      }
    });
  }

  function selectDay(date) {
    day = date;
    ui.grid.querySelectorAll(".bk-day:not(:disabled)").forEach(function (button) {
      button.setAttribute("aria-pressed", String(button.getAttribute("data-date") === date));
    });

    var groups = [["Morning", []], ["Afternoon", []], ["Evening", []]];
    view.days[date].forEach(function (iso) {
      var hour = shopHour(iso);
      groups[hour < 12 ? 0 : hour < 17 ? 1 : 2][1].push(iso);
    });

    var parts = [h("h3", { class: "bk-times__day", text: longDate(date) })];
    if (Intl.DateTimeFormat().resolvedOptions().timeZone !== timeZone) {
      parts.push(h("p", { class: "bk-small", text: "Times are in Pacific Time, where the shop is." }));
    }
    groups.forEach(function (group) {
      if (!group[1].length) return;
      parts.push(h("h4", { class: "bk-times__part", text: group[0] }));
      parts.push(h("div", { class: "bk-times__list" }, group[1].map(function (iso) {
        return h("button", { class: "bk-slot", type: "button", text: formatTime(iso), onclick: function () { pickTime(iso); } });
      })));
    });
    ui.times.replaceChildren.apply(ui.times, parts);
  }

  function pickTime(iso) {
    time = iso;
    forgetAttempt();
    track("time_picked");
    history.pushState({ hbcBooking: 2 }, "");
    depth = 2;
    showDetails();
  }

  /* ---------- Step 2: details ---------- */

  /* Starts a fresh attempt. Only call this when we know the last one didn't book anything. */
  function forgetAttempt() {
    requestId = crypto.randomUUID();
    unconfirmed = null;
    ui.fieldset.disabled = false;
    ui.change.hidden = false;
    ui.submit.textContent = "Confirm booking";
    showAlert(ui.formAlert, null);
    Object.keys(ui.fields).forEach(function (name) { setFieldError(name, ""); });
  }

  function showDetails() {
    ui.chosen.textContent = formatWhen(time);
    showAlert(ui.timeAlert, null);
    showStep("details", ui.detailsTitle);
  }

  function setFieldError(name, message) {
    var f = ui.fields[name];
    f.error.textContent = message;
    f.error.hidden = !message;
    if (message) f.control.setAttribute("aria-invalid", "true");
    else f.control.removeAttribute("aria-invalid");
  }

  function showFieldErrors(errors) {
    var names = Object.keys(ui.fields).filter(function (name) { return errors[name]; });
    names.forEach(function (name) { setFieldError(name, errors[name]); });
    if (names.length) ui.fields[names[0]].control.focus();
    return names.length > 0;
  }

  /* Catches the obvious before sending. The server checks everything again. */
  function findErrors() {
    var errors = {};
    if (ui.fields.name.control.value.trim().length < 2) errors.name = "Enter your name.";
    if (ui.fields.phone.control.value.replace(/\D/g, "").length < 9) errors.phone = "Enter a valid phone number, with area code.";
    if (!ui.fields.email.control.checkValidity()) errors.email = "Check your email address, or leave it blank.";
    return errors;
  }

  function setBusy(on) {
    busy = on;
    ui.submit.disabled = on;
    ui.close.disabled = on;
    ui.change.disabled = on;
    ui.form.setAttribute("aria-busy", String(on));
    if (on) ui.submit.textContent = "Booking…";
  }

  function submit() {
    if (busy) return;
    // After an unclear answer, send exactly the same request again so it can't book twice.
    var retrying = Boolean(unconfirmed);
    if (!retrying && showFieldErrors(findErrors())) return;

    var booking = unconfirmed || {
      service: service.id,
      startAt: time,
      name: ui.fields.name.control.value,
      phone: ui.fields.phone.control.value,
      email: ui.fields.email.control.value,
      note: ui.fields.note.control.value,
      extra: ui.extra.value,
      requestId: requestId
    };
    showAlert(ui.formAlert, null);
    setBusy(true);
    track(retrying ? "retried" : "submitted");

    request("/api/booking/book", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ retry: retrying }, booking))
    }, 65000).then(function (res) {
      setBusy(false);
      if (res.ok && res.data.status) showDone(res.data.status, booking.startAt);
      else showProblem(res.data, booking, retrying);
    }, function () {
      setBusy(false);
      showProblem({ error: "unconfirmed" }, booking, retrying);
    });
  }

  function showProblem(data, booking, retrying) {
    var error = data.error;
    track("problem_" + (/^[a-z_]+$/.test(error || "") ? error : "other"));

    if (error === "slot_taken") {
      forgetAttempt();
      time = "";
      showAlert(ui.timeAlert, ["Sorry, that time was just taken. Please pick another one. Your details are saved."]);
      showStep("time", ui.title);
      if (depth === 2) history.back(); // the Back button's "details" entry is no longer needed
      else if (depth === 0) reopenHistory();
      loadMonth(view.month);
      return;
    }

    // These come back before anything is booked.
    if (error === "invalid") {
      forgetAttempt();
      if (!showFieldErrors(data.fields || {})) {
        showAlert(ui.formAlert, ["Something isn't right with these details. Check them, or call ", phoneLink(), "."]);
      }
    } else if (!retrying && error === "rate_limited") {
      forgetAttempt();
      showAlert(ui.formAlert, ["Too many tries. Wait a few minutes, or call ", phoneLink(), " to book."]);
    } else if (!retrying && error === "phone_limit") {
      forgetAttempt();
      showAlert(ui.formAlert, ["To book more appointments with this number, please call ", phoneLink(), "."]);
    } else if (!retrying && (error === "unavailable" || error === "rejected")) {
      forgetAttempt();
      showAlert(ui.formAlert, [
        h("p", { text: "We couldn't book this online. Nothing was booked." }),
        h("p", { class: "bk-alert__links" }, [squareLink(), h("span", {}, ["Call ", phoneLink()])])
      ]);
    } else {
      // It may or may not be booked, so keep the request as it is and don't offer Square
      // (that could book the customer twice).
      unconfirmed = booking;
      ui.fieldset.disabled = true;
      ui.change.hidden = true;
      ui.submit.textContent = "Try again";
      showAlert(ui.formAlert, [
        "We couldn't confirm your booking yet. Tap Try again: you won't be booked twice. If it still doesn't work, call ",
        phoneLink(), " before booking another time."
      ]);
    }
    if (!depth) reopenHistory();
  }

  /* The person pressed Back while the booking was being sent. The dialog stayed open to
     show the answer, so give the Back button something to close again. */
  function reopenHistory() {
    history.pushState({ hbcBooking: 1 }, "");
    depth = 1;
  }

  /* ---------- Step 3: done ---------- */

  function showDone(status, startAt) {
    var pending = status === "pending";
    track(pending ? "requested" : "confirmed");
    var title = h("h3", { class: "bk-done__title", tabindex: "-1", text: pending ? "Request sent" : "You're booked" });

    ui.doneStep.replaceChildren(
      h("div", { class: "bk-done__mark" }, [icon("M5 12.5l4.5 4.5L19 7.5")]),
      title,
      h("p", { class: "bk-done__lede", text: pending
        ? "Hovhannes still needs to confirm this time."
        : "See you soon. There's nothing to pay until after your service." }),
      h("dl", { class: "bk-done__facts" }, [
        h("div", {}, [h("dt", { text: "Service" }), h("dd", { text: service.name })]),
        h("div", {}, [h("dt", { text: "When" }), h("dd", { text: formatWhen(startAt) })]),
        h("div", {}, [h("dt", { text: "Where" }), h("dd", {}, [
          h("a", {
            href: "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(ADDRESS),
            target: "_blank", rel: "noopener"
          }, [ADDRESS, h("span", { class: "sr-only", text: " (opens Google Maps in a new tab)" })])
        ])])
      ]),
      h("p", {}, ["Need to change or cancel? Call ", phoneLink(), "."]),
      h("button", { class: "btn btn--green", type: "button", text: "Done", onclick: close })
    );
    forgetAttempt();
    ui.fields.note.control.value = "";
    showStep("done", title);
    if (!depth) reopenHistory();
  }

  window.HBC_booking = { open: open };
})();
