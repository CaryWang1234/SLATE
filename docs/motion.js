/* SLATE site · interactions.
   Theme, drawer, copy button, OS-aware download label, nav shadow.
   No animation library; the page reads without this file. */
(function () {
  var zh = /^zh/i.test(document.documentElement.lang || "");
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ── Theme ─────────────────────────────── */
  var themeBtn = document.getElementById("theme-toggle");
  function label(t) {
    if (zh) return t === "light" ? "深色" : "浅色";
    return t === "light" ? "Dark" : "Light";
  }
  function applyTheme(t) {
    document.body.dataset.theme = t;
    if (themeBtn) themeBtn.textContent = label(t);
    try { localStorage.setItem("slate-site-theme", t); } catch (e) {}
  }
  var saved = "light";
  try { saved = localStorage.getItem("slate-site-theme") || "light"; } catch (e) {}
  applyTheme(saved);
  if (themeBtn) {
    themeBtn.addEventListener("click", function () {
      applyTheme(document.body.dataset.theme === "light" ? "dark" : "light");
    });
  }

  /* ── Drawer ────────────────────────────── */
  var overlay = document.getElementById("mobile-drawer-overlay");
  var burger = document.getElementById("nav-hamburger");
  var closeBtn = document.getElementById("drawer-close");
  function openDrawer() {
    if (!overlay) return;
    overlay.classList.add("open");
    if (burger) burger.classList.add("active");
    document.body.style.overflow = "hidden";
  }
  function closeDrawer() {
    if (!overlay) return;
    overlay.classList.remove("open");
    if (burger) burger.classList.remove("active");
    document.body.style.overflow = "";
  }
  if (burger) {
    burger.addEventListener("click", function () {
      overlay && overlay.classList.contains("open") ? closeDrawer() : openDrawer();
    });
  }
  if (closeBtn) closeBtn.addEventListener("click", closeDrawer);
  if (overlay) {
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) closeDrawer();
    });
    overlay.querySelectorAll("a[href^='#']").forEach(function (a) {
      a.addEventListener("click", closeDrawer);
    });
  }
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeDrawer();
  });

  /* ── Copy clone command ────────────────── */
  var cloneCmd = document.getElementById("clone-cmd");
  var copyBtn = document.getElementById("copy-clone");
  if (cloneCmd && copyBtn) {
    var idle = copyBtn.textContent;
    var flash = function (text) {
      copyBtn.textContent = text;
      copyBtn.classList.add("done");
      setTimeout(function () {
        copyBtn.textContent = idle;
        copyBtn.classList.remove("done");
      }, 1600);
    };
    var fallback = function () {
      var range = document.createRange();
      range.selectNodeContents(cloneCmd);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      sel.removeAllRanges();
      if (ok) flash(zh ? "已复制" : "Copied");
    };
    copyBtn.addEventListener("click", function () {
      var text = cloneCmd.textContent.trim();
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(function () {
          flash(zh ? "已复制" : "Copied");
        }, fallback);
      } else {
        fallback();
      }
    });
  }

  /* ── Name the installer for this platform ── */
  var dlBtn = document.getElementById("btn-dl");
  if (dlBtn) {
    var raw = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
    var os = /win/i.test(raw) ? "Windows" : /mac|iphone|ipad/i.test(raw) ? "macOS" : "";
    if (os && !zh) dlBtn.textContent = "Download for " + os;
    if (os && zh) dlBtn.textContent = "下载 " + os + " 版";
  }

  /* ── Hairline under the nav once scrolled ── */
  var nav = document.getElementById("nav");
  var ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(function () {
      if (nav) nav.classList.toggle("scrolled", window.scrollY > 8);
      ticking = false;
    });
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  if (reduced) {
    document.documentElement.style.scrollBehavior = "auto";
  }
})();
