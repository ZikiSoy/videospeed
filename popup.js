document.addEventListener("DOMContentLoaded", function () {
  document.querySelector("#config").addEventListener("click", function () {
    window.open(chrome.runtime.getURL("options.html"));
  });

  document.querySelector("#about").addEventListener("click", function () {
    window.open("https://github.com/ZikiSoy/videospeed");
  });

  document.querySelector("#feedback").addEventListener("click", function () {
    window.open("https://github.com/ZikiSoy/videospeed/issues");
  });

  document.querySelector("#enable").addEventListener("click", function () {
    toggleEnabled(true, settingsSavedReloadMessage);
  });

  document.querySelector("#disable").addEventListener("click", function () {
    toggleEnabled(false, settingsSavedReloadMessage);
  });

  var downloadCurrentBtn = document.querySelector("#download-current");
  if (downloadCurrentBtn) {
    downloadCurrentBtn.addEventListener("click", function () {
      if (!chrome.tabs || typeof chrome.tabs.query !== "function") return;
      downloadCurrentBtn.disabled = true;
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        var tab = tabs && tabs[0];
        if (!tab || typeof tab.id !== "number") {
          downloadCurrentBtn.disabled = false;
          setStatusMessage("No active tab found");
          return;
        }
        chrome.tabs.sendMessage(tab.id, { type: "vscTriggerDownload" }, function (resp) {
          downloadCurrentBtn.disabled = false;
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            setStatusMessage("No playable video found on this page");
            return;
          }
          setStatusMessage("Download started");
        });
      });
    });
  }

  chrome.storage.sync.get({ enabled: true }, function (storage) {
    toggleEnabledUI(storage.enabled);
  });

  function toggleEnabled(enabled, callback) {
    chrome.storage.sync.set(
      {
        enabled: enabled
      },
      function () {
        toggleEnabledUI(enabled);
        if (callback) callback(enabled);
      }
    );
  }

  function toggleEnabledUI(enabled) {
    document.querySelector("#enable").classList.toggle("hide", enabled);
    document.querySelector("#disable").classList.toggle("hide", !enabled);

    const suffix = `${enabled ? "" : "_disabled"}.png`;
    if (chrome.browserAction && typeof chrome.browserAction.setIcon === "function") {
      try {
        chrome.browserAction.setIcon({
          path: {
            "19": "icons/icon19" + suffix,
            "38": "icons/icon38" + suffix,
            "48": "icons/icon48" + suffix
          }
        });
      } catch (e) {}
    }
  }

  function settingsSavedReloadMessage(enabled) {
    setStatusMessage(
      `${enabled ? "Enabled" : "Disabled"}. Reload page to see changes`
    );
  }

  function setStatusMessage(str) {
    const status_element = document.querySelector("#status");
    status_element.classList.toggle("hide", false);
    status_element.innerText = str;
  }

  // --- Live background downloads status panel -------------------------------

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "0 B";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function formatSpeed(bps) {
    if (!bps || bps <= 0) return "";
    return formatBytes(bps) + "/s";
  }

  var popupPort = null;
  var downloadsSection = document.querySelector("#downloads-section");
  var downloadsDivider = document.querySelector("#downloads-divider");
  var downloadsCount = document.querySelector("#downloads-count");
  var downloadsClear = document.querySelector("#downloads-clear");
  var downloadsList = document.querySelector("#downloads-list");
  var cardCache = new Map(); // jobId -> { card, kindEl, titleEl, cancelBtn, leftEl, speedEl, statusEl, barFill, threadsWrap, threadRows }

  function createJobCard(job) {
    var card = document.createElement("div");
    card.className = "dl-card";

    var top = document.createElement("div");
    top.className = "dl-card-top";

    var kindEl = document.createElement("span");
    kindEl.className = "dl-kind";
    top.appendChild(kindEl);

    var titleEl = document.createElement("span");
    titleEl.className = "dl-title";
    top.appendChild(titleEl);

    var cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "dl-cancel hide";
    cancelBtn.textContent = "×";
    cancelBtn.title = "Cancel download";
    cancelBtn.addEventListener("click", function () {
      if (popupPort) {
        try {
          popupPort.postMessage({ type: "cancelJob", id: job.id });
        } catch (e) {}
      }
    });
    top.appendChild(cancelBtn);
    card.appendChild(top);

    var meta = document.createElement("div");
    meta.className = "dl-meta";

    var leftEl = document.createElement("span");
    leftEl.className = "dl-meta-left";
    meta.appendChild(leftEl);

    var rightWrap = document.createElement("span");
    rightWrap.className = "dl-meta-right";

    var speedEl = document.createElement("span");
    rightWrap.appendChild(speedEl);

    var statusEl = document.createElement("span");
    statusEl.className = "dl-status-tag";
    rightWrap.appendChild(statusEl);
    meta.appendChild(rightWrap);
    card.appendChild(meta);

    var barTrack = document.createElement("div");
    barTrack.className = "dl-bar-track";
    var barFill = document.createElement("div");
    barFill.className = "dl-bar-fill";
    barTrack.appendChild(barFill);
    card.appendChild(barTrack);

    var threadsWrap = document.createElement("div");
    threadsWrap.className = "dl-threads hide";
    card.appendChild(threadsWrap);

    return {
      card: card,
      kindEl: kindEl,
      titleEl: titleEl,
      cancelBtn: cancelBtn,
      leftEl: leftEl,
      speedEl: speedEl,
      statusEl: statusEl,
      barFill: barFill,
      threadsWrap: threadsWrap,
      threadRows: []
    };
  }

  function createThreadRow() {
    var row = document.createElement("div");
    row.className = "dl-thread-row";

    var label = document.createElement("span");
    label.className = "dl-thread-label";
    var dot = document.createElement("span");
    dot.className = "dl-thread-dot";
    var labelText = document.createTextNode("");
    label.appendChild(dot);
    label.appendChild(labelText);
    row.appendChild(label);

    var tTrack = document.createElement("div");
    tTrack.className = "dl-thread-bar-track";
    var tFill = document.createElement("div");
    tFill.className = "dl-thread-bar-fill";
    tTrack.appendChild(tFill);
    row.appendChild(tTrack);

    var val = document.createElement("span");
    val.className = "dl-thread-val";
    row.appendChild(val);

    return { row: row, dot: dot, labelText: labelText, tFill: tFill, val: val };
  }

  function updateJobCard(entry, job) {
    var isRunning = job.status === "running" || job.status === "muxing";
    entry.kindEl.textContent = (job.kind || "MP4").toUpperCase();
    entry.titleEl.textContent = job.title || "video";
    entry.titleEl.title = job.title || "video";
    entry.cancelBtn.classList.toggle("hide", !isRunning);

    var leftText = "";
    if (job.totalBytes > 0) {
      leftText = formatBytes(job.downloadedBytes) + " / " + formatBytes(job.totalBytes);
    } else if (job.totalSegs > 0) {
      leftText =
        job.completedSegs +
        "/" +
        job.totalSegs +
        " segs · " +
        formatBytes(job.downloadedBytes);
    } else if (job.downloadedBytes > 0) {
      leftText = formatBytes(job.downloadedBytes);
    } else {
      leftText = job.statusText || "";
    }
    entry.leftEl.textContent = leftText;
    entry.leftEl.title = leftText;

    entry.speedEl.textContent =
      job.status === "running" && job.speedBps > 0 ? formatSpeed(job.speedBps) : "";

    entry.statusEl.className = "dl-status-tag";
    entry.statusEl.title = "";
    if (job.status === "done") {
      entry.statusEl.classList.add("done");
      entry.statusEl.textContent = "Done";
    } else if (job.status === "error") {
      entry.statusEl.classList.add("error");
      entry.statusEl.textContent = "Error";
      entry.statusEl.title = job.statusText || "Error";
    } else if (job.status === "cancelled") {
      entry.statusEl.textContent = "Cancelled";
    } else if (job.status === "muxing") {
      entry.statusEl.textContent = "Muxing";
    } else {
      entry.statusEl.textContent = (job.pct || 0) + "%";
    }

    entry.barFill.className = "dl-bar-fill";
    if (job.status === "done") entry.barFill.classList.add("done");
    else if (job.status === "error") entry.barFill.classList.add("error");
    else if (job.status === "muxing") entry.barFill.classList.add("muxing");
    var overallPct = job.status === "done" ? 100 : Math.max(0, Math.min(100, job.pct || 0));
    entry.barFill.style.width = overallPct + "%";

    var threads = Array.isArray(job.threads) ? job.threads : [];
    entry.threadsWrap.classList.toggle("hide", threads.length === 0);

    while (entry.threadRows.length < threads.length) {
      var tr = createThreadRow();
      entry.threadRows.push(tr);
      entry.threadsWrap.appendChild(tr.row);
    }
    while (entry.threadRows.length > threads.length) {
      var removed = entry.threadRows.pop();
      removed.row.remove();
    }

    for (var k = 0; k < threads.length; k++) {
      var t = threads[k];
      var r = entry.threadRows[k];
      r.dot.className = "dl-thread-dot" + (t.active ? " active" : "");

      var lbl = "T" + (t.index + 1);
      if (t.track === "video") lbl += "v";
      else if (t.track === "audio") lbl += "a";
      r.labelText.nodeValue = lbl;

      var hasData = t.bytes > 0 || t.segs > 0;
      r.tFill.className = "dl-thread-bar-fill";
      if (t.track === "audio") r.tFill.classList.add("audio");
      if (!t.active && hasData) {
        r.tFill.classList.add("done");
      }

      var tPct = 0;
      if (!t.active && job.status === "done" && hasData) {
        tPct = 100;
      } else if (t.targetBytes > 0) {
        tPct = Math.min(100, Math.round((t.bytes / t.targetBytes) * 100));
      } else if (t.targetSegs > 0) {
        tPct = Math.min(100, Math.round((t.segs / t.targetSegs) * 100));
      } else if (t.bytes > 0) {
        tPct = 100;
      }
      r.tFill.style.width = tPct + "%";

      r.val.textContent =
        t.targetSegs > 0 ? t.segs + "s · " + formatBytes(t.bytes) : formatBytes(t.bytes);
    }
  }

  function renderJobs(jobs) {
    var list = Array.isArray(jobs) ? jobs : [];
    var hasJobs = list.length > 0;
    document.body.classList.toggle("has-downloads", hasJobs);
    downloadsSection.classList.toggle("hide", !hasJobs);
    downloadsDivider.classList.toggle("hide", !hasJobs);
    if (!hasJobs) {
      cardCache.clear();
      downloadsList.textContent = "";
      return;
    }

    var activeCount = 0;
    var finishedCount = 0;
    var seenIds = new Set();
    for (var i = 0; i < list.length; i++) {
      seenIds.add(list[i].id);
      if (list[i].status === "running" || list[i].status === "muxing") activeCount++;
      else finishedCount++;
    }
    downloadsCount.textContent = activeCount > 0 ? activeCount + " active" : String(list.length);
    downloadsClear.classList.toggle("hide", finishedCount === 0);

    // Remove stale cards
    cardCache.forEach(function (entry, id) {
      if (!seenIds.has(id)) {
        entry.card.remove();
        cardCache.delete(id);
      }
    });

    // Update or create cards in place and maintain sorted order without rebuilding DOM
    for (var j = 0; j < list.length; j++) {
      var job = list[j];
      var entry = cardCache.get(job.id);
      if (!entry) {
        entry = createJobCard(job);
        cardCache.set(job.id, entry);
      }
      updateJobCard(entry, job);
      var currentChild = downloadsList.children[j];
      if (currentChild !== entry.card) {
        downloadsList.insertBefore(entry.card, currentChild || null);
      }
    }
  }

  downloadsClear.addEventListener("click", function () {
    if (popupPort) {
      try {
        popupPort.postMessage({ type: "clearFinished" });
      } catch (e) {}
    }
  });

  if (chrome.runtime && typeof chrome.runtime.connect === "function") {
    try {
      popupPort = chrome.runtime.connect({ name: "vsc-popup" });
      popupPort.onMessage.addListener(function (msg) {
        if (msg && msg.type === "jobs") {
          renderJobs(msg.jobs);
        }
      });
      popupPort.onDisconnect.addListener(function () {
        popupPort = null;
      });
    } catch (e) {}
  }
});
