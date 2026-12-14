"use strict";

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "vscDownload" || !message.url) {
    return;
  }

  var options = {
    url: String(message.url),
    saveAs: false
  };

  if (message.filename) {
    // Strip path separators so downloads API never rejects the filename
    var safeName = String(message.filename)
      .replace(/[\\/:*?"<>|]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (safeName) {
      options.filename = safeName;
    }
  }

  try {
    chrome.downloads.download(options, function (downloadId) {
      if (chrome.runtime.lastError || downloadId === undefined) {
        sendResponse({
          ok: false,
          error: chrome.runtime.lastError ? chrome.runtime.lastError.message : "download failed"
        });
      } else {
        sendResponse({ ok: true, downloadId: downloadId });
      }
    });
    return true; // keep message channel open for async sendResponse
  } catch (e) {
    sendResponse({ ok: false, error: String(e) });
  }
});
