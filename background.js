"use strict";

var VscMuxer = (typeof globalThis !== "undefined" ? globalThis : self).VscMuxer;

// Clean up any leftover OPFS temp files from a prior browser crash/restart
if (VscMuxer && VscMuxer.opfs && typeof VscMuxer.opfs.cleanupStale === "function") {
  VscMuxer.opfs.cleanupStale();
}

// --- Safe filename & Blob download lifecycle --------------------------------

function sanitizeFilename(name) {
  return String(name || "video")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180) || "video";
}

var activeBlobDownloads = new Map(); // downloadId -> { blobUrl, opfsNames, timerId }

function cleanupDownloadResources(entry) {
  if (!entry || entry.cleaned) return;
  entry.cleaned = true;
  if (typeof entry.downloadId === "number") {
    activeBlobDownloads.delete(entry.downloadId);
  }
  if (entry.timerId) {
    clearTimeout(entry.timerId);
    entry.timerId = null;
  }
  if (entry.blobUrl) {
    try {
      URL.revokeObjectURL(entry.blobUrl);
    } catch (e) {}
  }
  if (entry.opfsNames && entry.opfsNames.length && VscMuxer && VscMuxer.opfs) {
    for (var i = 0; i < entry.opfsNames.length; i++) {
      VscMuxer.opfs.removeFile(entry.opfsNames[i]);
    }
  }
}

if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener(function (delta) {
    if (!delta || typeof delta.id !== "number") return;
    var entry = activeBlobDownloads.get(delta.id);
    if (!entry) return;
    if (
      delta.state &&
      (delta.state.current === "complete" || delta.state.current === "interrupted")
    ) {
      activeBlobDownloads.delete(delta.id);
      // Small grace delay so Firefox finishes flushing handle before OPFS unlink
      setTimeout(function () {
        cleanupDownloadResources(entry);
      }, 3000);
    }
  });
}

function saveBlobViaDownloadsApi(blobOrFile, filename, opfsNames) {
  return new Promise(function (resolve, reject) {
    var blobUrl = URL.createObjectURL(blobOrFile);
    var safeName = sanitizeFilename(filename);
    var entry = {
      blobUrl: blobUrl,
      opfsNames: opfsNames ? opfsNames.slice() : [],
      cleaned: false,
      timerId: null
    };
    // 10-minute safety cleanup in case downloads.onChanged never fires
    entry.timerId = setTimeout(function () {
      cleanupDownloadResources(entry);
    }, 10 * 60 * 1000);

    try {
      chrome.downloads.download(
        {
          url: blobUrl,
          filename: safeName,
          saveAs: false
        },
        function (downloadId) {
          if (chrome.runtime.lastError || downloadId === undefined) {
            var errMsg = chrome.runtime.lastError
              ? chrome.runtime.lastError.message
              : "downloads.download failed";
            cleanupDownloadResources(entry);
            reject(new Error(errMsg));
            return;
          }
          entry.downloadId = downloadId;
          activeBlobDownloads.set(downloadId, entry);
          // Handle race where downloads.onChanged fired before this callback ran
          if (chrome.downloads && typeof chrome.downloads.search === "function") {
            chrome.downloads.search({ id: downloadId }, function (items) {
              var item = items && items[0];
              if (item && (item.state === "complete" || item.state === "interrupted")) {
                setTimeout(function () {
                  cleanupDownloadResources(entry);
                }, 3000);
              }
            });
          }
          resolve({ downloadId: downloadId, filename: safeName });
        }
      );
    } catch (e) {
      cleanupDownloadResources(entry);
      reject(e);
    }
  });
}

function saveUrlViaDownloadsApi(url, filename) {
  return new Promise(function (resolve, reject) {
    var safeName = sanitizeFilename(filename);
    try {
      chrome.downloads.download(
        {
          url: String(url),
          filename: safeName,
          saveAs: false
        },
        function (downloadId) {
          if (chrome.runtime.lastError || downloadId === undefined) {
            reject(
              new Error(
                chrome.runtime.lastError ? chrome.runtime.lastError.message : "download failed"
              )
            );
            return;
          }
          resolve({ downloadId: downloadId, filename: safeName });
        }
      );
    } catch (e) {
      reject(e);
    }
  });
}

// --- Per-URL Referer / Origin header injection for background fetch() -------

var activeRequestHeaders = new Map(); // canonicalUrl -> { referer, origin, count }
var redirectUrlsByReqId = new Map(); // requestId -> [canonicalUrl, ...]

function canonicalUrl(url) {
  try {
    return new URL(url).href;
  } catch (e) {
    return String(url || "");
  }
}

function cleanReferer(url) {
  if (!url) return "";
  try {
    var u = new URL(url);
    u.hash = "";
    return u.href;
  } catch (e) {
    return String(url).split("#")[0];
  }
}

function registerRequestHeaders(url, referer, origin) {
  var ref = cleanReferer(referer);
  if (!url || (!ref && !origin)) return;
  var key = canonicalUrl(url);
  var prev = activeRequestHeaders.get(key);
  if (prev) {
    prev.count++;
    if (ref) prev.referer = ref;
    if (origin) prev.origin = origin;
  } else {
    activeRequestHeaders.set(key, { referer: ref || "", origin: origin || "", count: 1 });
  }
}

function unregisterRequestHeaders(url) {
  if (!url) return;
  var key = canonicalUrl(url);
  var prev = activeRequestHeaders.get(key);
  if (!prev) return;
  prev.count--;
  if (prev.count <= 0) {
    activeRequestHeaders.delete(key);
  }
}

if (chrome.webRequest && chrome.webRequest.onBeforeSendHeaders) {
  var extraInfo = ["blocking", "requestHeaders"];
  try {
    chrome.webRequest.onBeforeSendHeaders.addListener(
      function (details) {
        if (details.tabId !== -1) return;
        var meta = activeRequestHeaders.get(canonicalUrl(details.url));
        if (!meta) return;
        var headers = details.requestHeaders ? details.requestHeaders.slice() : [];
        var reqOrigin = "";
        try {
          reqOrigin = new URL(details.url).origin;
        } catch (e) {}
        var isCrossOrigin = Boolean(meta.origin && reqOrigin && reqOrigin !== meta.origin);
        var hasReferer = false;
        var hasOrigin = false;
        for (var i = 0; i < headers.length; i++) {
          var lower = headers[i].name.toLowerCase();
          if (lower === "referer" && meta.referer) {
            headers[i].value = meta.referer;
            hasReferer = true;
          } else if (lower === "origin" && meta.origin) {
            headers[i].value = meta.origin;
            hasOrigin = true;
          }
        }
        if (!hasReferer && meta.referer) {
          headers.push({ name: "Referer", value: meta.referer });
        }
        if (!hasOrigin && isCrossOrigin && meta.origin) {
          headers.push({ name: "Origin", value: meta.origin });
        }
        return { requestHeaders: headers };
      },
      { urls: ["<all_urls>"], tabId: -1 },
      extraInfo
    );

    if (chrome.webRequest.onBeforeRedirect) {
      chrome.webRequest.onBeforeRedirect.addListener(
        function (details) {
          if (details.tabId !== -1 || !details.redirectUrl) return;
          var meta = activeRequestHeaders.get(canonicalUrl(details.url));
          if (!meta) return;
          var nextUrl = canonicalUrl(details.redirectUrl);
          registerRequestHeaders(nextUrl, meta.referer, meta.origin);
          var list = redirectUrlsByReqId.get(details.requestId) || [];
          list.push(nextUrl);
          redirectUrlsByReqId.set(details.requestId, list);
        },
        { urls: ["<all_urls>"], tabId: -1 }
      );
    }

    var clearRedirects = function (details) {
      var list = redirectUrlsByReqId.get(details.requestId);
      if (!list) return;
      redirectUrlsByReqId.delete(details.requestId);
      for (var i = 0; i < list.length; i++) {
        unregisterRequestHeaders(list[i]);
      }
    };
    if (chrome.webRequest.onCompleted) {
      chrome.webRequest.onCompleted.addListener(clearRedirects, {
        urls: ["<all_urls>"],
        tabId: -1
      });
    }
    if (chrome.webRequest.onErrorOccurred) {
      chrome.webRequest.onErrorOccurred.addListener(clearRedirects, {
        urls: ["<all_urls>"],
        tabId: -1
      });
    }
  } catch (e) {}
}

function bgFetch(url, options, ctx) {
  var referer = ctx && ctx.referer ? ctx.referer : "";
  var origin = ctx && ctx.origin ? ctx.origin : "";
  var opts = Object.assign({ credentials: "include" }, options || {});

  registerRequestHeaders(url, referer, origin);
  return fetch(url, opts)
    .then(function (resp) {
      unregisterRequestHeaders(url);
      return resp;
    })
    .catch(function (err) {
      unregisterRequestHeaders(url);
      if (opts.signal && opts.signal.aborted) throw err;
      // Retry without credentials in case server rejects cookie-bearing cross-site request
      var retryOpts = Object.assign({}, opts, { credentials: "omit" });
      registerRequestHeaders(url, referer, origin);
      return fetch(url, retryOpts).then(
        function (r) {
          unregisterRequestHeaders(url);
          return r;
        },
        function (e2) {
          unregisterRequestHeaders(url);
          throw e2;
        }
      );
    });
}

// --- Range helpers (Direct MP4 & DASH) --------------------------------------

function parseContentRangeTotalSize(header) {
  if (!header) return 0;
  var m = String(header).match(/bytes\s+\d+-\d+\/(\d+)/i);
  return m ? Number(m[1]) || 0 : 0;
}

function probeRangeSupport(url, knownTotalSize, signal, ctx) {
  var probeEnd = 262143; // 256 KB
  var timeoutCtrl = typeof AbortController === "function" ? new AbortController() : null;
  var tid = null;
  if (timeoutCtrl) {
    tid = setTimeout(function () {
      try {
        timeoutCtrl.abort();
      } catch (e) {}
    }, 6000);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(tid);
        return Promise.reject(new Error("Aborted"));
      }
      signal.addEventListener(
        "abort",
        function () {
          clearTimeout(tid);
          try {
            timeoutCtrl.abort();
          } catch (e) {}
        },
        { once: true }
      );
    }
  }
  var effSignal = timeoutCtrl ? timeoutCtrl.signal : signal;
  var opts = { headers: { Range: "bytes=0-" + probeEnd } };
  if (effSignal) opts.signal = effSignal;

  return bgFetch(url, opts, ctx)
    .then(function (resp) {
      if (tid) clearTimeout(tid);
      if (resp.status !== 206) {
        if (resp.body && typeof resp.body.cancel === "function") {
          try {
            resp.body.cancel().catch(function () {});
          } catch (e) {}
        }
        return { supported: false, status: resp.status };
      }
      var contentType = resp.headers.get("content-type") || "";
      var totalSize =
        parseContentRangeTotalSize(resp.headers.get("content-range")) ||
        Number(knownTotalSize) ||
        0;

      return resp.arrayBuffer().then(function (ab) {
        var firstBytes = new Uint8Array(ab);
        if (totalSize > 0) {
          return {
            supported: true,
            totalSize: totalSize,
            contentType: contentType,
            firstBytes: firstBytes
          };
        }
        var headOpts = { method: "HEAD" };
        if (effSignal) headOpts.signal = effSignal;
        return bgFetch(url, headOpts, ctx)
          .then(function (hResp) {
            var len = Number(hResp.headers.get("content-length")) || 0;
            if (len > 0) {
              return {
                supported: true,
                totalSize: len,
                contentType: contentType || hResp.headers.get("content-type") || "",
                firstBytes: firstBytes
              };
            }
            return { supported: false };
          })
          .catch(function () {
            return { supported: false };
          });
      });
    })
    .catch(function (err) {
      if (tid) clearTimeout(tid);
      throw err;
    });
}

function fetchSingleRangeChunk(url, start, end, signal, onDeltaBytes, ctx, attempt) {
  var opts = { headers: { Range: "bytes=" + start + "-" + end } };
  if (signal) opts.signal = signal;

  return bgFetch(url, opts, ctx)
    .then(function (resp) {
      if (resp.status !== 206) {
        if (resp.body && typeof resp.body.cancel === "function") {
          try {
            resp.body.cancel().catch(function () {});
          } catch (e) {}
        }
        throw new Error("Range HTTP " + resp.status);
      }
      if (!resp.body || typeof resp.body.getReader !== "function") {
        return resp.arrayBuffer().then(function (ab) {
          var u8 = new Uint8Array(ab);
          if (onDeltaBytes) onDeltaBytes(u8.byteLength);
          return u8;
        });
      }
      var reader = resp.body.getReader();
      var parts = [];
      var got = 0;

      function readLoop() {
        return reader.read().then(function (res) {
          if (res.done) {
            if (parts.length === 1) return parts[0];
            var merged = new Uint8Array(got);
            var off = 0;
            for (var i = 0; i < parts.length; i++) {
              merged.set(parts[i], off);
              off += parts[i].byteLength;
            }
            return merged;
          }
          var val = res.value;
          parts.push(val);
          got += val.byteLength;
          if (onDeltaBytes) onDeltaBytes(val.byteLength);
          return readLoop();
        });
      }
      return readLoop();
    })
    .catch(function (err) {
      if (signal && signal.aborted) throw err;
      var tries = attempt || 0;
      if (tries < 2) {
        return new Promise(function (resolve) {
          setTimeout(resolve, tries === 0 ? 350 : 900);
        }).then(function () {
          return fetchSingleRangeChunk(url, start, end, signal, onDeltaBytes, ctx, tries + 1);
        });
      }
      throw err;
    });
}

function downloadUrlMultiThreaded(
  url,
  totalSize,
  firstBytes,
  threads,
  signal,
  onDeltaBytes,
  useOpfs,
  prefix,
  ctx
) {
  var firstLen = firstBytes ? firstBytes.byteLength : 0;
  if (onDeltaBytes && firstLen > 0) onDeltaBytes(firstLen);

  var opfsApi = useOpfs && VscMuxer && VscMuxer.opfs ? VscMuxer.opfs : null;

  if (firstLen >= totalSize) {
    if (opfsApi) {
      return opfsApi.createTempFile(prefix || "range").then(function (temp) {
        if (!temp) return { mode: "memory", chunks: [firstBytes] };
        return opfsApi
          .write(temp.writable, firstBytes, 0)
          .then(function () {
            return temp.writable.close();
          })
          .then(function () {
            return temp.handle.getFile();
          })
          .then(function (file) {
            return { mode: "opfs", file: file, name: temp.name };
          })
          .catch(function () {
            return opfsApi.abortAndRemove(temp).then(function () {
              return { mode: "memory", chunks: [firstBytes] };
            });
          });
      });
    }
    return Promise.resolve({ mode: "memory", chunks: [firstBytes] });
  }

  var remaining = totalSize - firstLen;
  var chunkSize = Math.max(
    1024 * 1024,
    Math.min(4 * 1024 * 1024, Math.ceil(remaining / Math.max(threads * 3, 1)))
  );

  var tasks = [];
  for (var pos = firstLen; pos < totalSize; pos += chunkSize) {
    tasks.push({
      start: pos,
      end: Math.min(totalSize - 1, pos + chunkSize - 1)
    });
  }

  var tempPromise = opfsApi ? opfsApi.createTempFile(prefix || "range") : Promise.resolve(null);

  return tempPromise.then(function (temp) {
    if (signal && signal.aborted) {
      if (temp) opfsApi.abortAndRemove(temp);
      throw new Error("Aborted");
    }

    var localCtrl = typeof AbortController === "function" ? new AbortController() : null;
    var localSignal = localCtrl ? localCtrl.signal : signal;
    var onParentAbort = function () {
      if (localCtrl) {
        try {
          localCtrl.abort();
        } catch (e) {}
      }
    };
    if (signal && localCtrl) {
      if (signal.aborted) localCtrl.abort();
      else signal.addEventListener("abort", onParentAbort, { once: true });
    }

    var actualOpfs = Boolean(temp);
    var memResults = actualOpfs ? null : new Array(tasks.length);
    var writeChain =
      actualOpfs && firstLen > 0 ? opfsApi.write(temp.writable, firstBytes, 0) : Promise.resolve();
    var nextIdx = 0;

    function runWorker() {
      if (localSignal && localSignal.aborted) return Promise.reject(new Error("Aborted"));
      if (nextIdx >= tasks.length) return Promise.resolve();
      var idx = nextIdx++;
      var task = tasks[idx];
      return fetchSingleRangeChunk(url, task.start, task.end, localSignal, onDeltaBytes, ctx, 0).then(
        function (bytes) {
          if (localSignal && localSignal.aborted) throw new Error("Aborted");
          if (actualOpfs) {
            writeChain = writeChain.then(function () {
              if (localSignal && localSignal.aborted) return;
              return opfsApi.write(temp.writable, bytes, task.start);
            });
            return writeChain.then(runWorker);
          }
          memResults[idx] = bytes;
          return runWorker();
        }
      );
    }

    var workerCount = Math.min(threads, tasks.length);
    var workers = [];
    for (var w = 0; w < workerCount; w++) {
      workers.push(runWorker());
    }

    return Promise.all(workers)
      .then(function () {
        if (signal && localCtrl) signal.removeEventListener("abort", onParentAbort);
        if (!actualOpfs) {
          return {
            mode: "memory",
            chunks: firstLen > 0 ? [firstBytes].concat(memResults) : memResults
          };
        }
        return writeChain
          .then(function () {
            return temp.writable.close();
          })
          .then(function () {
            return temp.handle.getFile();
          })
          .then(function (file) {
            return { mode: "opfs", file: file, name: temp.name };
          });
      })
      .catch(function (err) {
        if (signal && localCtrl) signal.removeEventListener("abort", onParentAbort);
        if (localCtrl) {
          try {
            localCtrl.abort();
          } catch (e) {}
        }
        if (actualOpfs && temp) {
          return opfsApi.abortAndRemove(temp).then(function () {
            throw err;
          });
        }
        throw err;
      });
  });
}

// --- HLS (.m3u8) parser & multi-threaded segment downloader -----------------

function parseHlsAttrs(attrStr) {
  var attrs = {};
  var re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
  var m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1].toUpperCase()] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

function hexToIvBytes(hexStr) {
  var clean = String(hexStr || "").replace(/^0x/i, "").trim();
  if (!clean) return null;
  while (clean.length < 32) clean = "0" + clean;
  var out = new Uint8Array(16);
  for (var i = 0; i < 16; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function seqToIvBytes(seq) {
  var out = new Uint8Array(16);
  var hi = Math.floor(seq / 4294967296);
  var lo = seq >>> 0;
  out[8] = (hi >>> 24) & 0xff;
  out[9] = (hi >>> 16) & 0xff;
  out[10] = (hi >>> 8) & 0xff;
  out[11] = hi & 0xff;
  out[12] = (lo >>> 24) & 0xff;
  out[13] = (lo >>> 16) & 0xff;
  out[14] = (lo >>> 8) & 0xff;
  out[15] = lo & 0xff;
  return out;
}

function parseHlsByteRange(val, prevEnd) {
  var parts = String(val || "").split("@");
  var length = Number(parts[0]);
  if (!isFinite(length) || length <= 0) return null;
  var start = parts.length > 1 ? Number(parts[1]) : prevEnd;
  if (!isFinite(start) || start < 0) start = 0;
  return { start: start, end: start + length - 1 };
}

function parseM3u8Playlist(text, baseUrl) {
  var lines = String(text || "").split(/\r?\n/);
  var isMaster = false;
  var variants = [];
  var audioRenditions = [];
  var segments = [];
  var mediaSeq = 0;
  var currentKey = null;
  var pendingByteRange = null;
  var prevByteRangeEnd = 0;
  var hasEndList = false;
  var isVod = false;
  var hasMap = false;
  var unsupportedEncryption = false;

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;

    if (line.indexOf("#EXT-X-MEDIA:") === 0) {
      var mediaAttrs = parseHlsAttrs(line.slice("#EXT-X-MEDIA:".length));
      if (String(mediaAttrs.TYPE || "").toUpperCase() === "AUDIO" && mediaAttrs.URI) {
        try {
          audioRenditions.push({
            url: new URL(mediaAttrs.URI, baseUrl).href,
            groupId: mediaAttrs["GROUP-ID"] || "",
            isDefault: String(mediaAttrs.DEFAULT || "").toUpperCase() === "YES"
          });
        } catch (e) {}
      }
      continue;
    }

    if (line.indexOf("#EXT-X-STREAM-INF:") === 0) {
      isMaster = true;
      var vAttrs = parseHlsAttrs(line.slice("#EXT-X-STREAM-INF:".length));
      var bw = Number(vAttrs.BANDWIDTH) || 0;
      var audioGroup = vAttrs.AUDIO || "";
      for (var j = i + 1; j < lines.length; j++) {
        var nextLine = lines[j].trim();
        if (!nextLine || nextLine.charAt(0) === "#") continue;
        try {
          variants.push({
            url: new URL(nextLine, baseUrl).href,
            bandwidth: bw,
            audioGroup: audioGroup
          });
        } catch (e) {}
        i = j;
        break;
      }
      continue;
    }

    if (line.indexOf("#EXT-X-MEDIA-SEQUENCE:") === 0) {
      mediaSeq = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length).trim()) || 0;
      continue;
    }
    if (line.indexOf("#EXT-X-ENDLIST") === 0) {
      hasEndList = true;
      continue;
    }
    if (line.indexOf("#EXT-X-PLAYLIST-TYPE:") === 0) {
      if (line.toUpperCase().indexOf("VOD") !== -1) isVod = true;
      continue;
    }
    if (line.indexOf("#EXT-X-KEY:") === 0) {
      var kAttrs = parseHlsAttrs(line.slice("#EXT-X-KEY:".length));
      var method = String(kAttrs.METHOD || "NONE").toUpperCase();
      if (method === "NONE") {
        currentKey = null;
      } else if (method === "AES-128" && kAttrs.URI) {
        try {
          currentKey = {
            method: "AES-128",
            uri: new URL(kAttrs.URI, baseUrl).href,
            iv: kAttrs.IV ? hexToIvBytes(kAttrs.IV) : null
          };
        } catch (e) {
          unsupportedEncryption = true;
        }
      } else {
        unsupportedEncryption = true;
      }
      continue;
    }
    if (line.indexOf("#EXT-X-MAP:") === 0) {
      var mAttrs = parseHlsAttrs(line.slice("#EXT-X-MAP:".length));
      if (mAttrs.URI) {
        try {
          hasMap = true;
          var mapBr = mAttrs.BYTERANGE ? parseHlsByteRange(mAttrs.BYTERANGE, 0) : null;
          segments.push({
            url: new URL(mAttrs.URI, baseUrl).href,
            key: currentKey,
            seq: mediaSeq,
            byteRange: mapBr,
            isMap: true
          });
        } catch (e) {}
      }
      continue;
    }
    if (line.indexOf("#EXT-X-BYTERANGE:") === 0) {
      pendingByteRange = parseHlsByteRange(
        line.slice("#EXT-X-BYTERANGE:".length).trim(),
        prevByteRangeEnd
      );
      if (pendingByteRange) prevByteRangeEnd = pendingByteRange.end + 1;
      continue;
    }
    if (line.charAt(0) === "#") continue;

    try {
      var segUrl = new URL(line, baseUrl).href;
      segments.push({
        url: segUrl,
        key: currentKey,
        seq: mediaSeq + segments.filter(function (s) { return !s.isMap; }).length,
        byteRange: pendingByteRange,
        isMap: false
      });
      pendingByteRange = null;
    } catch (e) {}
  }

  if (isMaster && variants.length) {
    variants.sort(function (a, b) {
      return b.bandwidth - a.bandwidth;
    });
    var best = variants[0];
    var audioUrl = null;
    if (audioRenditions.length) {
      var matching = audioRenditions.filter(function (a) {
        return !best.audioGroup || a.groupId === best.audioGroup;
      });
      var pool = matching.length ? matching : audioRenditions;
      var def = pool.find(function (a) {
        return a.isDefault;
      });
      audioUrl = (def || pool[0]).url;
    }
    return { isMaster: true, variants: variants, audioUrl: audioUrl };
  }

  var ext = "ts";
  if (hasMap) {
    ext = "mp4";
  } else if (segments.length) {
    var sampleUrl = segments[0].url;
    if (/\.(m4s|mp4|m4v)(\?|$)/i.test(sampleUrl)) ext = "mp4";
  }

  return {
    isMaster: false,
    segments: segments,
    hasEndList: hasEndList,
    isVod: isVod,
    unsupportedEncryption: unsupportedEncryption,
    ext: ext
  };
}

function stripTsLeadingGarbage(bytes) {
  if (!bytes || bytes.length < 188) return bytes;
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) {
    return bytes;
  }
  var maxScan = Math.min(bytes.length - 377, 4096);
  for (var i = 1; i <= maxScan; i++) {
    if (bytes[i] === 0x47 && bytes[i + 188] === 0x47 && bytes[i + 376] === 0x47) {
      return bytes.subarray(i);
    }
  }
  return bytes;
}

function isFmp4Bytes(bytes) {
  if (!bytes || bytes.length < 12) return false;
  var t = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return t === "ftyp" || t === "styp" || t === "moof" || t === "sidx";
}

function fetchHlsSegmentBytes(seg, keyCache, signal, ctx, attempt) {
  var opts = {};
  if (signal) opts.signal = signal;
  if (seg.byteRange) {
    opts.headers = { Range: "bytes=" + seg.byteRange.start + "-" + seg.byteRange.end };
  }

  function getCryptoKey(uri) {
    if (keyCache.has(uri)) return keyCache.get(uri);
    var kOpts = {};
    if (signal) kOpts.signal = signal;
    var p = bgFetch(uri, kOpts, ctx)
      .then(function (r) {
        if (!r.ok) throw new Error("Key HTTP " + r.status);
        return r.arrayBuffer();
      })
      .then(function (ab) {
        return crypto.subtle.importKey("raw", ab, { name: "AES-CBC" }, false, ["decrypt"]);
      })
      .catch(function (err) {
        keyCache.delete(uri);
        throw err;
      });
    keyCache.set(uri, p);
    return p;
  }

  return bgFetch(seg.url, opts, ctx)
    .then(function (resp) {
      if (!resp.ok) throw new Error("Segment HTTP " + resp.status + " (" + seg.url + ")");
      return resp.arrayBuffer();
    })
    .then(function (ab) {
      if (!seg.key || seg.key.method !== "AES-128") {
        return new Uint8Array(ab);
      }
      var iv = seg.key.iv || seqToIvBytes(seg.seq);
      return getCryptoKey(seg.key.uri).then(function (cryptoKey) {
        return crypto.subtle
          .decrypt({ name: "AES-CBC", iv: iv }, cryptoKey, ab)
          .then(function (plain) {
            return new Uint8Array(plain);
          });
      });
    })
    .catch(function (err) {
      if (signal && signal.aborted) throw err;
      var tries = attempt || 0;
      if (tries < 2) {
        return new Promise(function (resolve) {
          setTimeout(resolve, tries === 0 ? 400 : 1000);
        }).then(function () {
          return fetchHlsSegmentBytes(seg, keyCache, signal, ctx, tries + 1);
        });
      }
      throw err;
    });
}

// --- Job runners (HLS, DASH, Direct) ----------------------------------------

function runDirectJob(job, signal, emit) {
  var threads = Math.max(1, Math.min(16, Number(job.threads) || 4));
  var title = sanitizeFilename(job.title || "video");
  var ext = job.ext || "mp4";
  var ctx = { referer: job.referer || "", origin: job.origin || "" };
  var useOpfs = Boolean(job.useOpfs);

  var startTag = threads > 1 ? threads + "× 0%" : "0%";
  emit({
    type: "progress",
    text: startTag,
    title: "Starting background download (" + threads + " threads)... Click to cancel"
  });

  return probeRangeSupport(job.url, 0, signal, ctx)
    .then(function (probe) {
      if (signal && signal.aborted) throw new Error("Aborted");
      if (!probe || !probe.supported || !probe.totalSize) {
        return saveUrlViaDownloadsApi(job.url, title + "." + ext).then(function (r) {
          emit({ type: "done", filename: r.filename });
        });
      }

      var downloaded = 0;
      var totalSize = probe.totalSize;
      var lastEmitAt = 0;
      function onDelta(delta) {
        downloaded += delta;
        var now = Date.now();
        if (now - lastEmitAt < 120 && downloaded < totalSize) return;
        lastEmitAt = now;
        var pct = Math.min(99, Math.round((downloaded / totalSize) * 100));
        var mbDone = (downloaded / (1024 * 1024)).toFixed(1);
        var mbTot = (totalSize / (1024 * 1024)).toFixed(1);
        emit({
          type: "progress",
          text: (threads > 1 ? threads + "× " : "") + pct + "%",
          title:
            "Background downloading (" +
            threads +
            " threads): " +
            mbDone +
            " / " +
            mbTot +
            " MB (" +
            pct +
            "%)... Click to cancel"
        });
      }

      return downloadUrlMultiThreaded(
        job.url,
        totalSize,
        probe.firstBytes,
        threads,
        signal,
        onDelta,
        useOpfs,
        "direct",
        ctx
      ).then(function (res) {
        if (signal && signal.aborted) {
          if (res.mode === "opfs" && VscMuxer && VscMuxer.opfs) VscMuxer.opfs.removeFile(res.name);
          throw new Error("Aborted");
        }
        var fileOrBlob =
          res.mode === "opfs"
            ? res.file
            : new Blob(res.chunks, { type: probe.contentType || "video/mp4" });
        if (res.chunks) res.chunks.length = 0;
        var opfsNames = res.mode === "opfs" ? [res.name] : [];
        return saveBlobViaDownloadsApi(fileOrBlob, title + "." + ext, opfsNames).then(function (r) {
          emit({ type: "done", filename: r.filename });
        });
      });
    })
    .catch(function (err) {
      if (signal && signal.aborted) return;
      // Fallback to browser native download for direct URLs
      return saveUrlViaDownloadsApi(job.url, title + "." + ext).then(
        function (r) {
          emit({ type: "done", filename: r.filename });
        },
        function (e2) {
          emit({ type: "error", error: String(e2 || err) });
        }
      );
    });
}

function runDashJob(job, signal, emit) {
  var threads = Math.max(1, Math.min(16, Number(job.threads) || 4));
  var title = sanitizeFilename(job.title || "video");
  var ctx = { referer: job.referer || "", origin: job.origin || "" };
  var useOpfs = Boolean(job.useOpfs);
  var videoTrack = job.videoTrack;
  var audioTrack = job.audioTrack || null;

  var startTag = threads > 1 ? threads + "× 0%" : "0%";
  emit({
    type: "progress",
    text: startTag,
    title: "Probing DASH stream (" + threads + " threads)... Click to cancel"
  });

  var probes = [probeRangeSupport(videoTrack.url, videoTrack.totalSize, signal, ctx)];
  if (audioTrack) {
    probes.push(probeRangeSupport(audioTrack.url, audioTrack.totalSize, signal, ctx));
  }

  return Promise.all(probes)
    .then(function (res) {
      if (signal && signal.aborted) throw new Error("Aborted");
      var vProbe = res[0];
      var aProbe = res[1] || null;
      if (!vProbe || !vProbe.supported || !vProbe.totalSize || vProbe.totalSize < 512 * 1024) {
        emit({ type: "fallback", reason: "DASH video track does not support full-file Range" });
        return;
      }
      if (audioTrack && (!aProbe || !aProbe.supported || !aProbe.totalSize)) {
        emit({ type: "fallback", reason: "DASH audio track does not support full-file Range" });
        return;
      }

      var totalBytes = vProbe.totalSize + (aProbe ? aProbe.totalSize : 0);
      var downloaded = 0;
      var lastEmitAt = 0;
      function onDelta(delta) {
        downloaded += delta;
        var now = Date.now();
        if (now - lastEmitAt < 120 && downloaded < totalBytes) return;
        lastEmitAt = now;
        var pct = Math.min(99, Math.round((downloaded / totalBytes) * 100));
        var mbDone = (downloaded / (1024 * 1024)).toFixed(1);
        var mbTot = (totalBytes / (1024 * 1024)).toFixed(1);
        emit({
          type: "progress",
          text: (threads > 1 ? threads + "× " : "") + pct + "%",
          title:
            "Background DASH (" +
            threads +
            " threads): " +
            mbDone +
            " / " +
            mbTot +
            " MB (" +
            pct +
            "%)... Click to cancel"
        });
      }

      var vThreads = audioTrack ? Math.max(1, threads - 1) : threads;
      var aThreads = audioTrack ? Math.max(1, Math.min(2, threads)) : 0;

      var downloads = [
        downloadUrlMultiThreaded(
          videoTrack.url,
          vProbe.totalSize,
          vProbe.firstBytes,
          vThreads,
          signal,
          onDelta,
          useOpfs,
          "dash_v",
          ctx
        )
      ];
      if (audioTrack && aProbe) {
        downloads.push(
          downloadUrlMultiThreaded(
            audioTrack.url,
            aProbe.totalSize,
            aProbe.firstBytes,
            aThreads,
            signal,
            onDelta,
            useOpfs,
            "dash_a",
            ctx
          )
        );
      }

      return Promise.all(downloads).then(function (trackRes) {
        if (signal && signal.aborted) {
          for (var i = 0; i < trackRes.length; i++) {
            if (trackRes[i] && trackRes[i].mode === "opfs" && VscMuxer && VscMuxer.opfs) {
              VscMuxer.opfs.removeFile(trackRes[i].name);
            }
          }
          throw new Error("Aborted");
        }
        var vRes = trackRes[0];
        var aRes = trackRes[1] || null;

        if (aRes) {
          emit({ type: "progress", text: "Mux", title: "Merging video & audio..." });
          var saveSeparateDash = function () {
            var vFile =
              vRes.mode === "opfs"
                ? vRes.file
                : new Blob(vRes.chunks, { type: videoTrack.contentType || "video/mp4" });
            var aFile =
              aRes.mode === "opfs"
                ? aRes.file
                : new Blob(aRes.chunks, { type: audioTrack.contentType || "audio/mp4" });
            if (vRes.chunks) vRes.chunks.length = 0;
            if (aRes.chunks) aRes.chunks.length = 0;
            return Promise.all([
              saveBlobViaDownloadsApi(
                vFile,
                title + "." + (videoTrack.ext || "mp4"),
                vRes.mode === "opfs" ? [vRes.name] : []
              ),
              saveBlobViaDownloadsApi(
                aFile,
                title + " (audio)." + (audioTrack.ext || "m4a"),
                aRes.mode === "opfs" ? [aRes.name] : []
              )
            ]).then(function () {
              emit({ type: "done", filename: title });
            });
          };

          if (vRes.mode === "opfs" && aRes.mode === "opfs" && VscMuxer) {
            return VscMuxer.muxFmp4FilesToOpfs(vRes.file, aRes.file).then(function (muxed) {
              if (signal && signal.aborted) {
                VscMuxer.opfs.removeFile(vRes.name);
                VscMuxer.opfs.removeFile(aRes.name);
                if (muxed && muxed.name) VscMuxer.opfs.removeFile(muxed.name);
                return;
              }
              if (muxed && muxed.file && muxed.file.size > 0) {
                VscMuxer.opfs.removeFile(vRes.name);
                VscMuxer.opfs.removeFile(aRes.name);
                return saveBlobViaDownloadsApi(muxed.file, title + ".mp4", [muxed.name]).then(
                  function (r) {
                    emit({ type: "done", filename: r.filename });
                  }
                );
              }
              return saveSeparateDash();
            });
          }

          if (vRes.mode === "memory" && aRes.mode === "memory" && VscMuxer) {
            var muxedBlob = VscMuxer.muxFmp4Chunks(vRes.chunks, aRes.chunks);
            if (muxedBlob && muxedBlob.size > 0) {
              vRes.chunks.length = 0;
              aRes.chunks.length = 0;
              return saveBlobViaDownloadsApi(muxedBlob, title + ".mp4", []).then(function (r) {
                emit({ type: "done", filename: r.filename });
              });
            }
          }
          return saveSeparateDash();
        }

        var ext = videoTrack.ext || "mp4";
        var singleFile =
          vRes.mode === "opfs"
            ? vRes.file
            : new Blob(vRes.chunks, { type: videoTrack.contentType || "video/mp4" });
        if (vRes.chunks) vRes.chunks.length = 0;
        var opfsNames = vRes.mode === "opfs" ? [vRes.name] : [];
        return saveBlobViaDownloadsApi(singleFile, title + "." + ext, opfsNames).then(function (r) {
          emit({ type: "done", filename: r.filename });
        });
      });
    })
    .catch(function (err) {
      if (signal && signal.aborted) return;
      emit({ type: "fallback", reason: String(err) });
    });
}

function runHlsJob(job, signal, emit) {
  var threads = Math.max(1, Math.min(16, Number(job.threads) || 4));
  var title = sanitizeFilename(job.title || "video");
  var ctx = { referer: job.referer || "", origin: job.origin || "" };
  var useOpfs = Boolean(job.useOpfs);
  var playlists = job.playlists || [];

  if (!playlists.length) {
    emit({ type: "fallback", reason: "No HLS playlists provided" });
    return Promise.resolve();
  }

  var startTag = threads > 1 ? threads + "× 0%" : "0%";
  emit({
    type: "progress",
    text: startTag,
    title: "Resolving HLS playlist (" + threads + " threads)... Click to cancel"
  });

  function loadPlaylistText(item) {
    if (item.text) return Promise.resolve({ url: item.url, text: item.text });
    var opts = {};
    if (signal) opts.signal = signal;
    return bgFetch(item.url, opts, ctx).then(function (r) {
      if (!r.ok) throw new Error("Playlist HTTP " + r.status);
      return r.text().then(function (t) {
        return { url: r.url || item.url, text: t };
      });
    });
  }

  function resolveMediaPlaylists() {
    var masterItem = playlists.find(function (p) {
      return !p.isMedia || (p.text && p.text.indexOf("#EXT-X-STREAM-INF") !== -1);
    });
    var chosen = masterItem || playlists[0];

    return loadPlaylistText(chosen).then(function (loaded) {
      var parsed = parseM3u8Playlist(loaded.text, loaded.url);
      if (parsed.isMaster && parsed.variants && parsed.variants.length) {
        var vUrl = parsed.variants[0].url;
        var aUrl = parsed.audioUrl || null;
        var cachedV = playlists.find(function (p) {
          return p.url === vUrl && p.text;
        });
        var cachedA = aUrl
          ? playlists.find(function (p) {
              return p.url === aUrl && p.text;
            })
          : null;
        var pV = loadPlaylistText(cachedV || { url: vUrl, text: null }).then(function (sub) {
          return parseM3u8Playlist(sub.text, sub.url);
        });
        var pA = aUrl
          ? loadPlaylistText(cachedA || { url: aUrl, text: null }).then(function (sub) {
              return parseM3u8Playlist(sub.text, sub.url);
            })
          : Promise.resolve(null);
        return Promise.all([pV, pA]).then(function (pair) {
          return { video: pair[0], audio: pair[1] };
        });
      }
      return { video: parsed, audio: null };
    });
  }

  function downloadHlsTrack(media, trackThreads, opfsApi, prefix, onSegDone) {
    var segments = media.segments;
    var totalSegs = segments.length;
    var ext = media.ext || "ts";
    var keyCache = new Map();
    var tempPromise = opfsApi ? opfsApi.createTempFile(prefix) : Promise.resolve(null);

    return tempPromise.then(function (temp) {
      if (signal && signal.aborted) {
        if (temp) opfsApi.abortAndRemove(temp);
        throw new Error("Aborted");
      }

      var localCtrl = typeof AbortController === "function" ? new AbortController() : null;
      var localSignal = localCtrl ? localCtrl.signal : signal;
      var onParentAbort = function () {
        if (localCtrl) {
          try {
            localCtrl.abort();
          } catch (e) {}
        }
      };
      if (signal && localCtrl) {
        if (signal.aborted) localCtrl.abort();
        else signal.addEventListener("abort", onParentAbort, { once: true });
      }

      var actualOpfs = Boolean(temp);
      var nextIdx = 0;
      var nextWriteIdx = 0;
      var pending = new Map();
      var memResults = actualOpfs ? null : new Array(totalSegs);
      var writeChain = Promise.resolve();

      function flushOrderedToOpfs() {
        while (pending.has(nextWriteIdx)) {
          var segBytes = pending.get(nextWriteIdx);
          pending.delete(nextWriteIdx);
          nextWriteIdx++;
          (function (chunk) {
            writeChain = writeChain.then(function () {
              if (localSignal && localSignal.aborted) return;
              return opfsApi.write(temp.writable, chunk);
            });
          })(segBytes);
        }
      }

      function runWorker() {
        if (localSignal && localSignal.aborted) return Promise.reject(new Error("Aborted"));
        if (nextIdx >= totalSegs) return Promise.resolve();
        var idx = nextIdx++;
        return fetchHlsSegmentBytes(segments[idx], keyCache, localSignal, ctx, 0).then(function (bytes) {
          if (localSignal && localSignal.aborted) throw new Error("Aborted");
          var segIsFmp4 = isFmp4Bytes(bytes);
          if (idx === 0 && ext === "ts" && segIsFmp4) {
            ext = "mp4";
          }
          if (ext === "ts" && !segIsFmp4) {
            bytes = stripTsLeadingGarbage(bytes);
          }
          if (onSegDone) onSegDone();

          if (actualOpfs) {
            pending.set(idx, bytes);
            flushOrderedToOpfs();
            if (pending.size > trackThreads * 2) {
              return writeChain.then(runWorker);
            }
          } else {
            memResults[idx] = bytes;
          }
          return runWorker();
        });
      }

      var workerCount = Math.min(trackThreads, totalSegs);
      var workers = [];
      for (var w = 0; w < workerCount; w++) {
        workers.push(runWorker());
      }

      return Promise.all(workers)
        .then(function () {
          if (signal && localCtrl) signal.removeEventListener("abort", onParentAbort);
          if (!actualOpfs) {
            return { mode: "memory", chunks: memResults, ext: ext };
          }
          flushOrderedToOpfs();
          return writeChain
            .then(function () {
              return temp.writable.close();
            })
            .then(function () {
              return temp.handle.getFile();
            })
            .then(function (file) {
              return { mode: "opfs", file: file, name: temp.name, ext: ext };
            });
        })
        .catch(function (err) {
          if (signal && localCtrl) signal.removeEventListener("abort", onParentAbort);
          if (localCtrl) {
            try {
              localCtrl.abort();
            } catch (e) {}
          }
          if (actualOpfs && temp) {
            return opfsApi.abortAndRemove(temp).then(function () {
              throw err;
            });
          }
          throw err;
        });
    });
  }

  return resolveMediaPlaylists()
    .then(function (resolved) {
      if (signal && signal.aborted) throw new Error("Aborted");
      var vMedia = resolved.video;
      var aMedia =
        resolved.audio && resolved.audio.segments && resolved.audio.segments.length
          ? resolved.audio
          : null;

      if (
        !vMedia ||
        vMedia.unsupportedEncryption ||
        !vMedia.segments ||
        !vMedia.segments.length
      ) {
        emit({ type: "fallback", reason: "Unsupported or empty HLS playlist" });
        return;
      }
      if (aMedia && aMedia.unsupportedEncryption) {
        emit({ type: "fallback", reason: "Unsupported HLS audio encryption" });
        return;
      }
      if (!vMedia.hasEndList && !vMedia.isVod && vMedia.segments.length < 3) {
        emit({ type: "fallback", reason: "Live HLS playlist" });
        return;
      }

      var opfsApi = useOpfs && VscMuxer && VscMuxer.opfs ? VscMuxer.opfs : null;
      var totalSegs = vMedia.segments.length + (aMedia ? aMedia.segments.length : 0);
      var completedSegs = 0;
      var lastEmitAt = 0;

      function onSegDone() {
        completedSegs++;
        var now = Date.now();
        if (now - lastEmitAt < 100 && completedSegs < totalSegs) return;
        lastEmitAt = now;
        var pct = Math.min(99, Math.round((completedSegs / totalSegs) * 100));
        var tag = threads > 1 ? threads + "× " + pct + "%" : pct + "%";
        emit({
          type: "progress",
          text: tag,
          title:
            "Background HLS (" +
            threads +
            " threads): " +
            completedSegs +
            "/" +
            totalSegs +
            " segments (" +
            pct +
            "%)... Click to cancel"
        });
      }

      var vThreads = aMedia ? Math.max(1, Math.ceil((threads * 2) / 3)) : threads;
      var aThreads = aMedia ? Math.max(1, threads - vThreads) : 0;

      var tasks = [downloadHlsTrack(vMedia, vThreads, opfsApi, "hls_v", onSegDone)];
      if (aMedia) {
        tasks.push(downloadHlsTrack(aMedia, aThreads, opfsApi, "hls_a", onSegDone));
      }

      return Promise.all(tasks).then(function (results) {
        var vRes = results[0];
        var aRes = results[1] || null;
        if (signal && signal.aborted) {
          if (vRes && vRes.mode === "opfs" && opfsApi) opfsApi.removeFile(vRes.name);
          if (aRes && aRes.mode === "opfs" && opfsApi) opfsApi.removeFile(aRes.name);
          throw new Error("Aborted");
        }

        if (aRes) {
          emit({ type: "progress", text: "Mux", title: "Merging HLS video & audio..." });
          var aExt = aRes.ext === "mp4" ? "m4a" : aRes.ext || "m4a";
          var saveSeparateHls = function () {
            var vFile =
              vRes.mode === "opfs"
                ? vRes.file
                : new Blob(vRes.chunks, {
                    type: vRes.ext === "mp4" ? "video/mp4" : "video/mp2t"
                  });
            var aFile =
              aRes.mode === "opfs"
                ? aRes.file
                : new Blob(aRes.chunks, { type: "audio/mp4" });
            if (vRes.chunks) vRes.chunks.length = 0;
            if (aRes.chunks) aRes.chunks.length = 0;
            return Promise.all([
              saveBlobViaDownloadsApi(
                vFile,
                title + "." + (vRes.ext || "mp4"),
                vRes.mode === "opfs" ? [vRes.name] : []
              ),
              saveBlobViaDownloadsApi(
                aFile,
                title + " (audio)." + aExt,
                aRes.mode === "opfs" ? [aRes.name] : []
              )
            ]).then(function () {
              emit({ type: "done", filename: title });
            });
          };

          if (vRes.mode === "opfs" && aRes.mode === "opfs" && VscMuxer) {
            return VscMuxer.muxFmp4FilesToOpfs(vRes.file, aRes.file).then(function (muxed) {
              if (signal && signal.aborted) {
                opfsApi.removeFile(vRes.name);
                opfsApi.removeFile(aRes.name);
                if (muxed && muxed.name) opfsApi.removeFile(muxed.name);
                return;
              }
              if (muxed && muxed.file && muxed.file.size > 0) {
                opfsApi.removeFile(vRes.name);
                opfsApi.removeFile(aRes.name);
                return saveBlobViaDownloadsApi(muxed.file, title + ".mp4", [muxed.name]).then(
                  function (r) {
                    emit({ type: "done", filename: r.filename });
                  }
                );
              }
              return saveSeparateHls();
            });
          }

          if (vRes.mode === "memory" && aRes.mode === "memory" && VscMuxer) {
            var muxedBlob = VscMuxer.muxFmp4Chunks(vRes.chunks, aRes.chunks);
            if (muxedBlob && muxedBlob.size > 0) {
              vRes.chunks.length = 0;
              aRes.chunks.length = 0;
              return saveBlobViaDownloadsApi(muxedBlob, title + ".mp4", []).then(function (r) {
                emit({ type: "done", filename: r.filename });
              });
            }
          }
          return saveSeparateHls();
        }

        var finalExt = vRes.ext || "ts";
        var singleFile =
          vRes.mode === "opfs"
            ? vRes.file
            : new Blob(vRes.chunks, { type: finalExt === "mp4" ? "video/mp4" : "video/mp2t" });
        if (vRes.chunks) vRes.chunks.length = 0;
        var opfsNames = vRes.mode === "opfs" ? [vRes.name] : [];
        return saveBlobViaDownloadsApi(singleFile, title + "." + finalExt, opfsNames).then(
          function (r) {
            emit({ type: "done", filename: r.filename });
          }
        );
      });
    })
    .catch(function (err) {
      if (signal && signal.aborted) return;
      emit({ type: "fallback", reason: String(err) });
    });
}

// --- Runtime port & legacy message listeners --------------------------------

chrome.runtime.onConnect.addListener(function (port) {
  if (!port || port.name !== "vsc-bg-download") return;
  var connected = true;
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  var signal = controller ? controller.signal : null;
  var started = false;

  function emit(msg) {
    if (!connected) return;
    try {
      port.postMessage(msg);
    } catch (e) {
      connected = false;
    }
  }

  // Note: closing/navigating the tab disconnects the port, but we intentionally
  // let the background download finish and save the file! Only an explicit
  // "cancel" message aborts the job.
  port.onDisconnect.addListener(function () {
    connected = false;
  });

  port.onMessage.addListener(function (msg) {
    if (!msg) return;
    if (msg.type === "cancel") {
      if (controller) {
        try {
          controller.abort();
        } catch (e) {}
      }
      return;
    }
    if (msg.type === "start" && msg.job && !started) {
      started = true;
      var job = msg.job;
      if (job.kind === "hls") {
        runHlsJob(job, signal, emit);
      } else if (job.kind === "dash") {
        runDashJob(job, signal, emit);
      } else if (job.kind === "direct") {
        runDirectJob(job, signal, emit);
      } else {
        emit({ type: "fallback", reason: "Unknown download kind: " + job.kind });
      }
    }
  });
});

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== "vscDownload" || !message.url) {
    return;
  }

  saveUrlViaDownloadsApi(message.url, message.filename || "video.mp4").then(
    function (r) {
      sendResponse({ ok: true, downloadId: r.downloadId });
    },
    function (err) {
      sendResponse({ ok: false, error: String(err) });
    }
  );
  return true;
});
