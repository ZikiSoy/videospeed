/*
 * Video buffer (read-ahead) controller.
 *
 * Runs as a document_start content script in every frame and raises the
 * forward-buffer target of the page's streaming player to the "Video buffer
 * cache time" option.
 *
 * It reaches the page's own objects through Firefox's Xray waiver
 * (window.wrappedJSObject) and exportFunction(), so it is not subject to the
 * page's Content-Security-Policy. (Injecting an inline <script> is blocked by
 * CSP on most large video sites.)
 *
 * Only players exposed as page globals can be reached:
 *   - hls.js          window.Hls      (config.maxBufferLength, ...)
 *   - dash.js         window.dashjs   (streaming.buffer.*)
 *   - Shaka Player    window.shaka    (streaming.bufferingGoal)
 *   - Video.js / VHS  window.videojs  (Vhs.GOAL_BUFFER_LENGTH, ...)
 * Players bundled privately inside a site's own code (YouTube, Netflix, ...)
 * cannot be configured by any extension.
 *
 * The browser still enforces its own MSE memory limit (in Firefox roughly
 * 100-150 MB of video per SourceBuffer), so the effective read-ahead is
 * min(setting, that limit / bitrate).
 */
(function () {
  "use strict";

  var pageWin = window.wrappedJSObject;
  if (!pageWin || typeof exportFunction !== "function") return; // Firefox only

  var MARK = "__vscBuffer";
  var MB = 1000 * 1000;
  var MAX_MINUTES = 120;
  var DEFAULTS = {
    enabled: true,
    videoCacheTime: 10,
    opfsDownload: true,
    blacklist: "",
    debugLogging: false
  };

  var state = {
    loaded: false,
    active: false,
    targetSec: 0,
    boostTargetSec: 0,
    opfsEnabled: true,
    debug: false
  };
  var players = []; // { inst, adapter, orig }
  var MAX_CAPTURE_BYTES = 1536 * 1024 * 1024; // 1.5 GB safety cap per MediaSource
  var msMap = new WeakMap(); // MediaSource -> msState
  var sbMap = new WeakMap(); // SourceBuffer -> sbState
  var blobUrlMap = new Map(); // blobUrl -> msState
  var recentMsStates = []; // fallback list of recent msStates with data
  var recordingActiveCount = 0; // >0 while an on-demand MSE recording is in progress

  function log() {
    if (!state.debug) return;
    var args = Array.prototype.slice.call(arguments);
    console.log.apply(console, ["[VideoSpeed buffer]"].concat(args));
  }

  // --- Cross-compartment helpers --------------------------------------------

  // Waive Xray vision so we can see the page's own (expando) properties.
  function waive(obj) {
    if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) {
      return obj;
    }
    try {
      return XPCNativeWrapper.unwrap(obj);
    } catch (e) {
      return obj;
    }
  }

  // Call a page function. Reflect.apply here wraps each argument separately
  // for the page; passing our `arguments` object directly would be opaque to it.
  function callPage(fn, self, args) {
    return Reflect.apply(fn, self, Array.prototype.slice.call(args));
  }

  function setMark(obj) {
    try {
      Object.defineProperty(obj, MARK, { value: true, configurable: true });
    } catch (e) {
      obj[MARK] = true;
    }
  }

  // Replace obj[name] with a page-callable wrapper that calls hook(this, result).
  // `before` runs the hook before the original (result is then undefined).
  function wrapMethod(obj, name, hook, before) {
    var orig = obj[name];
    if (typeof orig !== "function" || waive(orig)[MARK]) return false;
    var wrapped = exportFunction(function () {
      var self = waive(this);
      if (before) runHook(hook, self);
      var result = callPage(orig, self, arguments);
      if (!before) runHook(hook, self, waive(result));
      return result;
    }, window);
    setMark(waive(wrapped));
    obj[name] = wrapped;
    return true;
  }

  function runHook(hook, self, result) {
    try {
      hook(self, result);
    } catch (e) {
      log("hook failed", e);
    }
  }

  // --- Per-player adapters ----------------------------------------------------

  var HLS = {
    name: "hls.js",
    read: function (h) {
      var c = h.config;
      return {
        maxBufferLength: c.maxBufferLength,
        maxMaxBufferLength: c.maxMaxBufferLength,
        maxBufferSize: c.maxBufferSize
      };
    },
    target: function (sec, orig, isBoost) {
      var byteCap = isBoost
        ? Math.min(sec * 2 * MB, 1024 * MB)
        : Math.min(sec * MB, 300 * MB);
      return {
        maxBufferLength: sec,
        maxMaxBufferLength: sec,
        // Byte cap: allow ~8 Mbit/s for normal window, higher when boosting.
        maxBufferSize: Math.max(orig.maxBufferSize || 0, byteCap)
      };
    },
    write: function (h, v) {
      var c = h.config;
      Object.keys(v).forEach(function (k) {
        c[k] = v[k];
      });
    }
  };

  var SHAKA = {
    name: "Shaka",
    read: function (p) {
      return { bufferingGoal: p.getConfiguration().streaming.bufferingGoal };
    },
    target: function (sec) {
      return { bufferingGoal: sec };
    },
    write: function (p, v) {
      p.configure("streaming.bufferingGoal", v.bufferingGoal);
    }
  };

  var DASH = {
    name: "dash.js",
    read: function (p) {
      var b = p.getSettings().streaming.buffer;
      return {
        bufferTimeAtTopQuality: b.bufferTimeAtTopQuality,
        bufferTimeAtTopQualityLongForm: b.bufferTimeAtTopQualityLongForm,
        stableBufferTime: b.stableBufferTime
      };
    },
    target: function (sec) {
      return {
        bufferTimeAtTopQuality: sec,
        bufferTimeAtTopQualityLongForm: sec,
        stableBufferTime: sec
      };
    },
    write: function (p, v) {
      p.updateSettings(cloneInto({ streaming: { buffer: v } }, window));
    }
  };

  var VHS = {
    name: "Video.js VHS",
    read: function (vhs) {
      return {
        GOAL_BUFFER_LENGTH: vhs.GOAL_BUFFER_LENGTH,
        MAX_GOAL_BUFFER_LENGTH: vhs.MAX_GOAL_BUFFER_LENGTH
      };
    },
    target: function (sec) {
      return { GOAL_BUFFER_LENGTH: sec, MAX_GOAL_BUFFER_LENGTH: sec };
    },
    write: function (vhs, v) {
      // Raise MAX first so GOAL is never above it.
      vhs.MAX_GOAL_BUFFER_LENGTH = Math.max(v.MAX_GOAL_BUFFER_LENGTH, v.GOAL_BUFFER_LENGTH);
      vhs.GOAL_BUFFER_LENGTH = v.GOAL_BUFFER_LENGTH;
      vhs.MAX_GOAL_BUFFER_LENGTH = v.MAX_GOAL_BUFFER_LENGTH;
    }
  };

  function track(inst, adapter) {
    if (!inst || inst[MARK]) return;
    setMark(inst);
    var rec = { inst: inst, adapter: adapter, orig: null };
    players.push(rec);
    log("found", adapter.name, "player");
    applyOne(rec);
  }

  function applyOne(rec) {
    if (!state.loaded && state.boostTargetSec <= 0) return;
    var a = rec.adapter;
    var isBoost = state.boostTargetSec > 0;
    var effectiveActive = isBoost || state.active;
    var effectiveTarget = isBoost
      ? Math.max(state.targetSec, state.boostTargetSec)
      : state.targetSec;
    try {
      if (effectiveActive && effectiveTarget > 0) {
        if (!rec.orig) rec.orig = a.read(rec.inst);
        a.write(rec.inst, a.target(effectiveTarget, rec.orig, isBoost));
        if (isBoost && a === HLS && typeof rec.inst.startLoad === "function") {
          try {
            rec.inst.startLoad();
          } catch (e) {}
        }
        log(a.name, "forward buffer target =", effectiveTarget, "s", isBoost ? "(boost)" : "");
      } else if (rec.orig) {
        a.write(rec.inst, rec.orig);
        rec.orig = null;
        log(a.name, "buffer settings restored");
      }
    } catch (e) {
      log(a.name, "could not apply buffer settings", e);
    }
  }

  // --- Library patchers -------------------------------------------------------

  function patchHls(Hls) {
    if (typeof Hls !== "function" || !Hls.prototype) return;
    // trigger() runs for every hls.js event, starting with MEDIA_ATTACHING /
    // MANIFEST_LOADING, so this also picks up instances created before we
    // patched. Controllers share the same config object, so edits apply live.
    if (wrapMethod(Hls.prototype, "trigger", function (h) {
      if (h && h.config) track(h, HLS);
    }, true)) {
      log("patched hls.js");
    }
  }

  function patchShaka(shaka) {
    var Player = shaka && shaka.Player;
    if (typeof Player !== "function" || !Player.prototype) return;
    // Patch the prototype (not the class) so static methods stay intact.
    if (wrapMethod(Player.prototype, "load", function (p) {
      track(p, SHAKA);
    }, true)) {
      log("patched Shaka");
    }
  }

  function patchDash(dashjs) {
    if (!dashjs) return;
    var orig = dashjs.MediaPlayer;
    if (typeof orig !== "function" || waive(orig)[MARK]) return;
    var wrapped = exportFunction(function () {
      var factory = waive(callPage(orig, waive(this), arguments));
      if (factory && typeof factory.create === "function") {
        wrapMethod(factory, "create", function (_, player) {
          if (player && typeof player.updateSettings === "function") {
            track(player, DASH);
          }
        }, false);
      }
      return factory;
    }, window);
    var w = waive(wrapped);
    // Keep statics such as dashjs.MediaPlayer.events.
    Object.getOwnPropertyNames(orig).forEach(function (k) {
      if (["length", "name", "caller", "arguments"].indexOf(k) !== -1) return;
      try {
        w[k] = orig[k];
      } catch (e) {}
    });
    setMark(w);
    try {
      dashjs.MediaPlayer = wrapped;
      log("patched dash.js");
    } catch (e) {
      log("dashjs.MediaPlayer is read-only", e);
    }
  }

  function patchVideojs(videojs) {
    if (!videojs) return;
    var vhs = videojs.Vhs || videojs.Hls;
    if (vhs && "GOAL_BUFFER_LENGTH" in vhs) track(vhs, VHS);
  }

  var LIBS = {
    Hls: patchHls,
    dashjs: patchDash,
    shaka: patchShaka,
    videojs: patchVideojs
  };

  function patchGlobal(name) {
    try {
      var lib = waive(pageWin[name]);
      if (lib) LIBS[name](lib);
    } catch (e) {
      log("could not patch", name, e);
    }
  }

  function patchAll() {
    Object.keys(LIBS).forEach(patchGlobal);
  }

  // --- Settings ----------------------------------------------------------------

  var regStrip = /^[\r\t\f\v ]+|[\r\t\f\v ]+$/gm;

  // Same matching rules as isBlacklisted() in inject.js.
  function isBlacklisted(list) {
    return list.split("\n").some(function (match) {
      match = match.replace(regStrip, "");
      if (!match) return false;
      var re;
      try {
        re = match.startsWith("/")
          ? new RegExp(match)
          : new RegExp(match.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&"));
      } catch (e) {
        return false;
      }
      return re.test(location.href);
    });
  }

  function applySettings(s) {
    var minutes = Number(s.videoCacheTime);
    state.targetSec = isFinite(minutes) && minutes > 0
      ? Math.round(Math.min(minutes, MAX_MINUTES) * 60)
      : 0;
    state.active = s.enabled !== false &&
      state.targetSec > 0 &&
      !isBlacklisted(String(s.blacklist || ""));
    state.opfsEnabled = s.opfsDownload !== false;
    state.debug = Boolean(s.debugLogging);
    state.loaded = true;
    log("settings: active =", state.active, ", target =", state.targetSec, "s");
    players.forEach(applyOne);
  }

  function loadSettings() {
    chrome.storage.sync.get(DEFAULTS, applySettings);
  }

  // --- MSE media capture for buffered video download --------------------------

  function mimeToExt(mimeType, firstBytes) {
    var base = String(mimeType || "").split(";")[0].trim().toLowerCase();
    var map = {
      "video/mp4": "mp4",
      "audio/mp4": "m4a",
      "video/webm": "webm",
      "audio/webm": "webm",
      "video/mp2t": "ts",
      "application/mp2t": "ts",
      "video/x-matroska": "mkv",
      "video/ogg": "ogv",
      "audio/ogg": "ogg",
      "audio/mpeg": "mp3",
      "audio/aac": "aac",
      "video/x-flv": "flv",
      "video/quicktime": "mov",
      "video/3gpp": "3gp"
    };
    if (map[base]) return map[base];
    if (firstBytes && firstBytes.length >= 12) {
      if (
        firstBytes[4] === 0x66 &&
        firstBytes[5] === 0x74 &&
        firstBytes[6] === 0x79 &&
        firstBytes[7] === 0x70
      ) {
        return base.indexOf("audio/") === 0 ? "m4a" : "mp4";
      }
      if (
        firstBytes[0] === 0x1a &&
        firstBytes[1] === 0x45 &&
        firstBytes[2] === 0xdf &&
        firstBytes[3] === 0xa3
      ) {
        return "webm";
      }
      if (firstBytes[0] === 0x47 && (firstBytes.length < 189 || firstBytes[188] === 0x47)) {
        return "ts";
      }
      if (
        firstBytes[0] === 0x4f &&
        firstBytes[1] === 0x67 &&
        firstBytes[2] === 0x67 &&
        firstBytes[3] === 0x53
      ) {
        return "ogg";
      }
      if (firstBytes[0] === 0x46 && firstBytes[1] === 0x4c && firstBytes[2] === 0x56) {
        return "flv";
      }
    }
    var slash = base.indexOf("/");
    if (slash !== -1) {
      var sub = base.slice(slash + 1).replace(/^x-/, "").replace(/[^a-z0-9]/g, "");
      if (sub) return sub;
    }
    return "mp4";
  }

  function detectKind(mimeType) {
    var base = String(mimeType || "").split(";")[0].trim().toLowerCase();
    if (base.indexOf("audio/") === 0) return "audio";
    if (base.indexOf("video/") === 0) return "video";
    return "other";
  }

  function copyBytes(rawData) {
    if (!rawData) return null;
    try {
      var d = rawData;
      if (typeof d.byteLength !== "number") {
        d = waive(rawData);
      }
      if (!d || typeof d.byteLength !== "number" || d.byteLength === 0) {
        return null;
      }
      if (d.buffer) {
        return new Uint8Array(d.buffer, d.byteOffset || 0, d.byteLength).slice();
      }
      return new Uint8Array(d).slice();
    } catch (e) {
      try {
        var w = waive(rawData);
        if (!w || typeof w.byteLength !== "number" || w.byteLength === 0) {
          return null;
        }
        var view = w.buffer
          ? new pageWin.Uint8Array(w.buffer, w.byteOffset || 0, w.byteLength)
          : new pageWin.Uint8Array(w);
        var copy = new Uint8Array(view.length);
        copy.set(view);
        return copy;
      } catch (e2) {
        log("copyBytes failed", e2);
        return null;
      }
    }
  }

  function fingerprintBytes(bytes) {
    var len = bytes.length;
    var h = 2166136261 >>> 0;
    function mix(start, count) {
      var end = Math.min(len, start + count);
      for (var i = start; i < end; i++) {
        h ^= bytes[i];
        h = Math.imul(h, 16777619) >>> 0;
      }
    }
    mix(0, 32);
    if (len > 64) mix((len >>> 1) - 16, 32);
    if (len > 32) mix(len - 32, 32);
    return len + ":" + h.toString(16);
  }

  function readUint32(bytes, offset) {
    return (
      ((bytes[offset] << 24) >>> 0) +
      (bytes[offset + 1] << 16) +
      (bytes[offset + 2] << 8) +
      bytes[offset + 3]
    );
  }

  function readBoxType(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
  }

  function findTfdtInMoof(bytes, start, end) {
    var pos = start;
    while (pos + 8 <= end) {
      var size = readUint32(bytes, pos);
      var type = readBoxType(bytes, pos + 4);
      var header = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readUint32(bytes, pos + 8) * 4294967296 + readUint32(bytes, pos + 12);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      if (type === "traf") {
        var tPos = pos + header;
        var tEnd = pos + size;
        while (tPos + 8 <= tEnd) {
          var tSize = readUint32(bytes, tPos);
          var tType = readBoxType(bytes, tPos + 4);
          var tHeader = 8;
          if (tSize === 1) {
            if (tPos + 16 > tEnd) break;
            tSize = readUint32(bytes, tPos + 8) * 4294967296 + readUint32(bytes, tPos + 12);
            tHeader = 16;
          } else if (tSize === 0) {
            tSize = tEnd - tPos;
          }
          if (tSize < tHeader || tPos + tSize > tEnd) break;
          if (tType === "tfdt") {
            var body = tPos + tHeader;
            if (body + 8 <= tPos + tSize) {
              var version = bytes[body];
              if (version === 0) {
                return readUint32(bytes, body + 4);
              }
              if (version === 1 && body + 12 <= tPos + tSize) {
                return readUint32(bytes, body + 4) * 4294967296 + readUint32(bytes, body + 8);
              }
            }
          }
          tPos += tSize;
        }
      }
      pos += size;
    }
    return null;
  }

  function inspectMp4Chunk(bytes) {
    var info = { isInit: false, hasMoof: false, tfdt: null };
    var pos = 0;
    var len = bytes.length;
    while (pos + 8 <= len) {
      var size = readUint32(bytes, pos);
      var type = readBoxType(bytes, pos + 4);
      var header = 8;
      if (size === 1) {
        if (pos + 16 > len) break;
        size = readUint32(bytes, pos + 8) * 4294967296 + readUint32(bytes, pos + 12);
        header = 16;
      } else if (size === 0) {
        size = len - pos;
      }
      if (size < header || pos + size > len) break;
      if (type === "ftyp" || type === "moov") {
        info.isInit = true;
      } else if (type === "moof") {
        info.hasMoof = true;
        if (info.tfdt === null) {
          info.tfdt = findTfdtInMoof(bytes, pos + header, pos + size);
        }
      }
      pos += size;
    }
    if (info.hasMoof) info.isInit = false;
    return info;
  }

  function mergeRanges(existing, additions) {
    var all = existing.concat(additions);
    if (all.length <= 1) return all;
    all.sort(function (a, b) {
      return a[0] - b[0];
    });
    var merged = [[all[0][0], all[0][1]]];
    for (var i = 1; i < all.length; i++) {
      var cur = all[i];
      var last = merged[merged.length - 1];
      if (cur[0] <= last[1] + 0.5) {
        if (cur[1] > last[1]) last[1] = cur[1];
      } else {
        merged.push([cur[0], cur[1]]);
      }
    }
    return merged;
  }

  function getOrCreateMsState(ms) {
    var existing = msMap.get(ms);
    if (existing) return existing;
    var msState = {
      mediaSource: ms,
      blobUrl: null,
      buffers: [],
      totalBytes: 0,
      recording: recordingActiveCount > 0,
      createdAt: Date.now()
    };
    msMap.set(ms, msState);
    recentMsStates.push(msState);
    if (recentMsStates.length > 20) {
      recentMsStates.shift();
    }
    return msState;
  }

  function updateCapturedRanges(sb, sbState) {
    if (!sbState.msState.recording) return;
    if (sbState.skipNextUpdateEnd) {
      sbState.skipNextUpdateEnd = false;
      return;
    }
    try {
      var b = sb.buffered;
      if (!b || !b.length) return;
      var additions = [];
      for (var i = 0; i < b.length; i++) {
        additions.push([b.start(i), b.end(i)]);
      }
      sbState.capturedRanges = mergeRanges(sbState.capturedRanges, additions);
    } catch (e) {}
  }

  function patchMse() {
    // 1. Hook URL.createObjectURL to link blob URLs to MediaSource instances.
    try {
      var PageURL = waive(pageWin.URL);
      if (PageURL && typeof PageURL.createObjectURL === "function" && !waive(PageURL.createObjectURL)[MARK]) {
        var origCreate = PageURL.createObjectURL;
        var wrappedCreate = exportFunction(function (obj) {
          var result = callPage(origCreate, waive(this), arguments);
          try {
            var target = waive(obj);
            if (target && typeof target.addSourceBuffer === "function") {
              var msState = getOrCreateMsState(target);
              var urlStr = String(result);
              msState.blobUrl = urlStr;
              blobUrlMap.set(urlStr, msState);
              if (blobUrlMap.size > 20) {
                var oldestKey = blobUrlMap.keys().next().value;
                blobUrlMap.delete(oldestKey);
              }
              log("tracked MediaSource blob URL:", urlStr);
              patchAll();
            }
          } catch (e) {
            log("createObjectURL hook error", e);
          }
          return result;
        }, window);
        setMark(waive(wrappedCreate));
        PageURL.createObjectURL = wrappedCreate;
      }
    } catch (e) {
      log("could not patch URL.createObjectURL", e);
    }

    // 2. Hook MediaSource.prototype.addSourceBuffer (and ManagedMediaSource if present).
    ["MediaSource", "ManagedMediaSource"].forEach(function (ctorName) {
      try {
        var Ctor = waive(pageWin[ctorName]);
        if (!Ctor || !Ctor.prototype) return;
        var proto = waive(Ctor.prototype);
        if (typeof proto.addSourceBuffer !== "function" || waive(proto.addSourceBuffer)[MARK]) {
          return;
        }
        var origAdd = proto.addSourceBuffer;
        var wrappedAdd = exportFunction(function (mimeType) {
          var self = waive(this);
          var sb = callPage(origAdd, self, arguments);
          try {
            var sbWaived = waive(sb);
            var msState = getOrCreateMsState(self);
            var mime = String(mimeType || "");
            var sbState = {
              msState: msState,
              sourceBuffer: sbWaived,
              mimeType: mime,
              kind: detectKind(mime),
              initChunks: [],
              initHashes: new Set(),
              chunks: [],
              hashes: new Set(),
              totalBytes: 0,
              capturedRanges: [],
              skipNextUpdateEnd: false,
              seq: 0
            };
            sbMap.set(sbWaived, sbState);
            msState.buffers.push(sbState);
            if (msState.recording && state.opfsEnabled) {
              initOpfsMseWriter(sbState, msState.buffers.length - 1);
            }
            if (typeof sbWaived.addEventListener === "function") {
              sbWaived.addEventListener(
                "updateend",
                exportFunction(function () {
                  updateCapturedRanges(sbWaived, sbState);
                }, window)
              );
            }
            log("tracked SourceBuffer:", mime);
          } catch (e) {
            log("addSourceBuffer hook error", e);
          }
          return sb;
        }, window);
        setMark(waive(wrappedAdd));
        proto.addSourceBuffer = wrappedAdd;
      } catch (e) {
        log("could not patch", ctorName, e);
      }
    });

    // 3. Hook SourceBuffer.prototype.appendBuffer and changeType.
    try {
      var SB = waive(pageWin.SourceBuffer);
      if (SB && SB.prototype) {
        var sbProto = waive(SB.prototype);
        if (typeof sbProto.appendBuffer === "function" && !waive(sbProto.appendBuffer)[MARK]) {
          var origAppend = sbProto.appendBuffer;
          var wrappedAppend = exportFunction(function (data) {
            var self = waive(this);
            try {
              var sbState = sbMap.get(self);
              if (sbState) {
                var isMp4 = sbState.mimeType.toLowerCase().indexOf("mp4") !== -1;
                if (!sbState.msState.recording) {
                  // Idle mode: do NOT retain media chunks in RAM; only save tiny fMP4 init segments (ftyp/moov).
                  var rawLen = data && typeof data.byteLength === "number" ? data.byteLength : 0;
                  if (isMp4 && rawLen > 0 && rawLen <= 512 * 1024) {
                    var initBytes = copyBytes(data);
                    if (initBytes && initBytes.length > 0) {
                      var initInfo = inspectMp4Chunk(initBytes);
                      if (initInfo.isInit) {
                        var initFp = fingerprintBytes(initBytes);
                        if (!sbState.initHashes.has(initFp)) {
                          sbState.initHashes.add(initFp);
                          sbState.initChunks.push(initBytes);
                          if (sbState.initChunks.length > 4) {
                            sbState.initChunks.shift();
                          }
                        }
                      }
                    }
                  }
                } else if (
                  (sbState.opfs && !sbState.opfs.failed) ||
                  sbState.msState.totalBytes < MAX_CAPTURE_BYTES
                ) {
                  // On-demand recording active (user clicked download)
                  var bytes = copyBytes(data);
                  if (bytes && bytes.length > 0) {
                    var fp = fingerprintBytes(bytes);
                    if (!sbState.hashes.has(fp)) {
                      sbState.hashes.add(fp);
                      var mp4Info = isMp4 ? inspectMp4Chunk(bytes) : null;
                      var chunkMeta = {
                        seq: sbState.seq++,
                        isInit: mp4Info ? mp4Info.isInit : false,
                        tfdt: mp4Info ? mp4Info.tfdt : null
                      };
                      sbState.totalBytes += bytes.length;
                      sbState.msState.totalBytes += bytes.length;
                      if (sbState.opfs && !sbState.opfs.failed) {
                        enqueueOpfsMseWrite(sbState, bytes, chunkMeta);
                      } else {
                        chunkMeta.bytes = bytes;
                        sbState.chunks.push(chunkMeta);
                      }
                    }
                  }
                }
              }
            } catch (e) {
              log("appendBuffer hook error", e);
            }
            return callPage(origAppend, self, arguments);
          }, window);
          setMark(waive(wrappedAppend));
          sbProto.appendBuffer = wrappedAppend;
        }

        if (typeof sbProto.changeType === "function" && !waive(sbProto.changeType)[MARK]) {
          var origChangeType = sbProto.changeType;
          var wrappedChangeType = exportFunction(function (mimeType) {
            var self = waive(this);
            var res = callPage(origChangeType, self, arguments);
            try {
              var sbState = sbMap.get(self);
              if (sbState && mimeType) {
                sbState.mimeType = String(mimeType);
                sbState.kind = detectKind(sbState.mimeType);
              }
            } catch (e) {}
            return res;
          }, window);
          setMark(waive(wrappedChangeType));
          sbProto.changeType = wrappedChangeType;
        }
      }
    } catch (e) {
      log("could not patch SourceBuffer", e);
    }
  }

  function findMsStateForVideo(video) {
    if (!video) return null;
    try {
      var wVideo = waive(video);
      if (wVideo && wVideo.srcObject) {
        var byObj = msMap.get(waive(wVideo.srcObject));
        if (byObj) return byObj;
      }
    } catch (e) {}
    var src = video.currentSrc || video.src || "";
    if (src && blobUrlMap.has(src)) {
      return blobUrlMap.get(src);
    }
    // Fallback: if video uses a blob: URL and a MediaSource has tracked buffers.
    if (src.indexOf("blob:") === 0) {
      var withBuffers = recentMsStates.filter(function (m) {
        return m.buffers.length > 0;
      });
      if (withBuffers.length > 0) {
        return withBuffers[withBuffers.length - 1];
      }
    }
    return null;
  }

  function writeUint32(bytes, offset, val) {
    bytes[offset] = (val >>> 24) & 0xff;
    bytes[offset + 1] = (val >>> 16) & 0xff;
    bytes[offset + 2] = (val >>> 8) & 0xff;
    bytes[offset + 3] = val & 0xff;
  }

  function iterateBoxes(bytes, start, end, cb) {
    var pos = start;
    while (pos + 8 <= end) {
      var size = readUint32(bytes, pos);
      var type = readBoxType(bytes, pos + 4);
      var header = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readUint32(bytes, pos + 8) * 4294967296 + readUint32(bytes, pos + 12);
        header = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < header || pos + size > end) break;
      cb(type, pos, pos + header, pos + size);
      pos += size;
    }
  }

  function wrapBox(type, children) {
    var total = 8;
    for (var i = 0; i < children.length; i++) total += children[i].length;
    var out = new Uint8Array(total);
    writeUint32(out, 0, total);
    out[4] = type.charCodeAt(0);
    out[5] = type.charCodeAt(1);
    out[6] = type.charCodeAt(2);
    out[7] = type.charCodeAt(3);
    var pos = 8;
    for (var j = 0; j < children.length; j++) {
      out.set(children[j], pos);
      pos += children[j].length;
    }
    return out;
  }

  function makeDefaultTrex(trackId) {
    var out = new Uint8Array(32);
    writeUint32(out, 0, 32);
    out[4] = 116; // t
    out[5] = 114; // r
    out[6] = 101; // e
    out[7] = 120; // x
    // version/flags = 0 (bytes 8..11)
    writeUint32(out, 12, trackId);
    writeUint32(out, 16, 1); // default_sample_description_index = 1
    return out;
  }

  function patchTrakIdAndReadTimescale(trakBytes, newTrackId) {
    var copy = trakBytes.slice();
    var timescale = 0;
    iterateBoxes(copy, 8, copy.length, function (type, start, bodyStart, end) {
      if (type === "tkhd") {
        var ver = copy[bodyStart];
        var idOff = ver === 1 ? bodyStart + 20 : bodyStart + 12;
        if (idOff + 4 <= end) {
          writeUint32(copy, idOff, newTrackId);
        }
      } else if (type === "mdia") {
        iterateBoxes(copy, bodyStart, end, function (mType, mStart, mBody, mEnd) {
          if (mType === "mdhd") {
            var mVer = copy[mBody];
            var tsOff = mVer === 1 ? mBody + 20 : mBody + 12;
            if (tsOff + 4 <= mEnd) {
              timescale = readUint32(copy, tsOff);
            }
          }
        });
      }
    });
    return { bytes: copy, timescale: timescale || 1000 };
  }

  function patchTrexTrackId(trexBytes, newTrackId) {
    var copy = trexBytes.slice();
    if (copy.length >= 16) {
      writeUint32(copy, 12, newTrackId);
    }
    return copy;
  }

  function patchMvhdNextTrackId(mvhdBytes, minNextId) {
    var copy = mvhdBytes.slice();
    if (copy.length >= 16) {
      var off = copy.length - 4;
      var cur = readUint32(copy, off);
      if (cur < minNextId) {
        writeUint32(copy, off, minNextId);
      }
    }
    return copy;
  }

  function parseTrackStream(chunks) {
    var ftyp = null;
    var moov = null;
    var fragments = [];
    var pendingMoof = null;
    var carry = null;

    for (var i = 0; i < chunks.length; i++) {
      var bytes = chunks[i];
      if (carry && carry.length) {
        var combined = new Uint8Array(carry.length + bytes.length);
        combined.set(carry, 0);
        combined.set(bytes, carry.length);
        bytes = combined;
        carry = null;
      }

      var pos = 0;
      var len = bytes.length;
      while (pos + 8 <= len) {
        var size = readUint32(bytes, pos);
        var type = readBoxType(bytes, pos + 4);
        var header = 8;
        if (size === 1) {
          if (pos + 16 > len) break;
          size = readUint32(bytes, pos + 8) * 4294967296 + readUint32(bytes, pos + 12);
          header = 16;
        } else if (size === 0) {
          size = len - pos;
        }
        if (size < header) break;
        if (pos + size > len) break; // incomplete box, carry over to next chunk

        var slice = bytes.subarray(pos, pos + size);
        if (type === "ftyp") {
          ftyp = slice;
        } else if (type === "moov") {
          moov = slice;
        } else if (type === "moof") {
          pendingMoof = slice;
        } else if (type === "mdat" && pendingMoof) {
          fragments.push({ moof: pendingMoof, mdat: slice });
          pendingMoof = null;
        }
        pos += size;
      }

      if (pos < len) {
        carry = bytes.subarray(pos);
      }
    }
    return { ftyp: ftyp, moov: moov, fragments: fragments };
  }

  function parseMoovChildren(moovBytes) {
    var res = { mvhd: null, traks: [], mehd: null, trexes: [], others: [] };
    iterateBoxes(moovBytes, 8, moovBytes.length, function (type, start, bodyStart, end) {
      var slice = moovBytes.subarray(start, end);
      if (type === "mvhd") {
        res.mvhd = slice;
      } else if (type === "trak") {
        res.traks.push(slice);
      } else if (type === "mvex") {
        iterateBoxes(moovBytes, bodyStart, end, function (xType, xStart, xBody, xEnd) {
          var xSlice = moovBytes.subarray(xStart, xEnd);
          if (xType === "mehd") res.mehd = xSlice;
          else if (xType === "trex") res.trexes.push(xSlice);
        });
      } else {
        res.others.push(slice);
      }
    });
    return res;
  }

  function patchMoofAndGetTfdt(moofBytes, newTrackId) {
    var copy = moofBytes.slice();
    var tfdt = null;
    iterateBoxes(copy, 8, copy.length, function (type, start, bodyStart, end) {
      if (type === "traf") {
        iterateBoxes(copy, bodyStart, end, function (tType, tStart, tBody, tEnd) {
          if (tType === "tfhd" && tBody + 8 <= tEnd) {
            writeUint32(copy, tBody + 4, newTrackId);
          } else if (tType === "tfdt" && tfdt === null && tBody + 8 <= tEnd) {
            var ver = copy[tBody];
            if (ver === 0) {
              tfdt = readUint32(copy, tBody + 4);
            } else if (ver === 1 && tBody + 12 <= tEnd) {
              tfdt = readUint32(copy, tBody + 4) * 4294967296 + readUint32(copy, tBody + 8);
            }
          }
        });
      }
    });
    return { moof: copy, tfdt: tfdt };
  }

  function patchMoofSeqNum(moofBytes, seqNum) {
    iterateBoxes(moofBytes, 8, moofBytes.length, function (type, start, bodyStart, end) {
      if (type === "mfhd" && bodyStart + 8 <= end) {
        writeUint32(moofBytes, bodyStart + 4, seqNum);
      }
    });
  }

  function muxFmp4Tracks(videoChunks, audioChunks) {
    try {
      var vStream = parseTrackStream(videoChunks);
      var aStream = parseTrackStream(audioChunks);
      if (!vStream.moov || !aStream.moov || !vStream.fragments.length || !aStream.fragments.length) {
        return null;
      }
      var ftyp = vStream.ftyp || aStream.ftyp;
      if (!ftyp) return null;

      var vMoov = parseMoovChildren(vStream.moov);
      var aMoov = parseMoovChildren(aStream.moov);
      if (!vMoov.mvhd || !vMoov.traks.length || !aMoov.traks.length) {
        return null;
      }

      var mvhd = patchMvhdNextTrackId(vMoov.mvhd, 3);
      var vTrakInfo = patchTrakIdAndReadTimescale(vMoov.traks[0], 1);
      var aTrakInfo = patchTrakIdAndReadTimescale(aMoov.traks[0], 2);

      var mvexChildren = [];
      if (vMoov.mehd) mvexChildren.push(vMoov.mehd);
      mvexChildren.push(vMoov.trexes.length ? patchTrexTrackId(vMoov.trexes[0], 1) : makeDefaultTrex(1));
      mvexChildren.push(aMoov.trexes.length ? patchTrexTrackId(aMoov.trexes[0], 2) : makeDefaultTrex(2));
      var mergedMvex = wrapBox("mvex", mvexChildren);

      var moovChildren = [mvhd, vTrakInfo.bytes, aTrakInfo.bytes, mergedMvex].concat(vMoov.others);
      var mergedMoov = wrapBox("moov", moovChildren);

      var allFrags = [];
      var hasAllTfdt = true;
      for (var i = 0; i < vStream.fragments.length; i++) {
        var vf = patchMoofAndGetTfdt(vStream.fragments[i].moof, 1);
        if (vf.tfdt === null) hasAllTfdt = false;
        allFrags.push({
          moof: vf.moof,
          mdat: vStream.fragments[i].mdat,
          timeSec: vf.tfdt !== null ? vf.tfdt / vTrakInfo.timescale : i,
          trackOrder: 0,
          idx: i
        });
      }
      for (var j = 0; j < aStream.fragments.length; j++) {
        var af = patchMoofAndGetTfdt(aStream.fragments[j].moof, 2);
        if (af.tfdt === null) hasAllTfdt = false;
        allFrags.push({
          moof: af.moof,
          mdat: aStream.fragments[j].mdat,
          timeSec: af.tfdt !== null ? af.tfdt / aTrakInfo.timescale : j,
          trackOrder: 1,
          idx: j
        });
      }

      if (hasAllTfdt) {
        allFrags.sort(function (a, b) {
          if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
          if (a.trackOrder !== b.trackOrder) return a.trackOrder - b.trackOrder;
          return a.idx - b.idx;
        });
      }

      var blobParts = [ftyp, mergedMoov];
      for (var k = 0; k < allFrags.length; k++) {
        patchMoofSeqNum(allFrags[k].moof, k + 1);
        blobParts.push(allFrags[k].moof);
        blobParts.push(allFrags[k].mdat);
      }

      return new Blob(blobParts, { type: "video/mp4" });
    } catch (e) {
      log("fMP4 mux failed, falling back to separate tracks", e);
      return null;
    }
  }

  function getOrderedBytes(sbState) {
    var chunks = sbState.chunks;
    if (!chunks.length) return [];
    var isMp4 = sbState.mimeType.toLowerCase().indexOf("mp4") !== -1;

    if (isMp4) {
      var inits = [];
      var media = [];
      var allMediaHaveTfdt = true;
      for (var i = 0; i < chunks.length; i++) {
        if (chunks[i].isInit) {
          inits.push(chunks[i]);
        } else {
          media.push(chunks[i]);
          if (chunks[i].tfdt === null) allMediaHaveTfdt = false;
        }
      }
      if (inits.length <= 1 && media.length > 0 && allMediaHaveTfdt) {
        // Deduplicate by tfdt (keep latest appended segment for a given decode time)
        var byTfdt = new Map();
        for (var j = 0; j < media.length; j++) {
          byTfdt.set(media[j].tfdt, media[j]);
        }
        var sortedMedia = Array.from(byTfdt.values()).sort(function (a, b) {
          return a.tfdt - b.tfdt;
        });
        var ordered = [];
        for (var k = 0; k < inits.length; k++) ordered.push(inits[k].bytes);
        for (var m = 0; m < sortedMedia.length; m++) ordered.push(sortedMedia[m].bytes);
        return ordered;
      }
    }

    return chunks.map(function (c) {
      return c.bytes;
    });
  }

  function buildTrackBlob(sbState) {
    var orderedBytes = getOrderedBytes(sbState);
    if (!orderedBytes.length) return null;

    var cleanMime = String(sbState.mimeType || "").split(";")[0].trim() || "application/octet-stream";
    var ext = mimeToExt(sbState.mimeType, orderedBytes[0]);
    var blob = new Blob(orderedBytes, { type: cleanMime });
    return {
      kind: sbState.kind,
      mimeType: sbState.mimeType,
      ext: ext,
      blob: blob,
      totalBytes: blob.size
    };
  }

  function intersectRanges(a, b) {
    var out = [];
    var i = 0;
    var j = 0;
    while (i < a.length && j < b.length) {
      var start = Math.max(a[i][0], b[j][0]);
      var end = Math.min(a[i][1], b[j][1]);
      if (end > start) {
        out.push([start, end]);
      }
      if (a[i][1] < b[j][1]) i++;
      else j++;
    }
    return out;
  }

  function getCapturedRangesForMs(msState) {
    // When both video and audio buffers exist, require BOTH to be buffered
    // (intersection of ranges) so audio is never cut off early.
    var active = msState.buffers.filter(function (b) {
      return (b.kind === "video" || b.kind === "audio") && b.totalBytes > 0;
    });
    if (!active.length) {
      active = msState.buffers.filter(function (b) {
        return b.capturedRanges.length > 0;
      });
    }
    if (!active.length) return [];

    // Group by kind (union within same kind, intersect across video & audio)
    var byKind = {};
    for (var i = 0; i < active.length; i++) {
      var k = active[i].kind;
      byKind[k] = mergeRanges(byKind[k] || [], active[i].capturedRanges);
    }
    var kinds = Object.keys(byKind);
    var result = byKind[kinds[0]];
    for (var j = 1; j < kinds.length; j++) {
      result = intersectRanges(result, byKind[kinds[j]]);
    }
    return result;
  }

  function clearSourceBufferForRecapture(sbState) {
    try {
      var sb = sbState.sourceBuffer;
      if (!sb || typeof sb.remove !== "function") return;
      var doRemove = function () {
        try {
          if (sb.updating) return;
          var b = sb.buffered;
          if (!b || !b.length) return;
          var end = b.end(b.length - 1);
          if (end > 0) {
            sbState.skipNextUpdateEnd = true;
            sb.remove(0, end + 1);
          }
        } catch (e) {
          sbState.skipNextUpdateEnd = false;
        }
      };
      if (sb.updating && typeof sb.addEventListener === "function") {
        sb.addEventListener(
          "updateend",
          exportFunction(doRemove, window),
          cloneInto({ once: true }, window)
        );
      } else {
        doRemove();
      }
    } catch (e) {}
  }

  // --- OPFS disk staging & streaming fMP4 muxer (Experimental) ---------------

  var OPFS_PREFIX = "vsc_tmp_";

  function getOpfsRoot() {
    if (!state.opfsEnabled) return Promise.resolve(null);
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      return Promise.resolve(null);
    }
    return navigator.storage.getDirectory().catch(function () {
      return null;
    });
  }

  function createOpfsTempFile(prefix) {
    return getOpfsRoot().then(function (root) {
      if (!root) return null;
      var name =
        OPFS_PREFIX +
        (prefix || "file") +
        "_" +
        Date.now() +
        "_" +
        Math.random().toString(36).slice(2, 8) +
        ".bin";
      return root
        .getFileHandle(name, { create: true })
        .then(function (handle) {
          if (!handle || typeof handle.createWritable !== "function") {
            removeOpfsFile(name);
            return null;
          }
          return handle.createWritable().then(function (writable) {
            return { name: name, handle: handle, writable: writable };
          });
        })
        .catch(function (e) {
          log("OPFS createTempFile failed:", e);
          removeOpfsFile(name);
          return null;
        });
    });
  }

  function removeOpfsFile(name) {
    if (!name) return Promise.resolve();
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      return Promise.resolve();
    }
    return navigator.storage
      .getDirectory()
      .then(function (root) {
        return root.removeEntry(name);
      })
      .catch(function () {});
  }

  function scheduleRemoveOpfsFile(name, delayMs) {
    if (!name) return;
    setTimeout(function () {
      removeOpfsFile(name);
    }, delayMs || 180000);
  }

  function cleanupStaleOpfsFiles() {
    if (
      typeof navigator === "undefined" ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== "function"
    ) {
      return;
    }
    navigator.storage
      .getDirectory()
      .then(function (root) {
        if (!root || typeof root.entries !== "function") return;
        var now = Date.now();
        var iter = root.entries();
        function next() {
          return iter.next().then(function (res) {
            if (res.done) return;
            var entryName = res.value[0];
            if (entryName && entryName.indexOf(OPFS_PREFIX) === 0) {
              var m = entryName.match(/_(\d{13})_/);
              var ts = m ? Number(m[1]) : 0;
              if (!ts || now - ts > 10 * 60 * 1000) {
                root.removeEntry(entryName).catch(function () {});
              }
            }
            return next();
          });
        }
        return next();
      })
      .catch(function () {});
  }

  function isBlobLike(x) {
    return Boolean(
      x && typeof x === "object" && typeof x.slice === "function" && typeof x.size === "number"
    );
  }

  function opfsWrite(writable, data, position) {
    // Duck-type Blob/File (avoids cross-compartment `instanceof Blob` Xray error),
    // and use seek() + write(Blob) instead of a plain options dictionary.
    var payload = isBlobLike(data) ? data : new Blob([data]);
    if (typeof position === "number") {
      return writable.seek(position).then(function () {
        return writable.write(payload);
      });
    }
    return writable.write(payload);
  }

  function enqueueOpfsMseWrite(sbState, bytes, chunkMeta) {
    var opfs = sbState.opfs;
    if (!opfs) return;
    opfs.chain = opfs.chain.then(function () {
      if (opfs.closed) return;
      if (opfs.writable && !opfs.failed) {
        return opfsWrite(opfs.writable, bytes).catch(function (e) {
          log("OPFS MSE write failed, switching to memory fallback:", e);
          opfs.failed = true;
          chunkMeta.bytes = bytes;
          sbState.chunks.push(chunkMeta);
        });
      }
      chunkMeta.bytes = bytes;
      sbState.chunks.push(chunkMeta);
    });
  }

  function initOpfsMseWriter(sbState, idx) {
    var opfs = {
      name: null,
      handle: null,
      writable: null,
      failed: false,
      closed: false,
      chain: Promise.resolve()
    };
    sbState.opfs = opfs;
    opfs.chain = createOpfsTempFile("mse_" + idx)
      .then(function (res) {
        if (!res || opfs.closed) {
          if (res) {
            try {
              res.writable.abort().catch(function () {});
            } catch (e) {}
            removeOpfsFile(res.name);
          }
          opfs.failed = true;
          return;
        }
        opfs.name = res.name;
        opfs.handle = res.handle;
        opfs.writable = res.writable;
      })
      .catch(function () {
        opfs.failed = true;
      });
  }

  function abortOpfsMseWriter(sbState, keepFile) {
    var opfs = sbState.opfs;
    sbState.opfs = null;
    if (!opfs) return;
    opfs.closed = true;
    opfs.chain = opfs.chain
      .then(function () {
        var p = opfs.writable ? opfs.writable.abort().catch(function () {}) : Promise.resolve();
        opfs.writable = null;
        return p.then(function () {
          if (!keepFile && opfs.name) {
            return removeOpfsFile(opfs.name);
          }
        });
      })
      .catch(function () {});
  }

  function finalizeOpfsMseWriter(sbState) {
    var opfs = sbState.opfs;
    if (!opfs || opfs.failed) return Promise.resolve(null);
    // Detach from sbState so a subsequent stopRecording() does not delete the finalized output file!
    sbState.opfs = null;
    return opfs.chain.then(function () {
      if (opfs.failed || !opfs.writable || !opfs.handle) return null;
      var w = opfs.writable;
      opfs.writable = null;
      opfs.closed = true;
      return w
        .close()
        .then(function () {
          return opfs.handle.getFile();
        })
        .then(function (file) {
          return { file: file, name: opfs.name };
        })
        .catch(function (e) {
          log("OPFS finalize failed:", e);
          removeOpfsFile(opfs.name);
          return null;
        });
    });
  }

  // Stream-scan MP4 top-level box headers directly from a File/Blob without loading mdat into RAM.
  function scanMp4FileBoxes(file) {
    var totalLen = file.size;
    var ftyp = null;
    var moov = null;
    var fragments = [];
    var pendingMoof = null;

    function step(pos) {
      if (pos + 8 > totalLen) {
        return Promise.resolve({ ftyp: ftyp, moov: moov, fragments: fragments });
      }
      var headEnd = Math.min(totalLen, pos + 16);
      return file
        .slice(pos, headEnd)
        .arrayBuffer()
        .then(function (ab) {
          var h = copyBytes(ab);
          if (!h || h.length < 8) return { ftyp: ftyp, moov: moov, fragments: fragments };
          var size = readUint32(h, 0);
          var type = readBoxType(h, 4);
          var header = 8;
          if (size === 1) {
            if (h.length < 16) return { ftyp: ftyp, moov: moov, fragments: fragments };
            size = readUint32(h, 8) * 4294967296 + readUint32(h, 12);
            header = 16;
          } else if (size === 0) {
            size = totalLen - pos;
          }
          if (size < header || pos + size > totalLen) {
            return { ftyp: ftyp, moov: moov, fragments: fragments };
          }
          var nextPos = pos + size;
          if (type === "ftyp" && size <= 1024 * 1024) {
            return file
              .slice(pos, nextPos)
              .arrayBuffer()
              .then(function (b) {
                ftyp = copyBytes(b);
                return step(nextPos);
              });
          }
          if (type === "moov" && size <= 64 * 1024 * 1024) {
            return file
              .slice(pos, nextPos)
              .arrayBuffer()
              .then(function (b) {
                moov = copyBytes(b);
                return step(nextPos);
              });
          }
          if (type === "moof") {
            pendingMoof = { offset: pos, size: size };
            return step(nextPos);
          }
          if (type === "mdat" && pendingMoof) {
            fragments.push({
              moofOffset: pendingMoof.offset,
              moofSize: pendingMoof.size,
              mdatOffset: pos,
              mdatSize: size
            });
            pendingMoof = null;
            return step(nextPos);
          }
          return step(nextPos);
        });
    }

    return step(0);
  }

  function muxFmp4FilesToOpfs(videoFile, audioFile) {
    return Promise.all([scanMp4FileBoxes(videoFile), scanMp4FileBoxes(audioFile)])
      .then(function (scanned) {
        var vStream = scanned[0];
        var aStream = scanned[1];
        if (!vStream.moov || !aStream.moov || !vStream.fragments.length || !aStream.fragments.length) {
          return null;
        }
        var ftyp = vStream.ftyp || aStream.ftyp;
        if (!ftyp) return null;

        var vMoov = parseMoovChildren(vStream.moov);
        var aMoov = parseMoovChildren(aStream.moov);
        if (!vMoov.mvhd || !vMoov.traks.length || !aMoov.traks.length) {
          return null;
        }

        var mvhd = patchMvhdNextTrackId(vMoov.mvhd, 3);
        var vTrakInfo = patchTrakIdAndReadTimescale(vMoov.traks[0], 1);
        var aTrakInfo = patchTrakIdAndReadTimescale(aMoov.traks[0], 2);

        var mvexChildren = [];
        if (vMoov.mehd) mvexChildren.push(vMoov.mehd);
        mvexChildren.push(
          vMoov.trexes.length ? patchTrexTrackId(vMoov.trexes[0], 1) : makeDefaultTrex(1)
        );
        mvexChildren.push(
          aMoov.trexes.length ? patchTrexTrackId(aMoov.trexes[0], 2) : makeDefaultTrex(2)
        );
        var mergedMvex = wrapBox("mvex", mvexChildren);
        var mergedMoov = wrapBox(
          "moov",
          [mvhd, vTrakInfo.bytes, aTrakInfo.bytes, mergedMvex].concat(vMoov.others)
        );

        // Read tfdt from each moof (tiny metadata only) to compute chronological interleave order
        var allFrags = [];
        function indexTrack(file, frags, trackId, timescale, trackOrder) {
          var idx = 0;
          function next() {
            if (idx >= frags.length) return Promise.resolve();
            var f = frags[idx];
            var curIdx = idx++;
            return file
              .slice(f.moofOffset, f.moofOffset + f.moofSize)
              .arrayBuffer()
              .then(function (ab) {
                var moofBytes = copyBytes(ab);
                var tfdt = moofBytes ? findTfdtInMoof(moofBytes, 8, moofBytes.length) : null;
                allFrags.push({
                  file: file,
                  trackId: trackId,
                  moofOffset: f.moofOffset,
                  moofSize: f.moofSize,
                  mdatOffset: f.mdatOffset,
                  mdatSize: f.mdatSize,
                  tfdt: tfdt,
                  timeSec: tfdt !== null ? tfdt / timescale : curIdx,
                  trackOrder: trackOrder,
                  idx: curIdx
                });
                return next();
              });
          }
          return next();
        }

        return indexTrack(videoFile, vStream.fragments, 1, vTrakInfo.timescale, 0)
          .then(function () {
            return indexTrack(audioFile, aStream.fragments, 2, aTrakInfo.timescale, 1);
          })
          .then(function () {
            var hasAllTfdt = allFrags.every(function (f) {
              return f.tfdt !== null;
            });
            if (hasAllTfdt) {
              allFrags.sort(function (a, b) {
                if (a.timeSec !== b.timeSec) return a.timeSec - b.timeSec;
                if (a.trackOrder !== b.trackOrder) return a.trackOrder - b.trackOrder;
                return a.idx - b.idx;
              });
            }
            return createOpfsTempFile("muxed");
          })
          .then(function (out) {
            if (!out) return null;
            var chain = opfsWrite(out.writable, ftyp).then(function () {
              return opfsWrite(out.writable, mergedMoov);
            });

            var i = 0;
            function writeNextFrag() {
              if (i >= allFrags.length) return Promise.resolve();
              var frag = allFrags[i];
              var seqNum = ++i;
              return frag.file
                .slice(frag.moofOffset, frag.moofOffset + frag.moofSize)
                .arrayBuffer()
                .then(function (ab) {
                  var patched = patchMoofAndGetTfdt(copyBytes(ab), frag.trackId).moof;
                  patchMoofSeqNum(patched, seqNum);
                  return opfsWrite(out.writable, patched);
                })
                .then(function () {
                  // Stream mdat directly from disk Blob slice into OPFS output (no RAM copy!)
                  return opfsWrite(
                    out.writable,
                    frag.file.slice(frag.mdatOffset, frag.mdatOffset + frag.mdatSize)
                  );
                })
                .then(writeNextFrag);
            }

            return chain
              .then(writeNextFrag)
              .then(function () {
                return out.writable.close();
              })
              .then(function () {
                return out.handle.getFile();
              })
              .then(function (file) {
                log("stream-muxed fMP4 to OPFS:", file.size, "bytes");
                return { file: file, name: out.name };
              })
              .catch(function (e) {
                log("OPFS stream-mux write error:", e);
                try {
                  out.writable.abort().catch(function () {});
                } catch (e2) {}
                removeOpfsFile(out.name);
                return null;
              });
          });
      })
      .catch(function (e) {
        log("OPFS stream-mux failed:", e);
        return null;
      });
  }

  window.__vscCapture = {
    getCaptureInfo: function (video) {
      var msState = findMsStateForVideo(video);
      if (!msState) {
        return {
          hasMediaSource: false,
          hasCapture: false,
          recording: false,
          readyState: "",
          totalBytes: 0,
          capturedRanges: [],
          trackCount: 0,
          anyUpdating: false
        };
      }
      var readyState = "";
      try {
        readyState = String(msState.mediaSource.readyState || "");
      } catch (e) {}
      var activeBuffers = msState.buffers.filter(function (b) {
        return b.totalBytes > 0;
      });
      var mediaBuffers = msState.buffers.filter(function (b) {
        return b.kind === "video" || b.kind === "audio";
      });
      var anyUpdating = false;
      for (var i = 0; i < msState.buffers.length; i++) {
        try {
          if (msState.buffers[i].sourceBuffer.updating) {
            anyUpdating = true;
            break;
          }
        } catch (e) {}
      }
      return {
        hasMediaSource: msState.buffers.length > 0,
        hasCapture: activeBuffers.length > 0,
        recording: Boolean(msState.recording),
        readyState: readyState,
        totalBytes: msState.totalBytes,
        capturedRanges: getCapturedRangesForMs(msState),
        trackCount: mediaBuffers.length || msState.buffers.length,
        anyUpdating: anyUpdating
      };
    },
    startRecording: function (video) {
      var msState = findMsStateForVideo(video);
      if (!msState) return false;
      msState.totalBytes = 0;
      for (var i = 0; i < msState.buffers.length; i++) {
        var b = msState.buffers[i];
        abortOpfsMseWriter(b, false);
        b.chunks = [];
        b.hashes.clear();
        b.totalBytes = 0;
        b.capturedRanges = [];
        b.seq = 0;
        b.skipNextUpdateEnd = false;
        if (state.opfsEnabled) {
          initOpfsMseWriter(b, i);
        }
        // Seed with tiny init segment(s) captured earlier so ftyp/moov is always present
        for (var j = 0; j < b.initChunks.length; j++) {
          var initBytes = b.initChunks[j];
          b.hashes.add(fingerprintBytes(initBytes));
          var initMeta = {
            seq: b.seq++,
            isInit: true,
            tfdt: null
          };
          b.totalBytes += initBytes.length;
          msState.totalBytes += initBytes.length;
          if (b.opfs && !b.opfs.failed) {
            enqueueOpfsMseWrite(b, initBytes, initMeta);
          } else {
            initMeta.bytes = initBytes;
            b.chunks.push(initMeta);
          }
        }
      }
      msState.recording = true;
      recordingActiveCount++;
      // Avoid external sb.remove() on HLS streams: hls.js maintains an internal
      // operationQueue and throws in _onSBUpdateStart/_onSBUpdateEnd if an
      // unexpected remove() fires update events outside its queue.
      if (hlsPlaylists.size === 0) {
        for (var k = 0; k < msState.buffers.length; k++) {
          clearSourceBufferForRecapture(msState.buffers[k]);
        }
      }
      // If hls.js is tracked, kick-start load from 0
      for (var p = 0; p < players.length; p++) {
        if (players[p].adapter === HLS && typeof players[p].inst.startLoad === "function") {
          try {
            players[p].inst.startLoad(0);
          } catch (e) {}
        }
      }
      log("started on-demand MSE recording (opfs=" + state.opfsEnabled + ")");
      return true;
    },
    stopRecording: function (video) {
      if (recordingActiveCount > 0) recordingActiveCount--;
      // Stop and free all MediaSources that were recording (handles ABR MediaSource swap)
      for (var m = 0; m < recentMsStates.length; m++) {
        var st = recentMsStates[m];
        if (!st.recording && st.totalBytes === 0) continue;
        st.recording = false;
        st.totalBytes = 0;
        for (var i = 0; i < st.buffers.length; i++) {
          var b = st.buffers[i];
          abortOpfsMseWriter(b, false);
          b.chunks = [];
          b.hashes.clear();
          b.totalBytes = 0;
          b.capturedRanges = [];
          b.skipNextUpdateEnd = false;
        }
      }
      log("stopped on-demand MSE recording and freed buffers");
    },
    buildBlobs: function (video) {
      var msState = findMsStateForVideo(video);
      if (!msState) return null;
      var readyState = "";
      try {
        readyState = String(msState.mediaSource.readyState || "");
      } catch (e) {}

      var activeBuffers = msState.buffers.filter(function (b) {
        return b.chunks.length > 0;
      });
      if (!activeBuffers.length) return null;

      // Auto-mux split video/mp4 + audio/mp4 (fMP4) into a single playable .mp4
      var videoMp4 = activeBuffers.filter(function (b) {
        return b.kind === "video" && b.mimeType.toLowerCase().indexOf("mp4") !== -1;
      });
      var audioMp4 = activeBuffers.filter(function (b) {
        return b.kind === "audio" && b.mimeType.toLowerCase().indexOf("mp4") !== -1;
      });
      if (videoMp4.length === 1 && audioMp4.length === 1 && activeBuffers.length === 2) {
        var muxedBlob = muxFmp4Tracks(getOrderedBytes(videoMp4[0]), getOrderedBytes(audioMp4[0]));
        if (muxedBlob && muxedBlob.size > 0) {
          log("muxed fMP4 video + audio into single .mp4:", muxedBlob.size, "bytes");
          return {
            tracks: [
              {
                kind: "video",
                mimeType: "video/mp4",
                ext: "mp4",
                blob: muxedBlob,
                totalBytes: muxedBlob.size
              }
            ],
            readyState: readyState
          };
        }
      }

      var tracks = [];
      for (var i = 0; i < activeBuffers.length; i++) {
        var t = buildTrackBlob(activeBuffers[i]);
        if (t && t.totalBytes > 0) {
          tracks.push(t);
        }
      }
      if (!tracks.length) return null;
      return { tracks: tracks, readyState: readyState };
    },
    buildBlobsAsync: function (video) {
      var msState = findMsStateForVideo(video);
      if (!msState) return Promise.resolve(null);
      var readyState = "";
      try {
        readyState = String(msState.mediaSource.readyState || "");
      } catch (e) {}

      var hasOpfs = msState.buffers.some(function (b) {
        return b.opfs && !b.opfs.failed;
      });
      if (!hasOpfs) {
        return Promise.resolve(window.__vscCapture.buildBlobs(video));
      }

      msState.recording = false;
      var activeBuffers = msState.buffers.filter(function (b) {
        return b.totalBytes > 0;
      });
      if (!activeBuffers.length) return Promise.resolve(null);

      return Promise.all(
        activeBuffers.map(function (b) {
          return finalizeOpfsMseWriter(b).then(function (opfsRes) {
            return { sbState: b, opfsRes: opfsRes };
          });
        })
      ).then(function (results) {
        var valid = results.filter(function (r) {
          return r.opfsRes && r.opfsRes.file && r.opfsRes.file.size > 0;
        });
        if (!valid.length) {
          return window.__vscCapture.buildBlobs(video);
        }

        // Stream-mux dual MP4 OPFS tracks into one single OPFS .mp4
        var vMp4 = valid.filter(function (r) {
          return (
            r.sbState.kind === "video" &&
            r.sbState.mimeType.toLowerCase().indexOf("mp4") !== -1
          );
        });
        var aMp4 = valid.filter(function (r) {
          return (
            r.sbState.kind === "audio" &&
            r.sbState.mimeType.toLowerCase().indexOf("mp4") !== -1
          );
        });
        if (vMp4.length === 1 && aMp4.length === 1 && valid.length === 2) {
          return muxFmp4FilesToOpfs(vMp4[0].opfsRes.file, aMp4[0].opfsRes.file).then(function (muxed) {
            if (muxed && muxed.file && muxed.file.size > 0) {
              // Immediately delete intermediate video/audio OPFS files
              removeOpfsFile(vMp4[0].opfsRes.name);
              removeOpfsFile(aMp4[0].opfsRes.name);
              scheduleRemoveOpfsFile(muxed.name, 180000);
              return {
                tracks: [
                  {
                    kind: "video",
                    mimeType: "video/mp4",
                    ext: "mp4",
                    blob: muxed.file,
                    totalBytes: muxed.file.size,
                    opfsName: muxed.name
                  }
                ],
                readyState: readyState
              };
            }
            // Fallback to separate OPFS files
            var sepTracks = valid.map(function (r) {
              scheduleRemoveOpfsFile(r.opfsRes.name, 180000);
              return {
                kind: r.sbState.kind,
                mimeType: r.sbState.mimeType,
                ext: mimeToExt(r.sbState.mimeType, null),
                blob: r.opfsRes.file,
                totalBytes: r.opfsRes.file.size,
                opfsName: r.opfsRes.name
              };
            });
            return { tracks: sepTracks, readyState: readyState };
          });
        }

        var tracks = valid.map(function (r) {
          scheduleRemoveOpfsFile(r.opfsRes.name, 180000);
          return {
            kind: r.sbState.kind,
            mimeType: r.sbState.mimeType,
            ext: mimeToExt(r.sbState.mimeType, null),
            blob: r.opfsRes.file,
            totalBytes: r.opfsRes.file.size,
            opfsName: r.opfsRes.name
          };
        });
        return { tracks: tracks, readyState: readyState };
      });
    },
    boostBuffer: function (targetSec) {
      var sec = isFinite(targetSec) && targetSec > 0 ? Math.ceil(targetSec) : 3600;
      state.boostTargetSec = Math.max(sec, 600);
      patchAll();
      players.forEach(applyOne);
    },
    restoreBuffer: function () {
      state.boostTargetSec = 0;
      players.forEach(applyOne);
    },
    getDashRangeUrls: function () {
      var combined = new Map();
      rangeMediaUrls.forEach(function (val, key) {
        combined.set(key, val);
      });
      // Supplement with PerformanceResourceTiming so players like Bilibili core.js
      // are always detected even if XHR/fetch hooks missed a request.
      try {
        var perf = waive(pageWin.performance) || window.performance;
        if (perf && typeof perf.getEntriesByType === "function") {
          var entries = perf.getEntriesByType("resource") || [];
          var now = Date.now();
          for (var i = entries.length - 1; i >= 0; i--) {
            var name = String(entries[i].name || "");
            if (
              name.indexOf("http") === 0 &&
              /\.(m4s|mp4|m4a|m4v)(\?|$)/i.test(name) &&
              !combined.has(name)
            ) {
              combined.set(name, {
                url: name,
                totalSize: 0,
                contentType: "",
                lastSeenAt: now - (entries.length - 1 - i)
              });
              if (combined.size >= 30) break;
            }
          }
        }
      } catch (e) {}
      var list = Array.from(combined.values());
      list.sort(function (a, b) {
        return b.lastSeenAt - a.lastSeenAt;
      });
      return list;
    },
    getHlsPlaylists: function () {
      var combined = new Map();
      hlsPlaylists.forEach(function (val, key) {
        combined.set(key, val);
      });
      try {
        var perf = waive(pageWin.performance) || window.performance;
        if (perf && typeof perf.getEntriesByType === "function") {
          var entries = perf.getEntriesByType("resource") || [];
          var now = Date.now();
          for (var i = entries.length - 1; i >= 0; i--) {
            var name = String(entries[i].name || "");
            if (
              name.indexOf("http") === 0 &&
              /\.m3u8(\?|$)/i.test(name) &&
              !combined.has(name)
            ) {
              combined.set(name, {
                url: name,
                text: null,
                isMedia: false,
                lastSeenAt: now - (entries.length - 1 - i)
              });
              if (combined.size >= 20) break;
            }
          }
        }
      } catch (e) {}
      var list = Array.from(combined.values());
      // Prefer media playlists (containing #EXTINF) first, then newest
      list.sort(function (a, b) {
        if (Boolean(a.isMedia) !== Boolean(b.isMedia)) {
          return a.isMedia ? -1 : 1;
        }
        return b.lastSeenAt - a.lastSeenAt;
      });
      return list;
    },
    opfs: {
      isEnabled: function () {
        return Boolean(state.opfsEnabled);
      },
      createTempFile: createOpfsTempFile,
      write: opfsWrite,
      removeFile: removeOpfsFile,
      scheduleRemove: scheduleRemoveOpfsFile,
      muxFmp4FilesToOpfs: muxFmp4FilesToOpfs
    },
    copyBytes: copyBytes,
    detectMp4TrackKind: detectMp4TrackKind,
    muxFmp4Chunks: muxFmp4Tracks,
    mimeToExt: mimeToExt
  };

  // --- Passive DASH/Range media URL observer ---------------------------------

  var rangeMediaUrls = new Map(); // url -> { url, totalSize, contentType, lastSeenAt }
  var hlsPlaylists = new Map(); // url -> { url, text, isMedia, lastSeenAt }
  var xhrMetaMap = new WeakMap();

  function recordHlsPlaylist(url, text) {
    try {
      var absUrl = new URL(url, location.href).href;
      var trimmed = typeof text === "string" ? text.trim() : null;
      var isMedia = Boolean(trimmed && trimmed.indexOf("#EXTINF") !== -1);
      var prev = hlsPlaylists.get(absUrl);
      hlsPlaylists.set(absUrl, {
        url: absUrl,
        text: trimmed || (prev ? prev.text : null),
        isMedia: isMedia || (prev ? prev.isMedia : false),
        lastSeenAt: Date.now()
      });
      if (hlsPlaylists.size > 20) {
        var oldestKey = hlsPlaylists.keys().next().value;
        hlsPlaylists.delete(oldestKey);
      }
      log("tracked HLS playlist:", absUrl, "isMedia=", isMedia);
    } catch (e) {}
  }

  function parseContentRangeTotal(headerVal) {
    if (!headerVal) return 0;
    var m = String(headerVal).match(/bytes\s+\d+-\d+\/(\d+)/i);
    return m ? Number(m[1]) || 0 : 0;
  }

  function isLikelyRangeMediaUrl(url, contentType, totalSize) {
    if (!url || url.indexOf("http") !== 0) return false;
    var ct = String(contentType || "").toLowerCase();
    if (ct.indexOf("video/") === 0 || ct.indexOf("audio/") === 0) return true;
    if (/\.(m4s|mp4|m4a|m4v|webm)(\?|$)/i.test(url)) return true;
    if (totalSize >= 256 * 1024 && (ct === "" || ct.indexOf("octet-stream") !== -1)) {
      return true;
    }
    return false;
  }

  function recordRangeMedia(url, contentType, totalSize) {
    try {
      var absUrl = new URL(url, location.href).href;
      if (!isLikelyRangeMediaUrl(absUrl, contentType, totalSize)) return;
      var prev = rangeMediaUrls.get(absUrl);
      rangeMediaUrls.set(absUrl, {
        url: absUrl,
        totalSize: Math.max(totalSize || 0, prev ? prev.totalSize : 0),
        contentType: contentType || (prev ? prev.contentType : ""),
        lastSeenAt: Date.now()
      });
      if (rangeMediaUrls.size > 30) {
        var oldestKey = rangeMediaUrls.keys().next().value;
        rangeMediaUrls.delete(oldestKey);
      }
      log("tracked Range media URL:", absUrl, "totalSize=", totalSize);
    } catch (e) {}
  }

  function hasRangeHeader(headers) {
    if (!headers) return false;
    try {
      if (typeof headers.has === "function") {
        return Boolean(headers.has("range") || headers.has("Range"));
      }
      if (Array.isArray(headers)) {
        return headers.some(function (pair) {
          return pair && String(pair[0]).toLowerCase() === "range";
        });
      }
      var keys = Object.keys(headers);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === "range") return true;
      }
    } catch (e) {}
    return false;
  }

  function detectMp4TrackKind(bytes) {
    if (!bytes || bytes.length < 16) return "unknown";
    var found = "unknown";
    iterateBoxes(bytes, 0, bytes.length, function (type, start, bodyStart, end) {
      if (type === "moov") {
        iterateBoxes(bytes, bodyStart, end, function (cType, cStart, cBody, cEnd) {
          if (cType === "trak") {
            iterateBoxes(bytes, cBody, cEnd, function (tType, tStart, tBody, tEnd) {
              if (tType === "mdia") {
                iterateBoxes(bytes, tBody, tEnd, function (mType, mStart, mBody, mEnd) {
                  if (mType === "hdlr" && mBody + 12 <= mEnd) {
                    var h = readBoxType(bytes, mBody + 8);
                    if (h === "vide") found = "video";
                    else if (h === "soun" && found !== "video") found = "audio";
                  }
                });
              }
            });
          }
        });
      }
    });
    return found;
  }

  function patchRangeObservers() {
    // 1. Observe XMLHttpRequest Range requests (read-only)
    try {
      var XHR = waive(pageWin.XMLHttpRequest);
      if (XHR && XHR.prototype) {
        var xProto = waive(XHR.prototype);
        if (typeof xProto.open === "function" && !waive(xProto.open)[MARK]) {
          var origOpen = xProto.open;
          var wrappedOpen = exportFunction(function (method, url) {
            var self = waive(this);
            try {
              xhrMetaMap.set(self, {
                method: String(method || "GET").toUpperCase(),
                url: String(url || ""),
                hasRange: false
              });
            } catch (e) {}
            return callPage(origOpen, self, arguments);
          }, window);
          setMark(waive(wrappedOpen));
          xProto.open = wrappedOpen;
        }

        if (typeof xProto.setRequestHeader === "function" && !waive(xProto.setRequestHeader)[MARK]) {
          var origSetHeader = xProto.setRequestHeader;
          var wrappedSetHeader = exportFunction(function (name, value) {
            var self = waive(this);
            try {
              if (String(name || "").toLowerCase() === "range") {
                var meta = xhrMetaMap.get(self);
                if (meta) meta.hasRange = true;
              }
            } catch (e) {}
            return callPage(origSetHeader, self, arguments);
          }, window);
          setMark(waive(wrappedSetHeader));
          xProto.setRequestHeader = wrappedSetHeader;
        }

        if (typeof xProto.send === "function" && !waive(xProto.send)[MARK]) {
          var origSend = xProto.send;
          var wrappedSend = exportFunction(function () {
            var self = waive(this);
            try {
              var meta = xhrMetaMap.get(self);
              if (meta && meta.url && meta.method === "GET" && typeof self.addEventListener === "function") {
                self.addEventListener(
                  "load",
                  exportFunction(function () {
                    try {
                      if (self.status !== 200 && self.status !== 206) return;
                      var finalUrl = self.responseURL || meta.url;
                      var ct = self.getResponseHeader("content-type") || "";
                      if (meta.hasRange) {
                        var cr = self.getResponseHeader("content-range");
                        var total = parseContentRangeTotal(cr);
                        recordRangeMedia(finalUrl, ct, total);
                      }
                      var rt = self.responseType || "";
                      var isM3u8Hint =
                        /\.m3u8(\?|$)/i.test(finalUrl) ||
                        ct.toLowerCase().indexOf("mpegurl") !== -1;
                      if (rt === "" || rt === "text") {
                        var txt = self.responseText;
                        if (
                          typeof txt === "string" &&
                          txt.length > 0 &&
                          txt.length < 2 * 1024 * 1024 &&
                          txt.trimStart().indexOf("#EXTM3U") === 0
                        ) {
                          recordHlsPlaylist(finalUrl, txt);
                        } else if (isM3u8Hint) {
                          recordHlsPlaylist(finalUrl, null);
                        }
                      } else if (isM3u8Hint) {
                        recordHlsPlaylist(finalUrl, null);
                      }
                    } catch (e) {}
                  }, window),
                  cloneInto({ once: true }, window)
                );
              }
            } catch (e) {}
            return callPage(origSend, self, arguments);
          }, window);
          setMark(waive(wrappedSend));
          xProto.send = wrappedSend;
        }
      }
    } catch (e) {
      log("could not patch XHR observer", e);
    }

    // 2. Observe fetch() Range requests (read-only, returns original promise untouched)
    try {
      if (typeof pageWin.fetch === "function" && !waive(pageWin.fetch)[MARK]) {
        var origFetch = pageWin.fetch;
        var wrappedFetch = exportFunction(function (input, init) {
          var reqUrl = "";
          var isRange = false;
          try {
            if (typeof input === "string") {
              reqUrl = input;
            } else if (input && typeof waive(input).url === "string") {
              reqUrl = waive(input).url;
              isRange = hasRangeHeader(waive(input).headers);
            }
            if (!isRange && init) {
              isRange = hasRangeHeader(waive(init).headers);
            }
          } catch (e) {}

          var promise = callPage(origFetch, waive(this), arguments);
          var mayBeM3u8 = reqUrl && /\.m3u8(\?|$)/i.test(reqUrl);
          if ((isRange || mayBeM3u8) && reqUrl && promise && typeof promise.then === "function") {
            try {
              waive(promise).then(
                exportFunction(function (resp) {
                  try {
                    var r = waive(resp);
                    if (r && (r.status === 206 || r.status === 200) && r.headers) {
                      var finalUrl = r.url || reqUrl;
                      var ct = r.headers.get("content-type") || "";
                      if (isRange) {
                        var cr = r.headers.get("content-range");
                        var total = parseContentRangeTotal(cr);
                        recordRangeMedia(finalUrl, ct, total);
                      }
                      if (mayBeM3u8 || ct.toLowerCase().indexOf("mpegurl") !== -1) {
                        recordHlsPlaylist(finalUrl, null);
                      }
                    }
                  } catch (e) {}
                }, window),
                exportFunction(function () {}, window)
              );
            } catch (e) {}
          }
          return promise;
        }, window);
        setMark(waive(wrappedFetch));
        pageWin.fetch = wrappedFetch;
      }
    } catch (e) {
      log("could not patch fetch observer", e);
    }
  }

  patchMse();
  patchRangeObservers();
  patchAll();
  loadSettings();
  setTimeout(cleanupStaleOpfsFiles, 5000);

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== "sync") return;
    if (
      changes.videoCacheTime ||
      changes.enabled ||
      changes.blacklist ||
      changes.debugLogging ||
      changes.opfsDownload
    ) {
      loadSettings();
    }
  });

  // Patch streaming libraries as soon as their <script> finishes loading
  // without defining empty properties on window (which breaks loaders that
  // check `"Hls" in window` before injecting hls.js).
  document.addEventListener(
    "load",
    function (e) {
      if (e && e.target && e.target.tagName === "SCRIPT") {
        patchAll();
      }
    },
    true
  );
  document.addEventListener("loadstart", patchAll, true);
  document.addEventListener("DOMContentLoaded", patchAll);
  window.addEventListener("load", patchAll);
})();
