(function () {
    "use strict";

    var MIN_BPM = 20, MAX_BPM = 300, RULER_PX = 6;

    // Synthesized woodblock — two layers per click: a sine "knock" with a fast
    // pitch drop onto a low fundamental (the deep body) plus a few ms of
    // band-passed noise (the crack). Indexed [normal beat, accented beat].
    var SOUND = {
        body: { freqs: [600, 890], drop: 2.0, gains: [0.8, 1.0], durs: [0.085, 0.1] },
        crack: { freqs: [2400, 3100], q: 1.4, gains: [0.3, 0.45], dur: 0.02 }
    };

    var SIGS = ["2/4", "3/4", "4/4", "6/4", "3/8", "6/8", "9/8", "12/8"];

    var SIG_PRESETS = {
        "2/4": [2, 1],
        "3/4": [2, 1, 1],
        "4/4": [2, 1, 1, 1],
        "6/4": [2, 1, 1, 2, 1, 1],
        "3/8": [2, 1, 1],
        "6/8": [2, 1, 1, 2, 1, 1],
        "9/8": [2, 1, 1, 2, 1, 1, 2, 1, 1],
        "12/8": [2, 1, 1, 2, 1, 1, 2, 1, 1, 2, 1, 1]
    };

    var MARKINGS = [
        [40, "Grave"], [60, "Largo"], [66, "Larghetto"], [76, "Adagio"], [108, "Andante"],
        [120, "Moderato"], [156, "Allegro"], [176, "Vivace"], [200, "Presto"], [Infinity, "Prestissimo"]
    ];

    var root = document.getElementById("metronome");
    var el = {};
    root.querySelectorAll("[data-ref]").forEach(function (node) { el[node.dataset.ref] = node; });

    var m = {
        bpm: 120,
        sig: "4/4",
        accents: SIG_PRESETS["4/4"].slice(),
        volume: 0.8,
        isPlaying: false,
        currentBeat: 0,
        nextNoteTime: 0,
        notesInQueue: [],
        uiBeat: -1,
        taps: [],
        ctx: null,
        master: null,
        worker: undefined,
        timer: null,
        unlocked: false,

        beatsPerBar: function () { return this.accents.length; },

        // ---------- Audio core ----------

        ensureAudio: function () {
            if (this.ctx) return;
            var AC = window.AudioContext || window.webkitAudioContext;
            this.ctx = new AC();
            this.master = this.ctx.createGain();
            this.master.gain.value = this.volume;
            this.master.connect(this.ctx.destination);
            // 50ms of white noise, reused for every crack transient
            var len = Math.floor(this.ctx.sampleRate * 0.05);
            this.noiseBuffer = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
            var data = this.noiseBuffer.getChannelData(0);
            for (var i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
        },

        unlockAudio: function () {
            // iOS/Safari unlock: play one silent sample inside the user gesture.
            if (this.unlocked) return;
            try {
                var buffer = this.ctx.createBuffer(1, 1, 22050);
                var source = this.ctx.createBufferSource();
                source.buffer = buffer;
                source.connect(this.ctx.destination);
                source.start(0);
                this.unlocked = true;
            } catch (e) { /* non-fatal */ }
        },

        startTimer: function () {
            var self = this;
            // Baseline: a main-thread interval that always works.
            if (!this.timer) this.timer = setInterval(function () { self.scheduler(); }, 25);

            // Precision layer: a worker tick that survives background-tab throttling.
            if (this.worker === undefined) {
                try {
                    var src = "let id=null;onmessage=e=>{if(e.data&&e.data.start){clearInterval(id);id=setInterval(()=>postMessage(0),e.data.interval)}else{clearInterval(id);id=null}}";
                    this.worker = new Worker(URL.createObjectURL(new Blob([src], { type: "application/javascript" })));
                    this.worker.onmessage = function () { self.scheduler(); };
                    this.worker.onerror = function () { // async load failure (CSP, file://) — fall back silently
                        try { self.worker.terminate(); } catch (e) { /* noop */ }
                        self.worker = null;
                    };
                } catch (e) {
                    this.worker = null;
                }
            }
            if (this.worker) this.worker.postMessage({ start: true, interval: 25 });
        },

        stopTimer: function () {
            if (this.timer) { clearInterval(this.timer); this.timer = null; }
            if (this.worker) this.worker.postMessage({ start: false });
        },

        scheduler: function () {
            if (!this.isPlaying) return;
            while (this.nextNoteTime < this.ctx.currentTime + 0.15) {
                this.scheduleNote(this.currentBeat, this.nextNoteTime);
                this.advance();
            }
        },

        scheduleNote: function (beat, time) {
            this.notesInQueue.push({ beat: beat, time: time });
            if (this.notesInQueue.length > 600) this.notesInQueue.splice(0, this.notesInQueue.length - 600);
            var level = this.accents[beat] != null ? this.accents[beat] : 1;
            if (level === 0) return; // muted beat stays silent — internal-pulse practice
            this.playClick(level === 2 ? 1 : 0, time);
        },

        playClick: function (idx, time) {
            // Body: a sine that starts high and drops fast onto the fundamental — the deep "knock"
            var f0 = SOUND.body.freqs[idx];
            var osc = this.ctx.createOscillator();
            var oGain = this.ctx.createGain();
            osc.type = "sine";
            osc.frequency.setValueAtTime(f0 * SOUND.body.drop, time);
            osc.frequency.exponentialRampToValueAtTime(f0, time + 0.012);
            oGain.gain.setValueAtTime(SOUND.body.gains[idx], time);
            oGain.gain.exponentialRampToValueAtTime(0.0001, time + SOUND.body.durs[idx]);
            osc.connect(oGain);
            oGain.connect(this.master);
            osc.start(time);
            osc.stop(time + SOUND.body.durs[idx] + 0.02);

            // Crack: a few ms of band-passed noise — the bite of stick on wood
            var noise = this.ctx.createBufferSource();
            noise.buffer = this.noiseBuffer;
            var bp = this.ctx.createBiquadFilter();
            bp.type = "bandpass";
            bp.frequency.value = SOUND.crack.freqs[idx];
            bp.Q.value = SOUND.crack.q;
            var nGain = this.ctx.createGain();
            nGain.gain.setValueAtTime(SOUND.crack.gains[idx], time);
            nGain.gain.exponentialRampToValueAtTime(0.0001, time + SOUND.crack.dur);
            noise.connect(bp);
            bp.connect(nGain);
            nGain.connect(this.master);
            noise.start(time);
            noise.stop(time + SOUND.crack.dur + 0.01);
        },

        advance: function () {
            this.nextNoteTime += 60.0 / this.bpm;
            this.currentBeat = (this.currentBeat + 1) % this.beatsPerBar();
        },

        // ---------- Transport ----------

        toggle: function () { this.isPlaying ? this.stop() : this.start(); },

        start: function () {
            if (this.isPlaying) return;
            var self = this;
            this.ensureAudio();
            this.unlockAudio();
            var go = function () {
                if (self.isPlaying) return;
                self.isPlaying = true;
                self.currentBeat = 0;
                self.uiBeat = -1;
                self.notesInQueue = [];
                self.nextNoteTime = self.ctx.currentTime + 0.08;
                self.startTimer();
                el.startBtn.classList.add("is-playing");
                el.startBtn.textContent = "Stop";
                self._raf = requestAnimationFrame(function () { self.draw(); });
            };
            if (this.ctx.state !== "running") {
                this.ctx.resume().then(go, go);
                setTimeout(function () { if (!self.isPlaying) go(); }, 200); // belt and suspenders
            } else {
                go();
            }
        },

        stop: function () {
            if (!this.isPlaying) return;
            this.isPlaying = false;
            this.stopTimer();
            cancelAnimationFrame(this._raf);
            this.notesInQueue = [];
            this.uiBeat = -1;
            Array.prototype.forEach.call(el.dots.children, function (d) { d.classList.remove("is-on", "is-pulse"); });
            el.startBtn.classList.remove("is-playing");
            el.startBtn.textContent = "Start";
        },

        // ---------- Visual sync (reads the audio clock) ----------

        draw: function () {
            if (!this.isPlaying) return;
            var now = this.ctx.currentTime;
            var latest = null;
            while (this.notesInQueue.length && this.notesInQueue[0].time <= now) {
                latest = this.notesInQueue.shift();
            }
            if (latest && latest.beat !== this.uiBeat) this.highlight(latest.beat);
            var self = this;
            this._raf = requestAnimationFrame(function () { self.draw(); });
        },

        highlight: function (index) {
            this.uiBeat = index;
            var dots = el.dots.children;
            for (var j = 0; j < dots.length; j++) {
                var node = dots[j];
                node.classList.toggle("is-on", j === index);
                if (j === index) {
                    node.classList.remove("is-pulse");
                    void node.offsetWidth;
                    node.classList.add("is-pulse");
                }
            }
        },

        // ---------- Tempo ----------

        setBpm: function (value, opts) {
            opts = opts || {};
            var v = Math.round(Number(value));
            if (isNaN(v)) return;
            this.bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, v));
            if (!opts.fromInput) el.bpmInput.value = this.bpm;
            this.updateRuler();
            this.updateMarking();
        },

        nudge: function (delta) { this.setBpm(this.bpm + delta); },

        updateMarking: function () {
            for (var i = 0; i < MARKINGS.length; i++) {
                if (this.bpm < MARKINGS[i][0]) { el.marking.textContent = MARKINGS[i][1]; return; }
            }
        },

        // ---------- Tempo ruler ----------

        buildRulerLabels: function () {
            el.rulerLabels.innerHTML = "";
            for (var v = MIN_BPM; v <= MAX_BPM; v += 20) {
                var s = document.createElement("span");
                s.textContent = v;
                s.style.left = (v - MIN_BPM) * RULER_PX + "px";
                el.rulerLabels.appendChild(s);
            }
        },

        updateRuler: function () {
            el.rulerTrack.style.transform = "translateX(" + (-(this.bpm - MIN_BPM) * RULER_PX) + "px)";
        },

        // ---------- Tap tempo ----------

        tap: function () {
            this.ensureAudio();
            this.unlockAudio();
            if (this.ctx.state !== "running") this.ctx.resume();
            var now = performance.now();
            if (this.taps.length && now - this.taps[this.taps.length - 1] > 2200) this.taps = [];
            this.taps.push(now);
            if (this.taps.length > 8) this.taps.shift();
            if (!this.isPlaying) this.playClick(0, this.ctx.currentTime + 0.001);
            if (this.taps.length >= 2) {
                var sum = 0;
                for (var i = 1; i < this.taps.length; i++) sum += this.taps[i] - this.taps[i - 1];
                this.setBpm(60000 / (sum / (this.taps.length - 1)));
            }
            el.tapBtn.classList.add("is-flash");
            clearTimeout(this._tapFlashT);
            var btn = el.tapBtn;
            this._tapFlashT = setTimeout(function () { btn.classList.remove("is-flash"); }, 130);
        },

        // ---------- Time signature ----------

        setSignature: function (sig, btn) {
            this.sig = sig;
            this.accents = SIG_PRESETS[sig].slice();
            if (this.currentBeat >= this.beatsPerBar()) this.currentBeat = 0;
            root.querySelectorAll("[data-sig]").forEach(function (chip) {
                var active = chip === btn;
                chip.classList.toggle("is-active", active);
                chip.setAttribute("aria-pressed", active);
            });
            el.segPill.style.transform = "translateX(" + (SIGS.indexOf(sig) * 100) + "%)";
            el.unit.textContent = sig.split("/")[1] === "8" ? "♪" : "♩";
            this.renderDots();
        },

        // ---------- Beat dots ----------

        renderDots: function () {
            var self = this;
            el.dots.innerHTML = "";
            this.accents.forEach(function (level, i) {
                var dot = document.createElement("button");
                dot.type = "button";
                dot.className = "met-dot" + (level === 2 ? " is-accent" : level === 0 ? " is-mute" : "");
                if (self.isPlaying && i === self.uiBeat) dot.classList.add("is-on");
                var state = ["muted", "normal", "accented"][level];
                dot.title = "Beat " + (i + 1) + ": " + state + " — tap to change";
                dot.setAttribute("aria-label", dot.title);
                dot.addEventListener("click", function () {
                    self.accents[i] = (self.accents[i] + 2) % 3; // accent → normal → mute
                    self.renderDots();
                });
                el.dots.appendChild(dot);
            });
        }
    };

    // ---------- Wiring ----------

    el.startBtn.addEventListener("click", function () { m.toggle(); this.blur(); });
    el.tapBtn.addEventListener("click", function () { m.tap(); this.blur(); });

    el.bpmInput.addEventListener("input", function () {
        var v = parseInt(this.value, 10);
        if (v >= MIN_BPM && v <= MAX_BPM) m.setBpm(v, { fromInput: true });
    });
    el.bpmInput.addEventListener("change", function () {
        var v = parseInt(this.value, 10);
        m.setBpm(isNaN(v) ? 120 : v);
    });

    el.volume.addEventListener("input", function () {
        m.volume = Number(this.value);
        this.style.setProperty("--fill", (m.volume * 100) + "%");
        if (m.master) m.master.gain.setTargetAtTime(m.volume, m.ctx.currentTime, 0.01);
    });

    // Ruler: drag like the weight on a mechanical metronome
    (function () {
        var dragging = false, dragX = 0, dragBpm = 120;
        el.ruler.addEventListener("pointerdown", function (e) {
            dragging = true;
            dragX = e.clientX;
            dragBpm = m.bpm;
            el.ruler.classList.add("is-drag");
            el.ruler.setPointerCapture(e.pointerId);
        });
        el.ruler.addEventListener("pointermove", function (e) {
            if (!dragging) return;
            var target = dragBpm - (e.clientX - dragX) / RULER_PX;
            m.setBpm(target);
            if (m.bpm !== Math.round(target)) { // hit a bound — re-anchor so release isn't sticky
                dragBpm = m.bpm;
                dragX = e.clientX;
            }
        });
        function end(e) {
            if (!dragging) return;
            dragging = false;
            el.ruler.classList.remove("is-drag");
            try { el.ruler.releasePointerCapture(e.pointerId); } catch (err) { /* noop */ }
        }
        el.ruler.addEventListener("pointerup", end);
        el.ruler.addEventListener("pointercancel", end);
        el.ruler.addEventListener("wheel", function (e) {
            e.preventDefault();
            var d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : -e.deltaY;
            if (d !== 0) m.nudge(d > 0 ? 1 : -1);
        }, { passive: false });
    })();

    // − / + steppers with press-and-hold
    var heldFired = false, holdT = null, holdI = null;
    function holdEnd() {
        if (holdT) { clearTimeout(holdT); holdT = null; }
        if (holdI) { clearInterval(holdI); holdI = null; }
    }
    root.querySelectorAll(".met-step").forEach(function (btn) {
        var dir = parseInt(btn.dataset.step, 10);
        btn.addEventListener("click", function (e) {
            if (heldFired) { heldFired = false; return; }
            m.nudge(dir * (e.shiftKey ? 5 : 1));
            btn.blur();
        });
        btn.addEventListener("pointerdown", function () {
            holdEnd();
            holdT = setTimeout(function () {
                heldFired = true;
                holdI = setInterval(function () { m.nudge(dir); }, 60);
            }, 450);
        });
        btn.addEventListener("pointerup", holdEnd);
        btn.addEventListener("pointerleave", holdEnd);
    });

    root.querySelectorAll("[data-sig]").forEach(function (btn) {
        btn.addEventListener("click", function () { m.setSignature(btn.dataset.sig, btn); btn.blur(); });
    });

    // Keep audio alive when the tab regains focus
    document.addEventListener("visibilitychange", function () {
        if (m.isPlaying && m.ctx && m.ctx.state === "suspended") m.ctx.resume();
    });

    // Keyboard (silent): Space start/stop · T tap · arrows ±1 (Shift ±5) · Esc stop
    window.addEventListener("keydown", function (e) {
        var a = document.activeElement;
        var tag = a ? a.tagName : "";
        var isField = tag === "INPUT" || tag === "TEXTAREA" || (a && a.isContentEditable);
        var isTexty = isField && !(tag === "INPUT" && (a.type === "range" || a.type === "checkbox"));

        if (e.code === "Space") {
            if (isTexty) return;
            e.preventDefault();
            m.toggle();
            if (a && a.blur) a.blur();
        } else if (e.key === "t" || e.key === "T") {
            if (isTexty) return;
            m.tap();
        } else if (e.key === "ArrowUp" || e.key === "ArrowRight") {
            if (isField) return;
            e.preventDefault();
            m.nudge(e.shiftKey ? 5 : 1);
        } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
            if (isField) return;
            e.preventDefault();
            m.nudge(e.shiftKey ? -5 : -1);
        } else if (e.key === "Escape") {
            m.stop();
        }
    });

    // Init
    m.buildRulerLabels();
    m.renderDots();
    m.setBpm(120);
})();
