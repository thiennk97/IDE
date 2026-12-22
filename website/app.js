(() => {
  const REPO = "thiennk97/IDE";
  const FALLBACK_VERSION = "v0.1.0";
  const FALLBACK_MAC_URL = `https://github.com/${REPO}/raw/main/MatchBoxIDE_0.1.0_aarch64.dmg`;
  const FALLBACK_WIN_URL = `https://github.com/${REPO}/raw/main/MatchBoxIDE_0.1.0_x64-setup.exe`;

  const ua = navigator.userAgent || "";
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || ua);
  const isWin = /Win/i.test(navigator.platform || ua);

  const navVer = document.getElementById("nav-version");
  const latestVerEl = document.getElementById("latest-ver-label");
  const latestDateEl = document.getElementById("latest-date-label");
  const pillText = document.getElementById("release-pill-text");
  const heroBtn = document.getElementById("hero-download-btn");
  const heroLabel = document.getElementById("hero-download-label");
  const macLink = document.getElementById("mac-download-link");
  const winLink = document.getElementById("win-download-link");
  const macSize = document.getElementById("mac-size");
  const winSize = document.getElementById("win-size");
  const notesBox = document.getElementById("release-notes-box");
  const notesContent = document.getElementById("release-notes-content");

  // 1) PIKOTARO PPAP beat stepper + Real Web Audio funky synth music!
  const ppapLines = Array.from(document.querySelectorAll(".ppap-line"));
  const musicBtn = document.getElementById("ppap-music-btn");
  let ppapStep = 0;
  let ppapTimer = null;
  let audioCtx = null;
  let isPlayingMusic = false;
  let beatStepTimer = null;

  function renderPpapStep(idx) {
    ppapLines.forEach((el, i) => {
      el.classList.toggle("active", i === idx);
    });
  }

  function startVisualCycle() {
    if (ppapTimer) clearInterval(ppapTimer);
    ppapTimer = setInterval(() => {
      if (isPlayingMusic) return;
      ppapStep = (ppapStep + 1) % ppapLines.length;
      renderPpapStep(ppapStep);
    }, 1900);
  }

  function playNote(ctx, freq, startTime, duration, type = "triangle", gainPeak = 0.14) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(gainPeak, startTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }

  function playKick(ctx, startTime) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(140, startTime);
    osc.frequency.exponentialRampToValueAtTime(38, startTime + 0.12);
    gain.gain.setValueAtTime(0.28, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + 0.15);
  }

  function playHiHat(ctx, startTime) {
    const bufferSize = Math.floor(ctx.sampleRate * 0.04);
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "highpass";
    filter.frequency.value = 6500;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.08, startTime);
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.038);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(startTime);
  }

  function stopPpapMusic() {
    isPlayingMusic = false;
    if (beatStepTimer) {
      clearInterval(beatStepTimer);
      beatStepTimer = null;
    }
    if (musicBtn) {
      musicBtn.textContent = "🔊 Phát nhạc PPAP";
      musicBtn.classList.remove("playing");
    }
  }

  function startPpapMusic() {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return;
    if (!audioCtx) audioCtx = new AudioCtor();
    if (audioCtx.state === "suspended") void audioCtx.resume();

    isPlayingMusic = true;
    if (musicBtn) {
      musicBtn.textContent = "⏹ Dừng nhạc";
      musicBtn.classList.add("playing");
    }

    // 136 BPM funky PPAP-inspired electronic groove (32 sixteenth/eighth steps = 4 bars, 1 bar per lyric line)
    const BPM = 136;
    const stepMs = (60 / BPM / 2) * 1000; // 8th-note step (~220ms)
    const bassLine = [
      110, 0, 110, 130.8, 146.8, 0, 130.8, 110,
      110, 0, 110, 130.8, 164.8, 0, 146.8, 130.8,
      146.8, 0, 164.8, 0, 220, 196, 164.8, 146.8,
      110, 130.8, 146.8, 164.8, 220, 0, 110, 0,
    ];
    const leadLine = [
      440, 0, 523.3, 440, 587.3, 0, 523.3, 0,
      440, 0, 523.3, 440, 659.3, 0, 587.3, 0,
      784, 0, 659.3, 587.3, 880, 0, 784, 659.3,
      587.3, 523.3, 440, 523.3, 880, 0, 440, 0,
    ];

    let step = 0;
    const tick = () => {
      if (!isPlayingMusic || !audioCtx) return;
      const now = audioCtx.currentTime;
      const i = step % 32;
      const lyricIdx = Math.floor(i / 8);
      renderPpapStep(lyricIdx);

      // Four-on-the-floor kick + offbeat hi-hat
      if (i % 2 === 0) playKick(audioCtx, now);
      else playHiHat(audioCtx, now);

      // Extra punch boom on "Bùm! -> MatchBoxIDE!"
      if (i === 16 || i === 24) {
        playNote(audioCtx, 880, now, 0.22, "sawtooth", 0.12);
      }

      if (bassLine[i] > 0) {
        playNote(audioCtx, bassLine[i], now, 0.18, "sawtooth", 0.09);
      }
      if (leadLine[i] > 0) {
        playNote(audioCtx, leadLine[i], now, 0.16, "square", 0.065);
      }

      step++;
      // Auto-stop after 2 full loops (~14 seconds) so it never annoys the user
      if (step >= 64) {
        stopPpapMusic();
      }
    };

    tick();
    beatStepTimer = setInterval(tick, stepMs);
  }

  if (ppapLines.length > 0) {
    startVisualCycle();
    ppapLines.forEach((el, i) => {
      el.addEventListener("click", () => {
        ppapStep = i;
        renderPpapStep(i);
      });
    });
    musicBtn?.addEventListener("click", () => {
      if (isPlayingMusic) stopPpapMusic();
      else startPpapMusic();
    });
  }

  // 2) Highlight visitor OS & bind live GitHub Release links
  if (isMac) {
    document.getElementById("dl-card-mac")?.classList.add("recommended");
    const tag = document.getElementById("rec-mac");
    if (tag) tag.hidden = false;
    if (heroLabel) heroLabel.textContent = "Tải cho macOS (Apple Silicon)";
  } else if (isWin) {
    document.getElementById("dl-card-win")?.classList.add("recommended");
    const tag = document.getElementById("rec-win");
    if (tag) tag.hidden = false;
    if (heroLabel) heroLabel.textContent = "Tải cho Windows (64-bit)";
  }

  if (macLink) macLink.href = FALLBACK_MAC_URL;
  if (winLink) winLink.href = FALLBACK_WIN_URL;
  if (heroBtn) {
    heroBtn.href = isWin ? FALLBACK_WIN_URL : isMac ? FALLBACK_MAC_URL : "#download";
  }

  function fmtSize(bytes) {
    if (!bytes) return "";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((rel) => {
      if (!rel || !rel.tag_name) return;
      const ver = rel.tag_name;
      if (navVer) navVer.textContent = ver;
      if (latestVerEl) latestVerEl.textContent = ver;
      if (rel.published_at && latestDateEl) {
        latestDateEl.textContent = ` • Phát hành ${rel.published_at.slice(0, 10)}`;
      }
      if (pillText) {
        pillText.textContent = `Phiên bản mới nhất ${ver} • Hỗ trợ Auto-Update trực tiếp trong App`;
      }

      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const macAsset = assets.find((a) => /\.dmg$/i.test(a.name));
      const winAsset = assets.find((a) => /setup\.exe$/i.test(a.name) || /\.msi$/i.test(a.name));

      if (macAsset && macLink) {
        macLink.href = macAsset.browser_download_url;
        if (macSize) macSize.textContent = fmtSize(macAsset.size);
      }
      if (winAsset && winLink) {
        winLink.href = winAsset.browser_download_url;
        if (winSize) winSize.textContent = fmtSize(winAsset.size);
      }
      if (heroBtn) {
        if (isMac && macAsset) heroBtn.href = macAsset.browser_download_url;
        else if (isWin && winAsset) heroBtn.href = winAsset.browser_download_url;
      }

      if (rel.body && rel.body.trim() && notesBox && notesContent) {
        notesContent.textContent = rel.body.trim();
        notesBox.hidden = false;
      }
    })
    .catch(() => {
      if (navVer) navVer.textContent = FALLBACK_VERSION;
    });

  // 3) Copy buttons
  document.querySelectorAll(".copy-btn[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const text = btn.getAttribute("data-copy") || "";
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = "Đã copy ✓";
        setTimeout(() => {
          btn.textContent = orig;
        }, 1800);
      } catch {
        // ignore
      }
    });
  });
})();
