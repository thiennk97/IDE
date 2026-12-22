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

  // 1) PIKOTARO PPAP beat stepper
  const ppapLines = Array.from(document.querySelectorAll(".ppap-line"));
  let ppapStep = 0;
  let ppapTimer = null;

  function renderPpapStep(idx) {
    ppapLines.forEach((el, i) => {
      el.classList.toggle("active", i === idx);
    });
  }

  function startPpapBeat() {
    if (ppapTimer) clearInterval(ppapTimer);
    ppapStep = 0;
    renderPpapStep(0);
    ppapTimer = setInterval(() => {
      ppapStep = (ppapStep + 1) % ppapLines.length;
      renderPpapStep(ppapStep);
    }, 1850);
  }

  if (ppapLines.length > 0) {
    startPpapBeat();
    ppapLines.forEach((el, i) => {
      el.addEventListener("click", () => {
        ppapStep = i;
        renderPpapStep(i);
      });
    });
    document.getElementById("ppap-replay-btn")?.addEventListener("click", startPpapBeat);
  }

  // 2) Interactive Multi-Agent Provider Switcher demo
  const PROVIDER_DEMOS = {
    antigravity: {
      tabs: [
        { label: "Fix N+1 AuditLog", running: true, active: true, queue: "+1 queued" },
        { label: "Refactor Offer API", running: true },
        { label: "PR #418 Review", done: true },
      ],
      user: "Check app/models/long_term_offer.rb:45 tối ưu query và chạy RSpec luôn giúp anh",
      tools: [
        { ok: true, text: "✓ Read app/models/long_term_offer.rb (L1-L120)" },
        { ok: true, text: "✓ Edit app/models/long_term_offer.rb (+14 -9)" },
        { running: true, text: "✦ Running bundle exec rspec spec/models/long_term_offer_spec.rb..." },
      ],
      reply:
        "Đang chạy test ở nền — anh có thể bấm <strong>+</strong> mở thêm tab khác hoặc nhảy sang <strong>Claude / Codex</strong> làm task khác mà không bị ngắt luồng này.",
      model: "✦ Gemini 4 Neon · <strong>High</strong>",
      segs: ["Low", "Med", "High", "XHigh"],
      activeSeg: 2,
    },
    claude: {
      tabs: [
        { label: "Review MR #892", running: true, active: true },
        { label: "Draft Migration SQL", done: true },
      ],
      user: "Review kỹ security & edge case của nhánh feature/offer-v2 giúp anh",
      tools: [
        { ok: true, text: "✓ git diff origin/main...HEAD (14 files)" },
        { running: true, text: "✦ Inspecting authorization checks in controllers..." },
      ],
      reply:
        "Phát hiện 1 chỗ thiếu scope theo <code>corporation_id</code> ở <code>OffersController#update</code>. Đang tự viết RSpec verify case này song song với luồng Antigravity.",
      model: "🤖 Claude Opus 5.5 · <strong>High</strong>",
      segs: ["Low", "Med", "High"],
      activeSeg: 2,
    },
    codex: {
      tabs: [
        { label: "Generate RSpec Suite", done: true, active: true },
        { label: "RuboCop Auto-fix", done: true },
      ],
      user: "Viết đủ unit spec cho AuditLogTracker và chạy rubocop pass xanh",
      tools: [
        { ok: true, text: "✓ Created spec/lib/api/admin/utils/audit_log_tracker_spec.rb" },
        { ok: true, text: "✓ rspec: 18 examples, 0 failures" },
        { ok: true, text: "✓ rubocop: no offenses detected" },
      ],
      reply:
        "Hoàn tất 18/18 test case và sạch RuboCop. Chấm xanh <strong>Done</strong> tự báo khi anh đang code ở tab Antigravity!",
      model: "⌘ OpenAI Codex · <strong>Auto</strong>",
      segs: ["Low", "Med", "High"],
      activeSeg: 1,
    },
  };

  const stripEl = document.getElementById("spot-thread-strip");
  const chatEl = document.getElementById("spot-chat-preview");

  function renderProviderDemo(key) {
    const d = PROVIDER_DEMOS[key];
    if (!d || !stripEl || !chatEl) return;

    stripEl.innerHTML =
      d.tabs
        .map(
          (t) =>
            `<div class="spot-thread-tab ${t.active ? "active" : ""} ${t.done ? "done" : ""}">` +
            (t.running
              ? `<span class="sparkle-glyph">✦</span>`
              : t.done
                ? `<span class="done-dot"></span>`
                : "") +
            `<span>${t.label}</span>` +
            (t.queue ? `<span class="queue-pill">${t.queue}</span>` : "") +
            `</div>`
        )
        .join("") +
      `<div class="spot-thread-plus" title="New Parallel Thread (0ms UI / 15ms warm worker)">+</div>`;

    chatEl.innerHTML =
      `<div class="spot-msg-user">${d.user}</div>` +
      `<div class="spot-msg-ai">` +
      d.tools
        .map((tl) => `<div class="spot-tool ${tl.ok ? "ok" : "running"}">${tl.text}</div>`)
        .join("") +
      `<p>${d.reply}</p>` +
      `</div>` +
      `<div class="spot-composer-bar">` +
      `<span class="spot-model-chip">${d.model}</span>` +
      `<span class="spot-model-seg">` +
      d.segs
        .map((s, idx) => `<span class="${idx === d.activeSeg ? "on" : ""}">${s}</span>`)
        .join("") +
      `</span>` +
      `</div>`;
  }

  document.querySelectorAll(".prov-tab[data-provider]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".prov-tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderProviderDemo(btn.getAttribute("data-provider"));
    });
  });

  // 3) Highlight visitor OS & bind live GitHub Release links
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

  // 4) Copy buttons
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
