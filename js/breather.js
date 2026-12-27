// BXP Breather Module — paced breathing logic (exposure.html tab)
// Depends on BXPShared (js/shared.js). Frontend unchanged.

"use strict";

const PHASES = ["inhale", "hold", "exhale", "hold2"];

const Breather = {
  state: {
    loc: null, last: null, status: "", chainValid: false,
    pm25: null, airSource: "unknown", airModelled: true,
    notifEnabled: false,
    pattern: { inhale: 4, hold: 4, exhale: 4, hold2: 4, rounds: 4, name: "Box" },
    phase: "idle",
    phaseTimeLeft: 0,
    roundIndex: 0,
    timer: null,
    startTime: null,
    endTime: null,
    completedRounds: 0,
    audioCtx: null,
  },

  // ── Audio ────────────────────────────────────────────────────────────────
  async audioCtx() {
    if (this.state.audioCtx) return this.state.audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.state.audioCtx = new Ctx();
    return this.state.audioCtx;
  },
  playTone(freq, durationMs, type = "sine") {
    return new Promise(resolve => {
      try {
        this.audioCtx().then(c => {
          if (c.state === "suspended") c.resume();
          const osc = c.createOscillator();
          const gain = c.createGain();
          osc.type = type;
          osc.frequency.setValueAtTime(freq, c.currentTime);
          gain.gain.setValueAtTime(0.08, c.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.001, c.currentTime + durationMs / 1000);
          osc.connect(gain);
          gain.connect(c.destination);
          osc.start();
          osc.stop(c.currentTime + durationMs / 1000);
          osc.onended = () => resolve();
        }).catch(() => resolve());
      } catch { resolve(); }
    });
  },
  vibrate(patternMs) {
    try { if (navigator.vibrate) navigator.vibrate(patternMs); } catch {}
  },
  playBreatherCue(phase) {
    const freq = { inhale: 520, hold: 650, exhale: 440, hold2: 580 }[phase] || 520;
    const dur = phase === "hold" || phase === "hold2" ? 400 : 250;
    this.playTone(freq, dur, phase === "hold" ? "square" : "sine").then(() => {
      if (phase === "hold" || phase === "hold2") this.vibrate([100, 50, 100]);
      else this.vibrate([150]);
    });
  },

  // ── Session control ──────────────────────────────────────────────────────
  startSession() {
    if (this.state.timer) return;
    const p = this.state.pattern;
    if (p.inhale <= 0 && p.exhale <= 0) return;
    // Air gate: user sees alert in UI; proceeds anyway
    this.state.phase = "inhale";
    this.state.phaseTimeLeft = p.inhale;
    this.state.roundIndex = 0;
    this.state.completedRounds = 0;
    this.state.startTime = Date.now();
    this.state.endTime = null;
    this._updateBtn("Pause", "warn");
    this._enableReset(true);
    this.renderUI();
    this.tick();
  },
  pauseSession() {
    if (this.state.timer) { clearInterval(this.state.timer); this.state.timer = null; }
    this.state.phase = "idle";
    this._updateBtn("Resume", "primary");
    this.renderUI();
  },
  resetSession() {
    this.pauseSession();
    this.state.phase = "idle";
    this.state.phaseTimeLeft = this.state.pattern.inhale || 0;
    this.state.roundIndex = 0;
    this.state.completedRounds = 0;
    this.state.startTime = null;
    this.state.endTime = null;
    this._updateBtn("Start", "primary");
    this._enableReset(false);
    this.renderUI();
  },
  toggleSession() {
    if (this.state.phase === "idle" || this.state.phase === "done") this.startSession();
    else if (this.state.timer) this.pauseSession();
    else this.startSession();
  },

  // ── Tick loop ────────────────────────────────────────────────────────────
  tick() {
    if (this.state.timer) clearInterval(this.state.timer);
    this.state.timer = setInterval(() => {
      this.state.phaseTimeLeft -= 1;
      if (this.state.phaseTimeLeft <= 0) this.advancePhase();
      this.renderUI();
    }, 1000);
    this.renderUI();
  },
  advancePhase() {
    const p = this.state.pattern;
    const idx = PHASES.indexOf(this.state.phase);
    let nextIdx = idx + 1;
    this.playBreatherCue(this.state.phase);
    if (nextIdx >= PHASES.length) {
      this.state.completedRounds++;
      this.state.roundIndex++;
      if (this.state.roundIndex >= p.rounds) { this.completeSession(); return; }
      nextIdx = 0;
    }
    this.state.phase = PHASES[nextIdx];
    this.state.phaseTimeLeft = p[this.state.phase];
    this.renderUI();
  },
  completeSession() {
    if (this.state.timer) { clearInterval(this.state.timer); this.state.timer = null; }
    this.state.phase = "done";
    this.state.endTime = Date.now();
    this._updateBtn("Start", "primary");
    this.renderUI();
    this.logSession();
  },

  // ── Log session as exposure entry ────────────────────────────────────────
  logSession() {
    const p = this.state.pattern;
    const durationS = Math.round((this.state.endTime - this.state.startTime) / 1000);
    const entry = {
      recordType: "exposure",
      timestampUs: this.state.startTime * 1000,
      location: { lat: null, lon: null },
      agents: [
        { agentId: "BREATH_SESSION", value: this.state.completedRounds, unit: "count" },
        { agentId: "SESSION_DURATION_S", value: durationS, unit: "s" },
        { agentId: "BREATH_PM25", value: this.state.pm25, unit: "ug/m3" },
      ],
      source: "manual",
      measurementType: "manual",
      locationPrecision: "none",
      qualityNotes: [`Breathwork: ${p.name} ${p.inhale}·${p.hold}·${p.exhale}·${p.hold2}, ${this.state.completedRounds}/${p.rounds} rounds`],
    };
    const rec = {
      id: `breath-${Date.now()}`,
      ts: this.state.startTime,
      agents: entry.agents.map(a => ({ param: a.agentId.toLowerCase(), value: a.value, unit: a.unit, source: "manual", modelled: false, station: "user" })),
      sources: [{ name: "manual", kind: "user session", modelled: false }],
      note: entry.qualityNotes.join("; "),
      entry,
    };
    BXPShared.store.put(rec);
    try { BXPShared.appendLedgerEntry("exposure-ledger.bxp.json", entry); } catch {}
  },

  // ── UI ───────────────────────────────────────────────────────────────────
  renderUI() {
    const p = this.state.pattern;
    const $phase = BXPShared.$("phase"), $cd = BXPShared.$("countdown"), $r = BXPShared.$("rounds");
    const $circle = BXPShared.$("circle"), $wrap = BXPShared.$("circleWrap");
    $wrap.className = "circle-wrap";
    $circle.className = "circle";
    if (this.state.phase === "idle") {
      $phase.textContent = "Ready";
      $cd.textContent = p.inhale;
      $r.textContent = `0 / ${p.rounds} rounds`;
      $circle.style.transform = "scale(1)";
    } else if (this.state.phase === "done") {
      $phase.textContent = "Complete";
      $cd.textContent = "✓";
      $r.textContent = `${this.state.completedRounds} / ${p.rounds} rounds`;
      $circle.style.transform = "scale(1)";
      $circle.classList.add("inhale");
    } else {
      const phaseLabels = { inhale: "Inhale", hold: "Hold", exhale: "Exhale", hold2: "Hold" };
      $phase.textContent = phaseLabels[this.state.phase];
      $cd.textContent = Math.max(0, this.state.phaseTimeLeft);
      $r.textContent = `${this.state.roundIndex + 1} / ${p.rounds} rounds`;
      $circle.classList.add(this.state.phase);
      if (this.state.phase === "inhale") $circle.style.transform = "scale(1.15)";
      else if (this.state.phase === "exhale") $circle.style.transform = "scale(0.85)";
      else $circle.style.transform = "scale(1)";
    }
  },
  selectPreset(btn) {
    document.querySelectorAll(".preset").forEach(b => b.classList.remove("on"));
    btn.classList.add("on");
    const pat = JSON.parse(btn.dataset.pattern);
    this.state.pattern = pat;
    BXPShared.$("valInhale").textContent = pat.inhale;
    BXPShared.$("valHold").textContent = pat.hold;
    BXPShared.$("valExhale").textContent = pat.exhale;
    BXPShared.$("valHold2").textContent = pat.hold2;
    BXPShared.$("valRounds").textContent = pat.rounds;
    if (this.state.phase === "idle") this.renderUI();
  },
  adjust(key, delta) {
    const $el = BXPShared.$("val" + key.charAt(0).toUpperCase() + key.slice(1));
    let v = parseInt($el.textContent) + delta;
    if (key === "rounds") { if (v < 1) v = 1; if (v > 20) v = 20; }
    else { if (v < 0) v = 0; if (v > 30) v = 30; }
    $el.textContent = v;
    this.state.pattern[key] = v;
    if (this.state.phase === "idle") this.renderUI();
  },

  // ── Helpers ──────────────────────────────────────────────────────────────
  _updateBtn(text, cls) {
    const btn = BXPShared.$("startBtn");
    btn.textContent = text;
    btn.classList.replace(cls === "warn" ? "primary" : "warn", cls);
    btn.classList.replace(cls === "primary" ? "warn" : "primary", cls);
  },
  _enableReset(enabled) {
    BXPShared.$("resetBtn").disabled = !enabled;
  },
};

// Expose
window.BXPBreather = Breather;
