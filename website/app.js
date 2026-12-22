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

  // Highlight visitor's OS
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

  // Set default fallback links immediately so download works even before first GitHub Release tag
  if (macLink) macLink.href = FALLBACK_MAC_URL;
  if (winLink) winLink.href = FALLBACK_WIN_URL;
  if (heroBtn) {
    heroBtn.href = isWin ? FALLBACK_WIN_URL : isMac ? FALLBACK_MAC_URL : "#download";
  }

  function fmtSize(bytes) {
    if (!bytes) return "";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  // Fetch live latest release from GitHub Releases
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
        pillText.textContent = `Phiên bản mới nhất ${ver} • Hỗ trợ tự động cập nhật trong App`;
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

  // Animate benchmark bars when scrolled into view
  const bars = Array.from(document.querySelectorAll(".bar-fill[data-width]"));
  const animateBars = () => {
    bars.forEach((el) => {
      el.style.width = `${el.getAttribute("data-width")}%`;
    });
  };

  if ("IntersectionObserver" in window && bars.length > 0) {
    const benchSec = document.getElementById("benchmarks");
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          animateBars();
          obs.disconnect();
        }
      },
      { threshold: 0.15 }
    );
    if (benchSec) obs.observe(benchSec);
    else animateBars();
  } else {
    animateBars();
  }

  // Copy buttons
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
