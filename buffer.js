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
    blacklist: "",
    debugLogging: false
  };

  var state = { loaded: false, active: false, targetSec: 0, boostTargetSec: 0, debug: false };
  var players = []; // { inst, adapter, orig }
  var MAX_CAPTURE_BYTES = 1536 * 1024 * 1024; // 1.5 GB safety cap per MediaSource
  var msMap = new WeakMap(); // MediaSource -> msState
  var sbMap = new WeakMap(); // SourceBuffer -> sbState
  var blobUrlMap = new Map(); // blobUrl -> msState
  var recentMsStates = []; // fallback list of recent msStates with data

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

  // Catch libraries the moment the page assigns them (window.Hls = ...), before
  // any player is created. Getter/setter are exported so the page can call them.
  function trapGlobal(name) {
    if (Object.getOwnPropertyDescriptor(pageWin, name)) return;
    var value;
    try {
      Object.defineProperty(pageWin, name, {
        configurable: true,
        enumerable: true,
        get: exportFunction(function () {
          return value;
        }, window),
        set: exportFunction(function (v) {
          value = v;
          patchGlobal(name);
          // Namespaces like `shaka` may be filled in after assignment.
          setTimeout(function () {
            patchGlobal(name);
          }, 0);
        }, window)
      });
    } catch (e) {
      log("could not trap", name, e);
    }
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
              chunks: [],
              hashes: new Set(),
              totalBytes: 0,
              capturedRanges: [],
              seq: 0
            };
            sbMap.set(sbWaived, sbState);
            msState.buffers.push(sbState);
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
              if (sbState && sbState.msState.totalBytes < MAX_CAPTURE_BYTES) {
                var bytes = copyBytes(data);
                if (bytes && bytes.length > 0) {
                  var fp = fingerprintBytes(bytes);
                  if (!sbState.hashes.has(fp)) {
                    sbState.hashes.add(fp);
                    var isMp4 = sbState.mimeType.toLowerCase().indexOf("mp4") !== -1;
                    var mp4Info = isMp4 ? inspectMp4Chunk(bytes) : null;
                    sbState.chunks.push({
                      bytes: bytes,
                      seq: sbState.seq++,
                      isInit: mp4Info ? mp4Info.isInit : false,
                      tfdt: mp4Info ? mp4Info.tfdt : null
                    });
                    sbState.totalBytes += bytes.length;
                    sbState.msState.totalBytes += bytes.length;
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
    // Fallback: if video uses a blob: URL and only one MediaSource has data.
    if (src.indexOf("blob:") === 0) {
      var withData = recentMsStates.filter(function (m) {
        return m.totalBytes > 0;
      });
      if (withData.length > 0) {
        return withData[withData.length - 1];
      }
    }
    return null;
  }

  function buildTrackBlob(sbState) {
    var chunks = sbState.chunks;
    if (!chunks.length) return null;
    var isMp4 = sbState.mimeType.toLowerCase().indexOf("mp4") !== -1;
    var orderedBytes = null;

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
        orderedBytes = [];
        for (var k = 0; k < inits.length; k++) orderedBytes.push(inits[k].bytes);
        for (var m = 0; m < sortedMedia.length; m++) orderedBytes.push(sortedMedia[m].bytes);
      }
    }

    if (!orderedBytes) {
      orderedBytes = chunks.map(function (c) {
        return c.bytes;
      });
    }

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

  function getCapturedRangesForMs(msState) {
    // Prefer video buffer ranges; fall back to any buffer with ranges.
    var primary = msState.buffers.filter(function (b) {
      return b.kind === "video" && b.capturedRanges.length > 0;
    });
    var list = primary.length > 0 ? primary : msState.buffers;
    var merged = [];
    for (var i = 0; i < list.length; i++) {
      merged = mergeRanges(merged, list[i].capturedRanges);
    }
    return merged;
  }

  window.__vscCapture = {
    getCaptureInfo: function (video) {
      var msState = findMsStateForVideo(video);
      if (!msState) {
        return { hasCapture: false, readyState: "", totalBytes: 0, capturedRanges: [], trackCount: 0 };
      }
      var readyState = "";
      try {
        readyState = String(msState.mediaSource.readyState || "");
      } catch (e) {}
      var activeBuffers = msState.buffers.filter(function (b) {
        return b.chunks.length > 0;
      });
      return {
        hasCapture: activeBuffers.length > 0,
        readyState: readyState,
        totalBytes: msState.totalBytes,
        capturedRanges: getCapturedRangesForMs(msState),
        trackCount: activeBuffers.length
      };
    },
    buildBlobs: function (video) {
      var msState = findMsStateForVideo(video);
      if (!msState) return null;
      var tracks = [];
      for (var i = 0; i < msState.buffers.length; i++) {
        var t = buildTrackBlob(msState.buffers[i]);
        if (t && t.totalBytes > 0) {
          tracks.push(t);
        }
      }
      if (!tracks.length) return null;
      var readyState = "";
      try {
        readyState = String(msState.mediaSource.readyState || "");
      } catch (e) {}
      return { tracks: tracks, readyState: readyState };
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
    mimeToExt: mimeToExt
  };

  patchMse();
  Object.keys(LIBS).forEach(trapGlobal);
  patchAll();
  loadSettings();

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area !== "sync") return;
    if (changes.videoCacheTime || changes.enabled || changes.blacklist || changes.debugLogging) {
      loadSettings();
    }
  });

  // Fallback for libraries our setter trap missed (e.g. a top-level
  // `function videojs(){}` declaration replaces the accessor).
  document.addEventListener("loadstart", patchAll, true);
  document.addEventListener("DOMContentLoaded", patchAll);
  window.addEventListener("load", patchAll);
})();
