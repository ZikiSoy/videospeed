var regStrip = /^[\r\t\f\v ]+|[\r\t\f\v ]+$/gm;
var vscFrameId = Math.random().toString(36).substring(2) + Date.now().toString(36);
var vscHandledCommands = new Set();

function recordHandledCommand(commandId) {
  if (!commandId) return;
  vscHandledCommands.add(commandId);
  if (vscHandledCommands.size > 100) {
    var first = vscHandledCommands.values().next().value;
    vscHandledCommands.delete(first);
  }
}

function debugConsole(message, details) {
  if (typeof tc === "undefined" || !tc.settings.debugLogging) {
    return;
  }

  var prefix = "[VideoSpeed Debug] ";
  if (details !== undefined) {
    console.error(prefix + message, details);
  } else {
    console.error(prefix + message);
  }
}

var tc = {
  settings: {
    lastSpeed: 1.0, 
    enabled: true, 
    speeds: {}, 

    displayKeyCode: 86, 
    rememberSpeed: false, 
    forceLastSavedSpeed: false, 
    audioBoolean: false, 
    startHidden: false, 
    debugLogging: false,
    controllerOpacity: 0.3, 
    backgroundDownload: true,
    multiThreadDownload: true,
    downloadThreads: 4,
    opfsDownload: true,
    keyBindings: [],
    blacklist: `\
      www.instagram.com
      twitter.com
      vine.co
      imgur.com
      teams.microsoft.com
    `.replace(regStrip, ""),
    defaultLogLevel: 4,
    logLevel: 3
  },

  mediaElements: []
};

/* Log levels 
  1  none
  2  error
  3  warning
  4  info
  5  debug
  6  debug high verbosity
*/
function log(message, level) {
  verbosity = tc.settings.logLevel;
  if (typeof level === "undefined") {
    level = tc.settings.defaultLogLevel;
  }
  if (verbosity >= level) {
    if (level === 2) {
      console.log("[VideoSpeed] ERROR:" + message);
    } else if (level === 3) {
      console.log("[VideoSpeed] WARNING:" + message);
    } else if (level === 4) {
      console.log("[VideoSpeed] INFO:" + message);
    } else if (level === 5) {
      console.log("[VideoSpeed] DEBUG:" + message);
    } else if (level === 6) {
      console.log("[VideoSpeed] DEBUG (VERBOSE):" + message);
      console.trace();
    }
  }
}

function getFrameContext() {
  try {
    return window === window.top ? "top" : "iframe";
  } catch (e) {
    return "iframe-cross-origin";
  }
}

function describeMediaElement(v) {
  return [
    v.nodeName,
    "src=" + (v.currentSrc || v.src || "none"),
    "readyState=" + v.readyState,
    "size=" + v.videoWidth + "x" + v.videoHeight,
    "client=" + v.clientWidth + "x" + v.clientHeight,
    "classes=" + (v.className || "none")
  ].join(", ");
}

function getRatioDebugState(v) {
  var computed = window.getComputedStyle(v);
  return [
    "inlineTransform=" + (v.style.transform || "empty"),
    "inlineScale=" + (v.style.scale || "empty"),
    "inlineObjectFit=" + (v.style.objectFit || "empty"),
    "inlineAspectRatio=" + (v.style.aspectRatio || "empty"),
    "computedTransform=" + computed.transform,
    "computedObjectFit=" + computed.objectFit,
    "computedAspectRatio=" + computed.aspectRatio,
    "client=" + v.clientWidth + "x" + v.clientHeight,
    "natural=" + v.videoWidth + "x" + v.videoHeight
  ].join(", ");
}

chrome.storage.sync.get(tc.settings, function (storage) {
  tc.settings.keyBindings = storage.keyBindings; 
  if (storage.keyBindings.length == 0) {
    
    tc.settings.keyBindings.push({
      action: "slower",
      key: Number(storage.slowerKeyCode) || 83,
      value: Number(storage.speedStep) || 0.1,
      force: false,
      predefined: true
    }); 
    tc.settings.keyBindings.push({
      action: "faster",
      key: Number(storage.fasterKeyCode) || 68,
      value: Number(storage.speedStep) || 0.1,
      force: false,
      predefined: true
    }); 
    tc.settings.keyBindings.push({
      action: "rewind",
      key: Number(storage.rewindKeyCode) || 90,
      value: Number(storage.rewindTime) || 10,
      force: false,
      predefined: true
    }); 
    tc.settings.keyBindings.push({
      action: "advance",
      key: Number(storage.advanceKeyCode) || 88,
      value: Number(storage.advanceTime) || 10,
      force: false,
      predefined: true
    }); 
    tc.settings.keyBindings.push({
      action: "reset",
      key: Number(storage.resetKeyCode) || 82,
      value: 1.0,
      force: false,
      predefined: true
    }); 
    tc.settings.keyBindings.push({
      action: "fast",
      key: Number(storage.fastKeyCode) || 71,
      value: Number(storage.fastSpeed) || 1.8,
      force: false,
      predefined: true
    }); 
    tc.settings.keyBindings.push({
      action: "resetRatio",
      key: 65,
      value: 0,
      force: false,
      predefined: true
    });
    tc.settings.keyBindings.push({
      action: "pause",
      key: 75,
      value: 0,
      force: false,
      predefined: true
    });
    tc.settings.version = "0.5.3";

    chrome.storage.sync.set({
      keyBindings: tc.settings.keyBindings,
      version: tc.settings.version,
      displayKeyCode: tc.settings.displayKeyCode,
      rememberSpeed: tc.settings.rememberSpeed,
      forceLastSavedSpeed: tc.settings.forceLastSavedSpeed,
      audioBoolean: tc.settings.audioBoolean,
      startHidden: tc.settings.startHidden,
      debugLogging: tc.settings.debugLogging,
      enabled: tc.settings.enabled,
      controllerOpacity: tc.settings.controllerOpacity,
      backgroundDownload: tc.settings.backgroundDownload,
      multiThreadDownload: tc.settings.multiThreadDownload,
      downloadThreads: tc.settings.downloadThreads,
      opfsDownload: tc.settings.opfsDownload,
      blacklist: tc.settings.blacklist.replace(regStrip, "")
    });
  }
  tc.settings.lastSpeed = Number(storage.lastSpeed);
  tc.settings.displayKeyCode = Number(storage.displayKeyCode);
  tc.settings.rememberSpeed = Boolean(storage.rememberSpeed);
  tc.settings.forceLastSavedSpeed = Boolean(storage.forceLastSavedSpeed);
  tc.settings.audioBoolean = Boolean(storage.audioBoolean);
  tc.settings.enabled = Boolean(storage.enabled);
  tc.settings.startHidden = Boolean(storage.startHidden);
  tc.settings.debugLogging = Boolean(storage.debugLogging);
  tc.settings.logLevel = tc.settings.debugLogging ? 5 : 3;
  tc.settings.controllerOpacity = Number(storage.controllerOpacity);
  tc.settings.backgroundDownload =
    storage.backgroundDownload !== undefined ? Boolean(storage.backgroundDownload) : true;
  tc.settings.multiThreadDownload =
    storage.multiThreadDownload !== undefined ? Boolean(storage.multiThreadDownload) : true;
  tc.settings.downloadThreads =
    storage.downloadThreads !== undefined ? Number(storage.downloadThreads) : 4;
  tc.settings.opfsDownload =
    storage.opfsDownload !== undefined ? Boolean(storage.opfsDownload) : true;
  tc.settings.blacklist = String(storage.blacklist);

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "sync") return;
      if (changes.backgroundDownload) {
        tc.settings.backgroundDownload = Boolean(changes.backgroundDownload.newValue);
      }
      if (changes.multiThreadDownload) {
        tc.settings.multiThreadDownload = Boolean(changes.multiThreadDownload.newValue);
      }
      if (changes.downloadThreads) {
        tc.settings.downloadThreads = Number(changes.downloadThreads.newValue) || 4;
      }
      if (changes.opfsDownload) {
        tc.settings.opfsDownload = Boolean(changes.opfsDownload.newValue);
      }
    });
  }

  debugConsole("content script active", {
    href: location.href,
    readyState: document.readyState
  });
  debugConsole("storage loaded", {
    href: location.href,
    keyBindings: storage.keyBindings,
    enabled: storage.enabled
  });

  if (
    tc.settings.keyBindings.filter((x) => x.action == "display").length == 0
  ) {
    tc.settings.keyBindings.push({
      action: "display",
      key: Number(storage.displayKeyCode) || 86,
      value: 0,
      force: false,
      predefined: true
    }); 
  }

  if (
    tc.settings.keyBindings.filter((x) => x.action == "resetRatio").length == 0
  ) {
    tc.settings.keyBindings.push({
      action: "resetRatio",
      key: 65,
      value: 0,
      force: false,
      predefined: true
    });
  }

  if (
    tc.settings.keyBindings.filter((x) => x.action == "pause").length == 0
  ) {
    tc.settings.keyBindings.push({
      action: "pause",
      key: 75,
      value: 0,
      force: false,
      predefined: true
    });
  }

  log(
    "Loaded settings on " + location.hostname + " in " + getFrameContext() +
      ": enabled=" + tc.settings.enabled +
      ", bindings=" + JSON.stringify(tc.settings.keyBindings),
    5
  );

  initializeWhenReady(document);
});

function getKeyBindings(action, what = "value") {
  try {
    return tc.settings.keyBindings.find((item) => item.action === action)[what];
  } catch (e) {
    return false;
  }
}

function setKeyBindings(action, value) {
  tc.settings.keyBindings.find((item) => item.action === action)[
    "value"
  ] = value;
}

function defineVideoController() {
  tc.videoController = function (target, parent) {
    if (target.vsc) {
      return target.vsc;
    }

    if (!tc.mediaElements.includes(target)) {
      tc.mediaElements.push(target);
    }

    this.video = target;
    this.parent = target.parentElement || parent;
    storedSpeed = tc.settings.speeds[target.currentSrc];
    if (!tc.settings.rememberSpeed) {
      if (!storedSpeed) {
        log(
          "Overwriting stored speed to 1.0 due to rememberSpeed being disabled",
          5
        );
        storedSpeed = 1.0;
      }
      setKeyBindings("reset", getKeyBindings("fast")); 
    } else {
      log("Recalling stored speed due to rememberSpeed being enabled", 5);
      storedSpeed = tc.settings.lastSpeed;
    }

    log("Explicitly setting playbackRate to: " + storedSpeed, 5);
    target.playbackRate = storedSpeed;

    this.div = this.initializeControls();

    var mediaEventAction = function (event) {
      storedSpeed = tc.settings.speeds[event.target.currentSrc];
      if (!tc.settings.rememberSpeed) {
        if (!storedSpeed) {
          log("Overwriting stored speed to 1.0", 4);
          storedSpeed = 1.0;
        }
        
        log("Setting reset keybinding to fast", 5);
        setKeyBindings("reset", getKeyBindings("fast")); 
      } else {
        log(
          "Storing lastSpeed into tc.settings.speeds",
          5
        );
        storedSpeed = tc.settings.lastSpeed;
      }
      
      log("Explicitly setting playbackRate to: " + storedSpeed, 4);
      setSpeed(event.target, storedSpeed);
    };

    var syncSourceClass = () => {
      if (!this.div) return;
      if (!target.src && !target.currentSrc && target.readyState === 0) {
        this.div.classList.add("vsc-nosource");
      } else {
        this.div.classList.remove("vsc-nosource");
      }
    };
    this.handleSourceSync = syncSourceClass;

    target.addEventListener(
      "play",
      (this.handlePlay = function (event) {
        syncSourceClass();
        mediaEventAction.call(this, event);
      }.bind(this))
    );

    target.addEventListener(
      "seeked",
      (this.handleSeek = mediaEventAction.bind(this))
    );

    target.addEventListener("loadstart", this.handleSourceSync);
    target.addEventListener("loadedmetadata", this.handleSourceSync);
    target.addEventListener("canplay", this.handleSourceSync);

    var observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        if (
          mutation.type === "attributes" &&
          (mutation.attributeName === "src" ||
            mutation.attributeName === "currentSrc")
        ) {
          log("mutation of A/V element", 5);
          syncSourceClass();
        }
      });
    });
    observer.observe(target, {
      attributeFilter: ["src", "currentSrc"]
    });
  };

  tc.videoController.prototype.remove = function () {
    if (this.downloadJob && typeof this.downloadJob.cancel === "function") {
      this.downloadJob.cancel(false);
    }
    this.div.remove();
    this.video.removeEventListener("play", this.handlePlay);
    this.video.removeEventListener("seeked", this.handleSeek);
    if (this.handleSourceSync) {
      this.video.removeEventListener("loadstart", this.handleSourceSync);
      this.video.removeEventListener("loadedmetadata", this.handleSourceSync);
      this.video.removeEventListener("canplay", this.handleSourceSync);
    }
    delete this.video.vsc;
    let idx = tc.mediaElements.indexOf(this.video);
    if (idx != -1) {
      tc.mediaElements.splice(idx, 1);
    }
  };

  tc.videoController.prototype.initializeControls = function () {
    log("initializeControls Begin", 5);
    const document = this.video.ownerDocument;
    const speed = this.video.playbackRate.toFixed(2);
    var top = Math.max(this.video.offsetTop, 0) + "px",
      left = Math.max(this.video.offsetLeft, 0) + "px";

    log("Speed variable set to: " + speed, 5);

    var wrapper = document.createElement("div");
    wrapper.classList.add("vsc-controller");

    if (!this.video.src && !this.video.currentSrc) {
      wrapper.classList.add("vsc-nosource");
    }

    if (tc.settings.startHidden) {
      wrapper.classList.add("vsc-hidden");
    }

    var shadow = wrapper.attachShadow({ mode: "open" });
    var style = document.createElement("style");
    style.textContent = '@import "' + chrome.runtime.getURL("shadow.css") + '";';
    shadow.appendChild(style);

    var controller = document.createElement("div");
    controller.id = "controller";
    controller.style.top = top;
    controller.style.left = left;
    controller.style.opacity = tc.settings.controllerOpacity;

    var draggable = document.createElement("span");
    draggable.dataset.action = "drag";
    draggable.classList.add("draggable");
    draggable.textContent = speed;
    controller.appendChild(draggable);

    var controls = document.createElement("span");
    controls.id = "controls";

    [
      { action: "rewind", className: "rw", label: "«" },
      { action: "slower", label: "−" },
      { action: "faster", label: "+" },
      { action: "advance", className: "rw", label: "»" },
      {
        action: "download",
        className: "downloadButton",
        label: "↓",
        title: "Download buffered video (accelerates buffering if incomplete)"
      },
      { action: "display", className: "hideButton", label: "×" }
    ].forEach(function (control) {
      var button = document.createElement("button");
      button.dataset.action = control.action;
      button.textContent = control.label;
      if (control.className) {
        button.classList.add(control.className);
      }
      if (control.title) {
        button.title = control.title;
      }
      controls.appendChild(button);
    });

    controller.appendChild(controls);
    shadow.appendChild(controller);
    var draggableEl = shadow.querySelector(".draggable");
    draggableEl.addEventListener(
      "mousedown",
      (e) => {
        runAction(e.target.dataset["action"], false, e);
        e.stopPropagation();
      },
      true
    );

    // Touch support (Firefox for Android): tap speed badge to toggle controls, drag to reposition
    var touchState = null;
    draggableEl.addEventListener(
      "touchstart",
      function (e) {
        if (!e.touches || e.touches.length !== 1) return;
        var touch = e.touches[0];
        touchState = {
          startX: touch.clientX,
          startY: touch.clientY,
          origLeft: parseFloat(controller.style.left) || 0,
          origTop: parseFloat(controller.style.top) || 0,
          moved: false
        };
        e.stopPropagation();
      },
      { passive: true }
    );
    draggableEl.addEventListener(
      "touchmove",
      function (e) {
        if (!touchState || !e.touches || e.touches.length !== 1) return;
        var touch = e.touches[0];
        var dx = touch.clientX - touchState.startX;
        var dy = touch.clientY - touchState.startY;
        if (!touchState.moved && Math.abs(dx) + Math.abs(dy) > 8) {
          touchState.moved = true;
          controller.classList.add("dragging");
        }
        if (touchState.moved) {
          controller.style.left = Math.max(0, touchState.origLeft + dx) + "px";
          controller.style.top = Math.max(0, touchState.origTop + dy) + "px";
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { passive: false }
    );
    draggableEl.addEventListener(
      "touchend",
      function (e) {
        if (!touchState) return;
        var wasMoved = touchState.moved;
        touchState = null;
        controller.classList.remove("dragging");
        if (!wasMoved) {
          controller.classList.toggle("vsc-touch-open");
          e.preventDefault();
        }
        e.stopPropagation();
      },
      { passive: false }
    );

    shadow.querySelectorAll("button").forEach(function (button) {
      button.addEventListener(
        "click",
        (e) => {
          runAction(
            e.target.dataset["action"],
            getKeyBindings(e.target.dataset["action"]),
            e
          );
          e.stopPropagation();
        },
        true
      );
    });

    shadow
      .querySelector("#controller")
      .addEventListener("click", (e) => e.stopPropagation(), false);
    shadow
      .querySelector("#controller")
      .addEventListener("mousedown", (e) => e.stopPropagation(), false);

    this.speedIndicator = shadow.querySelector("span");
    this.downloadButton = shadow.querySelector("button.downloadButton");
    this.shadowController = controller;
    var fragment = document.createDocumentFragment();
    fragment.appendChild(wrapper);

    switch (true) {
      case location.hostname == "www.amazon.com":
      case location.hostname == "www.reddit.com":
      case /hbogo\./.test(location.hostname):
        this.parent.parentElement.insertBefore(fragment, this.parent);
        break;
      case location.hostname == "www.facebook.com":
        let p = this.parent.parentElement.parentElement.parentElement
          .parentElement.parentElement.parentElement.parentElement;
        p.insertBefore(fragment, p.firstChild);
        break;
      case location.hostname == "tv.apple.com":
        this.parent.getRootNode().querySelector(".scrim").prepend(fragment);
        break;
      default:
        var playerRoot =
          this.parent && typeof this.parent.closest === "function"
            ? this.parent.closest(".mgp_container")
            : null;
        if (playerRoot) {
          playerRoot.insertBefore(fragment, playerRoot.firstChild);
        } else {
          this.parent.insertBefore(fragment, this.parent.firstChild);
        }
    }
    var hostParent = wrapper.parentElement;
    if (hostParent) {
      try {
        var pcs = window.getComputedStyle(hostParent);
        if (
          pcs &&
          pcs.position !== "static" &&
          (parseFloat(pcs.paddingTop) > 40 || hostParent.classList.contains("video-js"))
        ) {
          wrapper.classList.add("vsc-abs");
        }
      } catch (e) {}
    }

    return wrapper;
  };
}

function escapeStringRegExp(str) {
  matchOperatorsRe = /[|\\{}()[\]^$+*?.]/g;
  return str.replace(matchOperatorsRe, "\\$&");
}

function isBlacklisted() {
  blacklisted = false;
  tc.settings.blacklist.split("\n").forEach((match) => {
    match = match.replace(regStrip, "");
    if (match.length == 0) {
      return;
    }

    if (match.startsWith("/")) {
      try {
        var regexp = new RegExp(match);
      } catch (err) {
        return;
      }
    } else {
      var regexp = new RegExp(escapeStringRegExp(match));
    }

    if (regexp.test(location.href)) {
      blacklisted = true;
      return;
    }
  });
  return blacklisted;
}

var coolDown = false;
function refreshCoolDown() {
  log("Begin refreshCoolDown", 5);
  if (coolDown) {
    clearTimeout(coolDown);
  }
  coolDown = setTimeout(function () {
    coolDown = false;
  }, 1000);
  log("End refreshCoolDown", 5);
}

function setupListener() {
  function updateSpeedFromEvent(video) {
    if (!video.vsc)
      return;
    var speedIndicator = video.vsc.speedIndicator;
    var src = video.currentSrc;
    var speed = Number(video.playbackRate.toFixed(2));

    log("Playback rate changed to " + speed, 4);

    log("Updating controller with new speed", 5);
    speedIndicator.textContent = speed.toFixed(2);
    tc.settings.speeds[src] = speed;
    log("Storing lastSpeed in settings", 5);
    tc.settings.lastSpeed = speed;
    log("Syncing chrome settings", 5);
    chrome.storage.sync.set({ lastSpeed: speed }, function () {
      log("Speed setting saved: " + speed, 5);
    });
    runAction("blink", null, null);
  }

  document.addEventListener(
    "ratechange",
    function (event) {
      if (coolDown) {
        log("Speed event propagation blocked", 4);
        event.stopImmediatePropagation();
      }
      var video = event.target;

      if (tc.settings.forceLastSavedSpeed) {
        if (event.detail && event.detail.origin === "videoSpeed") {
          video.playbackRate = event.detail.speed;
          updateSpeedFromEvent(video);
        } else {
          video.playbackRate = tc.settings.lastSpeed;
        }
        event.stopImmediatePropagation();
      } else {
        updateSpeedFromEvent(video);
      }
    },
    true
  );
}

function initializeWhenReady(document) {
  log("Begin initializeWhenReady", 5);
  if (isBlacklisted()) {
    return;
  }
  var win = document ? (document.defaultView || window) : window;
  win.addEventListener('load', () => {
    initializeNow(document || window.document);
  });
  if (document) {
    if (document.readyState === "complete") {
      initializeNow(document);
    } else {
      document.onreadystatechange = () => {
        if (document.readyState === "complete") {
          initializeNow(document);
        }
      };
    }
  }
  log("End initializeWhenReady", 5);
}
function inIframe() {
  try {
    return window.self !== window.top;
  } catch (e) {
    return true;
  }
}
function getShadow(parent) {
  let result = [];
  function getChild(parent) {
    if (parent.firstElementChild) {
      var child = parent.firstElementChild;
      do {
        result.push(child);
        getChild(child);
        if (child.shadowRoot) {
          result.push(getShadow(child.shadowRoot));
        }
        child = child.nextElementSibling;
      } while (child);
    }
  }
  getChild(parent);
  return result.flat(Infinity);
}

function initializeNow(document) {
  log("Begin initializeNow", 5);
  if (!tc.settings.enabled) return;
  if (!document.body || document.body.classList.contains("vsc-initialized")) {
    return;
  }
  try {
    setupListener();
  } catch {
    
  }

  if (!window.vscMessageListenerAdded) {
    window.addEventListener("message", function(event) {
      if (event.data && event.data.vscTitleRequest) {
        try {
          if (event.source && typeof event.source.postMessage === "function") {
            event.source.postMessage(
              {
                vscTitleResponse: true,
                requestId: event.data.requestId,
                title: extractTitleFromDocument(document, null)
              },
              "*"
            );
          }
        } catch (e) {}
        return;
      }
      if (event.data && event.data.vscCommand) {
        if (event.data.originId && event.data.originId === vscFrameId) {
          log("Ignoring frame command originating from self", 5);
          return;
        }

        if (event.data.commandId && vscHandledCommands.has(event.data.commandId)) {
          log("Ignoring duplicate frame command: " + event.data.commandId, 5);
          return;
        }

        log(
          "Received frame command action=" + event.data.action +
            ", value=" + event.data.value +
            ", mediaElements=" + tc.mediaElements.length +
            ", url=" + location.href +
            ", frame=" + getFrameContext(),
          5
        );
        
        if (event.data.commandId) {
          recordHandledCommand(event.data.commandId);
        }

        if (tc.mediaElements.length) {
          runAction(event.data.action, event.data.value);
        } else {
          log("Frame command ignored because no media elements are registered", 5);
          
          document.querySelectorAll("iframe").forEach(iframe => {
            if (iframe.contentWindow !== event.source) {
              try { iframe.contentWindow.postMessage(event.data, "*"); } catch (e) {}
            }
          });
        }
      }
    });
    window.vscMessageListenerAdded = true;
  }

  document.body.classList.add("vsc-initialized");
  log("initializeNow: initialization added to document body", 5);

  if (document === window.document) {
    defineVideoController();
  } else {
    var link = document.createElement("link");
    link.href = chrome.runtime.getURL("inject.css");
    link.type = "text/css";
    link.rel = "stylesheet";
    document.head.appendChild(link);
  }
  
  var windowTargets = [document.defaultView || window];

  windowTargets.forEach(function (win) {
    try {
      win.addEventListener(
        "keydown",
        function (event) {
          var keyCode = event.keyCode;
          log(
            "Processing keydown event: keyCode=" + keyCode +
              ", target=" + event.target.nodeName +
              ", frame=" + getFrameContext() +
              ", url=" + location.href +
              ", winMatchesTop=" + (win === window.top) +
              ", mediaElements=" + tc.mediaElements.length,
            5
          );

          if (
            !event.getModifierState ||
            event.getModifierState("Alt") ||
            event.getModifierState("Control") ||
            event.getModifierState("Fn") ||
            event.getModifierState("Meta") ||
            event.getModifierState("Hyper") ||
            event.getModifierState("OS")
          ) {
            log("Keydown event ignored due to active modifier: " + keyCode, 5);
            return;
          }

          // Ignore keydown event if typing in a text field
          var isTextEntry = event.target.isContentEditable || event.target.nodeName === "TEXTAREA";
          
          if (event.target.nodeName === "INPUT") {
            // Only ignore text-based inputs, allow range sliders, buttons, etc.
            var textTypes = ["text", "password", "email", "search", "tel", "url", "number"];
            if (textTypes.includes(event.target.type.toLowerCase())) {
              isTextEntry = true;
            }
          }

          if (isTextEntry) {
            log("Keydown event ignored because target is text entry: " + event.target.nodeName, 5);
            return false;
          }

          var item = tc.settings.keyBindings.find((item) => item.key === keyCode);
          if (item) {
            log(
              "Matched key binding: action=" + item.action +
                ", value=" + item.value +
                ", force=" + item.force +
                ", key=" + item.key,
              5
            );
            
            if (tc.mediaElements.length) {
              runAction(item.action, item.value);
            } else {
              log("Matched key binding but no media elements are registered in this frame; broadcasting command", 5);

              var commandId = vscFrameId + "-" + Math.random().toString(36).substring(2) + "-" + Date.now();
              recordHandledCommand(commandId);

              let payload = {
                vscCommand: true,
                action: item.action,
                value: item.value,
                originId: vscFrameId,
                commandId: commandId
              };

              try {
                if (window !== window.top) window.top.postMessage(payload, "*");
              } catch (e) {}

              document.querySelectorAll("iframe").forEach(iframe => {
                try { iframe.contentWindow.postMessage(payload, "*"); } catch (e) {}
              });
            }

            if (item.force === true || item.force === "true") {
              log("Preventing default website key binding for action=" + item.action, 5);
              event.preventDefault();
              event.stopPropagation();
            }
          } else {
            log("No VideoSpeed key binding matched keyCode=" + keyCode, 6);
          }

          return false;
        },
        true
      );
    } catch (err) {
      log("Security block prevented binding to parent window", 5);
    }
  });

  function checkForVideo(node, parent, added) {
    if (!added && document.body.contains(node)) {
      return;
    }
    if (
      node.nodeName === "VIDEO" ||
      (node.nodeName === "AUDIO" && tc.settings.audioBoolean)
    ) {
      if (added) {
        log("Registering media element: " + describeMediaElement(node), 5);
        node.vsc = new tc.videoController(node, parent);
      } else {
        if (node.vsc) {
          log("Removing media element: " + describeMediaElement(node), 5);
          node.vsc.remove();
        }
      }
    } else if (node.children != undefined) {
      for (var i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        checkForVideo(child, child.parentNode || parent, added);
      }
    }
  }

  var observer = new MutationObserver(function (mutations) {
    requestIdleCallback(
      (_) => {
        mutations.forEach(function (mutation) {
          switch (mutation.type) {
            case "childList":
              mutation.addedNodes.forEach(function (node) {
                if (typeof node === "function") return;
                checkForVideo(node, node.parentNode || mutation.target, true);
              });
              mutation.removedNodes.forEach(function (node) {
                if (typeof node === "function") return;
                checkForVideo(node, node.parentNode || mutation.target, false);
              });
              break;
            case "attributes":
              if (
                mutation.target.attributes["aria-hidden"] &&
                mutation.target.attributes["aria-hidden"].value == "false"
              ) {
                var flattenedNodes = getShadow(document.body);
                var node = flattenedNodes.filter(
                  (x) => x.tagName == "VIDEO"
                )[0];
                if (node) {
                  if (node.vsc)
                    node.vsc.remove();
                  checkForVideo(node, node.parentNode || mutation.target, true);
                }
              }
              break;
          }
        });
      },
      { timeout: 1000 }
    );
  });
  observer.observe(document, {
    attributeFilter: ["aria-hidden"],
    childList: true,
    subtree: true
  });

  if (tc.settings.audioBoolean) {
    var mediaTags = document.querySelectorAll("video,audio");
  } else {
    var mediaTags = document.querySelectorAll("video");
  }

  log(
    "Initial media scan found " + mediaTags.length +
      " element(s) on " + location.hostname +
      " in " + getFrameContext(),
    5
  );

  mediaTags.forEach(function (video) {
    log("Registering initial media element: " + describeMediaElement(video), 5);
    video.vsc = new tc.videoController(video);
  });

  var frameTags = document.getElementsByTagName("iframe");
  Array.prototype.forEach.call(frameTags, function (frame) {
    try {
      var childDocument = frame.contentDocument;
    } catch (e) {
      return;
    }
    initializeWhenReady(childDocument);
  });
  log("End initializeNow", 5);
}

function setSpeed(video, speed) {
  log("setSpeed started: " + speed, 5);
  var speedvalue = speed.toFixed(2);
  if (tc.settings.forceLastSavedSpeed) {
    video.dispatchEvent(
      new CustomEvent("ratechange", {
        detail: { origin: "videoSpeed", speed: speedvalue }
      })
    );
  } else {
    video.playbackRate = Number(speedvalue);
  }
  var speedIndicator = video.vsc.speedIndicator;
  speedIndicator.textContent = speedvalue;
  tc.settings.lastSpeed = speed;
  refreshCoolDown();
  log("setSpeed finished: " + speed, 5);
}

function runAction(action, value, e) {
  var mediaTags = tc.mediaElements;
  if (!e && action === "pause") {
    mediaTags = getPauseTargets(mediaTags);
  }
  log(
    "runAction begin: action=" + action +
      ", value=" + value +
      ", mediaElements=" + mediaTags.length +
      ", url=" + location.href +
      ", frame=" + getFrameContext(),
    5
  );

  if (e) {
    var targetController = e.target.getRootNode().host;
    log("runAction scoped to clicked controller", 5);
  }

  mediaTags.forEach(function (v) {
    log("Evaluating media element for action=" + action + ": " + describeMediaElement(v), 5);
    var controller = v.vsc.div;

    if (e && !(targetController == controller)) {
      log("Skipping media element because it is not the clicked controller target", 5);
      return;
    }

    showController(controller);

    if (!v.classList.contains("vsc-cancelled")) {
      if (action === "rewind") {
        log("Rewind: "+value, 5);
        v.currentTime -= value;
      } else if (action === "advance") {
        log("Fast forward: "+value, 5);
        v.currentTime += value;
      } else if (action === "faster") {
        log("Increase speed", 5);
        
        var s = Math.min(
          (v.playbackRate < 0.1 ? 0.0 : v.playbackRate) + value,
          16
        );
        setSpeed(v, s);
      } else if (action === "slower") {
        log("Decrease speed", 5);
        
        var s = Math.max(v.playbackRate - value, 0.07);
        setSpeed(v, s);
      } else if (action === "reset") {
        log("Reset speed", 5);
        resetSpeed(v, 1.0);
      } else if (action === "display") {
        log("Showing controller", 5);
        controller.classList.add("vsc-manual");
        controller.classList.toggle("vsc-hidden");
      } else if (action === "blink") {
        log("Showing controller momentarily", 5);
        
        if (
          controller.classList.contains("vsc-hidden") ||
          controller.blinkTimeOut !== undefined
        ) {
          clearTimeout(controller.blinkTimeOut);
          controller.classList.remove("vsc-hidden");
          controller.blinkTimeOut = setTimeout(
            () => {
              controller.classList.add("vsc-hidden");
              controller.blinkTimeOut = undefined;
            },
            value ? value : 1000
          );
        }
      } else if (action === "drag") {
        handleDrag(v, e);
      } else if (action === "fast") {
        resetSpeed(v, value);
      } else if (action === "resetRatio") {
        resetVideoRatio(v);
      } else if (action === "pause") {
        pause(v);
      } else if (action === "muted") {
        muted(v);
      } else if (action === "mark") {
        setMark(v);
      } else if (action === "jump") {
        jumpToMark(v);
      } else if (action === "download") {
        downloadVideo(v);
      }
    } else {
      log("Skipping media element because it has vsc-cancelled class", 5);
    }
  });
  log("runAction end: action=" + action, 5);
}

function getPauseTargets(mediaTags) {
  var activeMediaTags = mediaTags.filter(function (v) {
    return !v.paused && !v.ended;
  });
  if (activeMediaTags.length) {
    return activeMediaTags;
  }

  var playableMediaTags = mediaTags.filter(function (v) {
    return !v.ended && (v.currentSrc || v.src || v.readyState > 0);
  });
  if (playableMediaTags.length) {
    return [playableMediaTags[0]];
  }

  return [];
}

function pause(v) {
  if (v.paused) {
    log("Resuming video", 4);
    var playPromise = v.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(function (error) {
        debugConsole("Unable to resume media playback", error);
      });
    }
  } else {
    log("Pausing video", 4);
    v.pause();
  }
}

function resetSpeed(v, target) {
  if (v.playbackRate === target) {
    if (v.playbackRate === getKeyBindings("reset")) {
      if (target !== 1.0) {
        log("Resetting playback speed to 1.0", 4);
        setSpeed(v, 1.0);
      } else {
        log('Toggling playback speed to fast', 4);
        setSpeed(v, getKeyBindings("fast"));
      }
    } else {
      log('Toggling playback speed to reset', 4);
      setSpeed(v, getKeyBindings("reset"));
    }
  } else {
    log('Toggling playback speed to reset', 4);
    setKeyBindings("reset", v.playbackRate);
    setSpeed(v, target);
  }
}

function resetVideoRatio(v) {
  log("Reset video ratio begin: " + getRatioDebugState(v), 4);
  if (!v.videoWidth || !v.videoHeight) {
    log(
      "Cannot apply intrinsic aspect ratio yet because video metadata is missing",
      5
    );
  }

  v.style.transform = "none";
  v.style.scale = "1";
  v.style.objectFit = "contain";

  if (v.videoWidth && v.videoHeight) {
    v.style.aspectRatio = v.videoWidth + " / " + v.videoHeight;
  }
  log("Reset video ratio end: " + getRatioDebugState(v), 4);
}

function muted(v) {
  v.muted = v.muted !== true;
}

function setMark(v) {
  log("Adding marker", 5);
  v.vsc.mark = v.currentTime;
}

function jumpToMark(v) {
  log("Recalling marker", 5);
  if (v.vsc.mark && typeof v.vsc.mark === "number") {
    v.currentTime = v.vsc.mark;
  }
}

function handleDrag(video, e) {
  const controller = video.vsc.div;
  const shadowController = controller.shadowRoot.querySelector("#controller");

  var parentElement = controller.parentElement;
  while (
    parentElement.parentNode &&
    parentElement.parentNode.offsetHeight === parentElement.offsetHeight &&
    parentElement.parentNode.offsetWidth === parentElement.offsetWidth
  ) {
    parentElement = parentElement.parentNode;
  }

  video.classList.add("vcs-dragging");
  shadowController.classList.add("dragging");

  const initialMouseXY = [e.clientX, e.clientY];
  const initialControllerXY = [
    parseInt(shadowController.style.left),
    parseInt(shadowController.style.top)
  ];

  const startDragging = (e) => {
    let style = shadowController.style;
    let dx = e.clientX - initialMouseXY[0];
    let dy = e.clientY - initialMouseXY[1];
    style.left = initialControllerXY[0] + dx + "px";
    style.top = initialControllerXY[1] + dy + "px";
  };

  const stopDragging = () => {
    parentElement.removeEventListener("mousemove", startDragging);
    parentElement.removeEventListener("mouseup", stopDragging);
    parentElement.removeEventListener("mouseleave", stopDragging);

    shadowController.classList.remove("dragging");
    video.classList.remove("vcs-dragging");
  };

  parentElement.addEventListener("mouseup", stopDragging);
  parentElement.addEventListener("mouseleave", stopDragging);
  parentElement.addEventListener("mousemove", startDragging);
}

var timer = null;
function showController(controller) {
  log("Showing controller", 4);
  controller.classList.add("vcs-show");

  if (timer) clearTimeout(timer);

  timer = setTimeout(function () {
    controller.classList.remove("vcs-show");
    timer = false;
    log("Hiding controller", 5);
  }, 2000);
}

// --- Buffered video download & accelerated caching ---------------------------

function sanitizeFilename(name) {
  var cleaned = String(name || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();
  if (cleaned.length > 150) {
    cleaned = cleaned.slice(0, 150).trim();
  }
  return cleaned || "video";
}

function isGenericTitle(str, doc) {
  if (!str) return true;
  var s = str.trim().toLowerCase();
  if (s.length < 2) return true;
  if (
    /^(video|player|embed|embedded|untitled|index|home|watch|loading|play|stream|movie|media)(\s+(player|video))?$/.test(
      s
    )
  ) {
    return true;
  }
  if (/^https?:\/\//.test(s)) return true;
  try {
    var host = (doc && doc.location ? doc.location.hostname : location.hostname)
      .replace(/^www\./, "")
      .toLowerCase();
    var hostRoot = host.split(".")[0];
    if (s === host || s === hostRoot) return true;
    var siteMeta =
      doc && doc.querySelector('meta[property="og:site_name"]');
    if (siteMeta && siteMeta.content && s === siteMeta.content.trim().toLowerCase()) {
      return true;
    }
  } catch (e) {}
  return false;
}

function isInsideExcludedContainer(el) {
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(
    el.closest(
      'header, nav, footer, aside, [role="navigation"], [role="banner"], ' +
        '[class*="caption"], [class*="text-track"], [class*="ytp-caption"], ' +
        '[class*="vjs-text-track"], [class*="subtitles-container"], .vsc-controller'
    )
  );
}

function getVisibleText(el) {
  if (!el) return "";
  try {
    var style = window.getComputedStyle(el);
    if (style && (style.display === "none" || style.visibility === "hidden")) {
      return "";
    }
    if (el.offsetParent === null && (!style || style.position !== "fixed")) {
      return "";
    }
  } catch (e) {}
  return (el.textContent || "").replace(/\s+/g, " ").trim();
}

function pickFirstSelectorText(doc, selectors, allowExcluded) {
  for (var i = 0; i < selectors.length; i++) {
    var nodes;
    try {
      nodes = doc.querySelectorAll(selectors[i]);
    } catch (e) {
      continue;
    }
    for (var j = 0; j < nodes.length; j++) {
      var el = nodes[j];
      if (!allowExcluded && isInsideExcludedContainer(el)) continue;
      var text = getVisibleText(el);
      if (text && text.length >= 2 && text.length <= 240 && !isGenericTitle(text, doc)) {
        return text;
      }
    }
  }
  return "";
}

function extractTitleFromDocument(doc, video) {
  if (!doc) return "";

  // 1. High-precision video-title selectors
  var explicitVideoTitle = pickFirstSelectorText(
    doc,
    [
      "#videodetails .login_register_header",
      "ytd-watch-metadata h1 yt-formatted-string",
      "h1.ytd-video-primary-info-renderer",
      "h1.video-title",
      "h1.title .inlineFree",
      "h1.title"
    ],
    false
  );
  if (explicitVideoTitle) return explicitVideoTitle;

  // 2. Structured metadata & document <title>
  var ogTitle = "";
  try {
    var meta =
      doc.querySelector('meta[property="og:title"]') ||
      doc.querySelector('meta[name="twitter:title"]') ||
      doc.querySelector('meta[name="title"]');
    if (meta && meta.content) {
      ogTitle = meta.content.replace(/\s+/g, " ").trim();
    }
  } catch (e) {}

  var docTitle = (doc.title || "").replace(/\s+/g, " ").trim();

  // If og:title is clean and docTitle just appends " - SiteName", prefer og:title.
  if (ogTitle && !isGenericTitle(ogTitle, doc)) {
    if (!docTitle || isGenericTitle(docTitle, doc) || docTitle.indexOf(ogTitle) === 0) {
      return ogTitle;
    }
  }

  // 3. Document <title> if meaningful
  if (docTitle && !isGenericTitle(docTitle, doc)) {
    return docTitle;
  }

  // 4. Webpage headings & subtitle elements (excluding nav/header/footer/captions/hidden)
  var headingOrSubtitle = pickFirstSelectorText(
    doc,
    [
      "main h1",
      "article h1",
      "h1",
      ".video-title",
      '[data-testid*="video-title"]',
      '[class*="episode-title"]',
      '[class*="subtitle"]',
      '[class*="sub-title"]',
      '[class*="sub_title"]',
      "main h2",
      "h2"
    ],
    false
  );
  if (headingOrSubtitle) return headingOrSubtitle;

  if (ogTitle) return ogTitle;
  if (docTitle) return docTitle;

  // 5. Media element attributes
  if (video) {
    var attrs = [
      video.title,
      video.getAttribute("aria-label"),
      video.dataset ? video.dataset.title : ""
    ];
    for (var k = 0; k < attrs.length; k++) {
      var val = (attrs[k] || "").replace(/\s+/g, " ").trim();
      if (val && !isGenericTitle(val, doc)) return val;
    }

    // 6. URL path basename for direct media URLs
    var src = video.currentSrc || video.src || "";
    if (src && src.indexOf("blob:") !== 0) {
      try {
        var u = new URL(src, doc.baseURI || location.href);
        var seg = decodeURIComponent(u.pathname.split("/").pop() || "");
        seg = seg.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
        if (seg && !isGenericTitle(seg, doc)) return seg;
      } catch (e) {}
    }
  }

  return "";
}

function resolveVideoTitle(video) {
  return new Promise(function (resolve) {
    var localTitle = extractTitleFromDocument(document, video);

    // If in top frame, use local title directly.
    if (!inIframe()) {
      resolve(sanitizeFilename(localTitle));
      return;
    }

    // Try same-origin top document first.
    try {
      var topDoc = window.top.document;
      if (topDoc) {
        var topTitle = extractTitleFromDocument(topDoc, null);
        if (topTitle) {
          resolve(sanitizeFilename(topTitle));
          return;
        }
      }
    } catch (e) {}

    // Cross-origin iframe: ask top window via postMessage with short timeout.
    var requestId = vscFrameId + "-title-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    var settled = false;

    function finish(t) {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMsg);
      clearTimeout(tid);
      resolve(sanitizeFilename(t || localTitle));
    }

    function onMsg(event) {
      if (event.data && event.data.vscTitleResponse && event.data.requestId === requestId) {
        finish(event.data.title || localTitle);
      }
    }

    window.addEventListener("message", onMsg);
    var tid = setTimeout(function () {
      finish(localTitle);
    }, 200);

    try {
      window.top.postMessage({ vscTitleRequest: true, requestId: requestId }, "*");
    } catch (e) {
      finish(localTitle);
    }
  });
}

function guessExtFromUrl(url) {
  if (!url || url.indexOf("blob:") === 0) return "";
  try {
    var pathname = new URL(url, location.href).pathname;
    var match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      var ext = match[1].toLowerCase();
      if (
        ["mp4", "m4v", "m4a", "webm", "ts", "mkv", "mov", "ogv", "ogg", "flv", "mp3", "aac", "3gp"].indexOf(
          ext
        ) !== -1
      ) {
        return ext;
      }
    }
  } catch (e) {}
  return "";
}

function guessExtFromMimeAndUrl(mimeType, url, firstBytes) {
  var base = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (base && base !== "application/octet-stream" && base !== "binary/octet-stream") {
    if (window.__vscCapture && typeof window.__vscCapture.mimeToExt === "function") {
      return window.__vscCapture.mimeToExt(base, firstBytes);
    }
  }
  var fromUrl = guessExtFromUrl(url);
  if (fromUrl) return fromUrl;
  if (window.__vscCapture && typeof window.__vscCapture.mimeToExt === "function") {
    return window.__vscCapture.mimeToExt(base, firstBytes);
  }
  return "mp4";
}

function createSafeBlobUrl(blob) {
  try {
    return { url: URL.createObjectURL(blob), revoker: URL };
  } catch (e) {
    try {
      var pageUrl = window.wrappedJSObject && window.wrappedJSObject.URL;
      if (pageUrl && typeof pageUrl.createObjectURL === "function") {
        return { url: pageUrl.createObjectURL(blob), revoker: pageUrl };
      }
    } catch (e2) {}
    throw e;
  }
}

function showMobileSaveBanner(blobUrl, filename, revoker) {
  try {
    var existing = document.getElementById("vsc-mobile-save-banner");
    if (existing) existing.remove();

    var bar = document.createElement("div");
    bar.id = "vsc-mobile-save-banner";
    bar.style.cssText =
      "position:fixed;left:12px;right:12px;bottom:16px;z-index:2147483647;" +
      "background:#181c24;color:#ffffff;border:1px solid rgba(255,255,255,0.16);" +
      "border-radius:12px;padding:10px 12px;display:flex;align-items:center;gap:10px;" +
      "box-shadow:0 8px 24px rgba(0,0,0,0.4);font-family:sans-serif;font-size:13px;";

    var link = document.createElement("a");
    link.href = blobUrl;
    link.download = filename;
    link.textContent = "↓ Save: " + filename;
    link.style.cssText =
      "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" +
      "background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;" +
      "padding:8px 12px;border-radius:8px;text-align:center;";
    link.addEventListener("click", function () {
      setTimeout(function () {
        if (bar.parentNode) bar.remove();
      }, 1500);
    });

    var closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.style.cssText =
      "background:transparent;color:#98a2b3;border:none;font-size:20px;" +
      "line-height:1;padding:4px 8px;cursor:pointer;flex-shrink:0;";
    closeBtn.addEventListener("click", function () {
      bar.remove();
      try {
        revoker.revokeObjectURL(blobUrl);
      } catch (e) {}
    });

    bar.appendChild(link);
    bar.appendChild(closeBtn);
    (document.body || document.documentElement).appendChild(bar);

    setTimeout(function () {
      if (bar.parentNode) bar.remove();
    }, 120000);
  } catch (e) {}
}

function showMobileToast(text, isError) {
  if (!/Android/i.test(navigator.userAgent || "")) return;
  try {
    var existing = document.getElementById("vsc-mobile-toast");
    if (existing) existing.remove();
    var el = document.createElement("div");
    el.id = "vsc-mobile-toast";
    el.textContent = String(text || "");
    el.style.cssText =
      "position:fixed;left:12px;right:12px;top:16px;z-index:2147483647;" +
      "background:" +
      (isError ? "#991b1b" : "#181c24") +
      ";color:#ffffff;border-radius:10px;padding:10px 12px;" +
      "font-family:sans-serif;font-size:12px;line-height:1.4;" +
      "box-shadow:0 6px 20px rgba(0,0,0,0.35);word-break:break-word;";
    (document.body || document.documentElement).appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.remove();
    }, 6000);
  } catch (e) {}
}

function triggerBlobDownload(blob, filename) {
  var created;
  try {
    created = createSafeBlobUrl(blob);
  } catch (e) {
    log("triggerBlobDownload createObjectURL failed: " + e, 3);
    return;
  }
  var url = created.url;
  var revoker = created.revoker || URL;
  var isAndroid = /Android/i.test(navigator.userAgent || "");

  try {
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    log("triggerBlobDownload a.click failed: " + e, 3);
  }

  // Firefox for Android often blocks synthetic a.click() after an async download
  // (expired user gesture). Provide an explicit tap-to-save link with a fresh gesture.
  if (isAndroid) {
    showMobileSaveBanner(url, filename, revoker);
  }

  setTimeout(function () {
    try {
      revoker.revokeObjectURL(url);
    } catch (e) {}
  }, 180000);
}

function triggerUrlDownloadFallback(url, filename) {
  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
    try {
      chrome.runtime.sendMessage(
        { type: "vscDownload", url: url, filename: filename },
        function (resp) {
          if (chrome.runtime.lastError || !resp || !resp.ok) {
            var a = document.createElement("a");
            a.href = url;
            a.download = filename;
            a.target = "_blank";
            a.rel = "noopener";
            a.style.display = "none";
            (document.body || document.documentElement).appendChild(a);
            a.click();
            a.remove();
          }
        }
      );
      return;
    } catch (e) {}
  }
  var a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.target = "_blank";
  a.rel = "noopener";
  a.style.display = "none";
  (document.body || document.documentElement).appendChild(a);
  a.click();
  a.remove();
}

function getRangesFromVideoBuffered(video) {
  var ranges = [];
  try {
    var b = video.buffered;
    for (var i = 0; i < b.length; i++) {
      ranges.push([b.start(i), b.end(i)]);
    }
  } catch (e) {}
  return ranges;
}

function analyzeCoverage(ranges, duration) {
  if (!isFinite(duration) || duration <= 0) {
    return { covered: 0, pct: 100, firstGap: null, isComplete: true };
  }
  var sorted = ranges
    .map(function (r) {
      return [Math.max(0, r[0]), Math.min(duration, r[1])];
    })
    .filter(function (r) {
      return r[1] > r[0];
    })
    .sort(function (a, b) {
      return a[0] - b[0];
    });

  var merged = [];
  for (var i = 0; i < sorted.length; i++) {
    if (!merged.length || sorted[i][0] > merged[merged.length - 1][1] + 0.5) {
      merged.push([sorted[i][0], sorted[i][1]]);
    } else if (sorted[i][1] > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = sorted[i][1];
    }
  }

  var covered = 0;
  for (var j = 0; j < merged.length; j++) {
    covered += merged[j][1] - merged[j][0];
  }

  var firstGap = null;
  var cursor = 0;
  for (var k = 0; k < merged.length; k++) {
    if (merged[k][0] > cursor + 1.5) {
      firstGap = { start: cursor, end: merged[k][0] };
      break;
    }
    if (merged[k][1] > cursor) {
      cursor = merged[k][1];
    }
  }
  if (!firstGap && cursor < duration - 1.0) {
    firstGap = { start: cursor, end: duration };
  }

  var pct = Math.min(100, Math.max(0, Math.round((covered / duration) * 100)));
  var isComplete = firstGap === null || covered >= duration - 1.0;
  return { covered: covered, pct: pct, firstGap: firstGap, isComplete: isComplete };
}

function setDownloadButtonState(video, state, label, title) {
  if (!video || !video.vsc) return;
  var btn = video.vsc.downloadButton;
  var ctrl = video.vsc.shadowController;
  if (!btn) return;
  if (state === "active") {
    btn.classList.add("downloading");
    if (ctrl) ctrl.classList.add("vsc-downloading");
  } else {
    btn.classList.remove("downloading");
    if (ctrl) ctrl.classList.remove("vsc-downloading");
  }
  if (label !== undefined) btn.textContent = label;
  if (title !== undefined) btn.title = title;
}

function flashDownloadResult(video, symbol, tooltip) {
  setDownloadButtonState(video, "idle", symbol, tooltip);
  setTimeout(function () {
    if (video && video.vsc && !video.vsc.downloadJob) {
      setDownloadButtonState(
        video,
        "idle",
        "↓",
        "Download buffered video (accelerates buffering if incomplete)"
      );
    }
  }, 1800);
}

function saveMseCapturedTracks(video) {
  if (!window.__vscCapture) {
    flashDownloadResult(video, "!", "MSE capture unavailable");
    return;
  }
  var buildPromise =
    typeof window.__vscCapture.buildBlobsAsync === "function"
      ? window.__vscCapture.buildBlobsAsync(video)
      : Promise.resolve(window.__vscCapture.buildBlobs(video));

  setDownloadButtonState(video, "active", "...", "Finalizing video file...");

  Promise.all([buildPromise, resolveVideoTitle(video)])
    .then(function (pair) {
      var result = pair[0];
      var title = pair[1];
      if (typeof window.__vscCapture.stopRecording === "function") {
        try {
          window.__vscCapture.stopRecording(video);
        } catch (e) {}
      }
      if (!result || !result.tracks || !result.tracks.length) {
        flashDownloadResult(video, "!", "No buffered media captured yet");
        return;
      }

      var tracks = result.tracks;
      if (tracks.length === 1) {
        triggerBlobDownload(tracks[0].blob, title + "." + tracks[0].ext);
      } else {
        var videoCount = 0;
        var audioCount = 0;
        tracks.forEach(function (track, idx) {
          var suffix = "";
          if (track.kind === "audio") {
            audioCount++;
            suffix = audioCount > 1 ? " (audio " + audioCount + ")" : " (audio)";
          } else if (track.kind === "video") {
            videoCount++;
            suffix = videoCount > 1 ? " (video " + videoCount + ")" : "";
          } else {
            suffix = " (track " + (idx + 1) + ")";
          }
          var fname = title + suffix + "." + track.ext;
          setTimeout(function () {
            triggerBlobDownload(track.blob, fname);
          }, idx * 350);
        });
      }
      flashDownloadResult(video, "✓", "Saved: " + title);
    })
    .catch(function (err) {
      log("Failed to finalize MSE tracks: " + err, 3);
      if (typeof window.__vscCapture.stopRecording === "function") {
        try {
          window.__vscCapture.stopRecording(video);
        } catch (e) {}
      }
      flashDownloadResult(video, "!", "Failed to save video");
    });
}

function getDownloadThreads() {
  if (tc.settings.multiThreadDownload === false) return 1;
  var n = Number(tc.settings.downloadThreads);
  if (!isFinite(n) || n < 1) return 1;
  if (n > 16) return 16;
  return Math.round(n);
}

function parseContentRangeTotalSize(headerVal) {
  if (!headerVal) return 0;
  var m = String(headerVal).match(/bytes\s+\d+-\d+\/(\d+)/i);
  return m ? Number(m[1]) || 0 : 0;
}

function smartFetch(url, extraOpts) {
  var useContentFetch =
    typeof content !== "undefined" && content && typeof content.fetch === "function";
  var fetchFn = useContentFetch ? content.fetch.bind(content) : fetch;
  var base = {};
  if (extraOpts) {
    if (extraOpts.method) base.method = extraOpts.method;
    if (extraOpts.headers) base.headers = extraOpts.headers;
    // Only pass AbortSignal to same-compartment fetch; content.fetch handles abort via flag
    if (extraOpts.signal && !useContentFetch) base.signal = extraOpts.signal;
    if (extraOpts.credentials) base.credentials = extraOpts.credentials;
  }
  if (!base.credentials) {
    // Use "same-origin" first so cross-origin CDNs with Access-Control-Allow-Origin: *
    // (standard for HLS/DASH CDNs) do NOT fail with CORS NetworkError.
    base.credentials = "same-origin";
  }
  return fetchFn(url, base).then(
    function (resp) {
      if ((resp.status === 401 || resp.status === 403) && base.credentials !== "include") {
        var retryOpts = Object.assign({}, base, { credentials: "include" });
        return fetchFn(url, retryOpts).catch(function () {
          return resp;
        });
      }
      return resp;
    },
    function (err) {
      if (extraOpts && extraOpts.signal && extraOpts.signal.aborted) {
        throw new Error("Aborted");
      }
      var msg = "NetworkError";
      try {
        msg = String(err && err.message ? err.message : err);
      } catch (e) {}
      throw new Error(msg);
    }
  );
}

function safeCopyBytes(raw) {
  if (!raw) return new Uint8Array(0);
  var capture = window.__vscCapture;
  if (capture && typeof capture.copyBytes === "function") {
    var copied = capture.copyBytes(raw);
    if (copied) return copied;
    try {
      if (raw.byteLength === 0) return new Uint8Array(0);
    } catch (e) {}
  }
  try {
    if (raw instanceof Uint8Array) return raw.slice();
    if (ArrayBuffer.isView(raw)) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
    }
    return new Uint8Array(raw).slice();
  } catch (e) {
    return new Uint8Array(0);
  }
}

function startBackgroundDownloadJob(video, job, onFallback) {
  if (
    /Android/i.test(navigator.userAgent || "") ||
    !tc.settings.backgroundDownload ||
    typeof chrome === "undefined" ||
    !chrome.runtime ||
    typeof chrome.runtime.connect !== "function"
  ) {
    return false;
  }

  var port;
  try {
    port = chrome.runtime.connect({ name: "vsc-bg-download" });
  } catch (e) {
    log("Failed to connect to background downloader: " + e, 4);
    return false;
  }

  var finished = false;
  video.vsc.downloadJob = {
    cancel: function (userInitiated) {
      if (finished) return;
      finished = true;
      video.vsc.downloadJob = null;
      // Only abort the background job when explicitly cancelled by the user.
      // SPA DOM removals call cancel(false) so background downloads keep running.
      if (userInitiated !== false) {
        try {
          port.postMessage({ type: "cancel" });
        } catch (e) {}
      }
      try {
        port.disconnect();
      } catch (e) {}
      setDownloadButtonState(video, "idle", "↓", "Download video");
    }
  };

  port.onMessage.addListener(function (msg) {
    if (finished || !msg) return;
    if (msg.type === "progress") {
      setDownloadButtonState(video, "active", msg.text || "...", msg.title || "Downloading...");
      return;
    }
    if (msg.type === "done") {
      finished = true;
      video.vsc.downloadJob = null;
      try {
        port.disconnect();
      } catch (e) {}
      flashDownloadResult(video, "✓", "Saved: " + (msg.filename || "video"));
      return;
    }
    if (msg.type === "fallback") {
      finished = true;
      video.vsc.downloadJob = null;
      try {
        port.disconnect();
      } catch (e) {}
      log("Background download requested fallback: " + (msg.reason || ""), 4);
      if (typeof onFallback === "function") {
        onFallback();
      } else {
        flashDownloadResult(video, "!", "Download failed");
      }
      return;
    }
    if (msg.type === "cancelled") {
      finished = true;
      video.vsc.downloadJob = null;
      try {
        port.disconnect();
      } catch (e) {}
      setDownloadButtonState(video, "idle", "↓", "Download video");
      return;
    }
    if (msg.type === "error") {
      finished = true;
      video.vsc.downloadJob = null;
      try {
        port.disconnect();
      } catch (e) {}
      log("Background download error: " + (msg.error || ""), 3);
      flashDownloadResult(video, "!", "Download failed");
    }
  });

  port.onDisconnect.addListener(function () {
    if (finished) return;
    finished = true;
    video.vsc.downloadJob = null;
    log("Background download port disconnected unexpectedly", 4);
    if (typeof onFallback === "function") {
      onFallback();
    } else {
      setDownloadButtonState(video, "idle", "↓", "Download video");
    }
  });

  try {
    port.postMessage({ type: "start", job: job });
    return true;
  } catch (e) {
    finished = true;
    video.vsc.downloadJob = null;
    try {
      port.disconnect();
    } catch (e2) {}
    return false;
  }
}

function probeRangeSupport(url, signal, knownTotalSize) {
  var probeEnd = 65535;
  var timeoutCtrl = typeof AbortController === "function" ? new AbortController() : null;
  var tid = null;
  if (timeoutCtrl) {
    tid = setTimeout(function () {
      try {
        timeoutCtrl.abort();
      } catch (e) {}
    }, 5000);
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
  var opts = {
    headers: { Range: "bytes=0-" + probeEnd }
  };
  if (effSignal) opts.signal = effSignal;

  return smartFetch(url, opts)
    .then(function (resp) {
      if (tid) clearTimeout(tid);
      if (resp.status !== 206) {
        return { supported: false, status: resp.status };
      }
      var contentType = resp.headers.get("content-type") || "";
      var totalSize =
        parseContentRangeTotalSize(resp.headers.get("content-range")) ||
        Number(knownTotalSize) ||
        0;

      return resp.arrayBuffer().then(function (ab) {
        var firstBytes = safeCopyBytes(ab);
        if (totalSize > 0) {
          return {
            supported: true,
            totalSize: totalSize,
            contentType: contentType,
            firstBytes: firstBytes
          };
        }
        // Fallback: try HEAD for Content-Length if Content-Range was hidden by CORS
        var headOpts = { method: "HEAD" };
        if (effSignal) headOpts.signal = effSignal;
        return smartFetch(url, headOpts)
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

function fetchSingleRangeChunk(url, start, end, signal, onDeltaBytes, attempt) {
  var opts = {
    headers: { Range: "bytes=" + start + "-" + end }
  };
  if (signal) opts.signal = signal;

  return smartFetch(url, opts)
    .then(function (resp) {
      if (resp.status !== 206 && resp.status !== 200) {
        throw new Error("Range HTTP " + resp.status);
      }
      if (!resp.body || typeof resp.body.getReader !== "function") {
        return resp.arrayBuffer().then(function (ab) {
          var u8 = safeCopyBytes(ab);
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
          var val = safeCopyBytes(res.value);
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
          return fetchSingleRangeChunk(url, start, end, signal, onDeltaBytes, tries + 1);
        });
      }
      throw err;
    });
}

function fetchRangeChunks(url, totalSize, threads, signal, onDeltaBytes, firstChunkBytes) {
  var chunkSize = Math.max(
    1024 * 1024,
    Math.min(4 * 1024 * 1024, Math.ceil(totalSize / (threads * 4)))
  );
  var tasks = [];
  var offset = 0;
  var results = [];
  var slotOffset = 0;

  if (firstChunkBytes && firstChunkBytes.byteLength > 0) {
    results[0] = firstChunkBytes;
    offset = firstChunkBytes.byteLength;
    slotOffset = 1;
    if (onDeltaBytes) onDeltaBytes(firstChunkBytes.byteLength);
  }

  while (offset < totalSize) {
    var end = Math.min(totalSize - 1, offset + chunkSize - 1);
    tasks.push({ slot: slotOffset + tasks.length, start: offset, end: end });
    offset = end + 1;
  }

  if (!tasks.length) {
    return Promise.resolve(results);
  }

  var nextIdx = 0;
  var workerCount = Math.min(Math.max(1, threads), tasks.length);

  function runWorker() {
    if (signal && signal.aborted) {
      return Promise.reject(new Error("Aborted"));
    }
    if (nextIdx >= tasks.length) return Promise.resolve();
    var task = tasks[nextIdx++];
    return fetchSingleRangeChunk(url, task.start, task.end, signal, onDeltaBytes, 0).then(
      function (bytes) {
        results[task.slot] = bytes;
        return runWorker();
      }
    );
  }

  var workers = [];
  for (var i = 0; i < workerCount; i++) {
    workers.push(runWorker());
  }
  return Promise.all(workers).then(function () {
    return results;
  });
}

function fetchRangeToOpfsOrMemory(
  url,
  totalSize,
  threads,
  signal,
  onDeltaBytes,
  firstChunkBytes,
  prefix
) {
  var isAndroid = /Android/i.test(navigator.userAgent || "");
  var opfsApi =
    !isAndroid && tc.settings.opfsDownload && window.__vscCapture && window.__vscCapture.opfs
      ? window.__vscCapture.opfs
      : null;

  if (!opfsApi) {
    return fetchRangeChunks(url, totalSize, threads, signal, onDeltaBytes, firstChunkBytes).then(
      function (chunks) {
        return { mode: "memory", chunks: chunks };
      }
    );
  }

  return opfsApi.createTempFile(prefix || "dl").then(function (temp) {
    if (!temp) {
      // OPFS unavailable (e.g. http:// or Private Browsing) -> fallback to RAM mode
      return fetchRangeChunks(url, totalSize, threads, signal, onDeltaBytes, firstChunkBytes).then(
        function (chunks) {
          return { mode: "memory", chunks: chunks };
        }
      );
    }

    var chunkSize = Math.max(
      1024 * 1024,
      Math.min(4 * 1024 * 1024, Math.ceil(totalSize / (threads * 4)))
    );
    var tasks = [];
    var offset = 0;
    var writeChain = Promise.resolve();

    if (firstChunkBytes && firstChunkBytes.byteLength > 0) {
      var firstCopy = firstChunkBytes;
      writeChain = writeChain.then(function () {
        return opfsApi.write(temp.writable, firstCopy, 0);
      });
      offset = firstChunkBytes.byteLength;
      if (onDeltaBytes) onDeltaBytes(firstChunkBytes.byteLength);
    }

    while (offset < totalSize) {
      var end = Math.min(totalSize - 1, offset + chunkSize - 1);
      tasks.push({ start: offset, end: end });
      offset = end + 1;
    }

    var nextIdx = 0;
    var workerCount = Math.min(Math.max(1, threads), Math.max(1, tasks.length));

    function runWorker() {
      if (signal && signal.aborted) {
        return Promise.reject(new Error("Aborted"));
      }
      if (nextIdx >= tasks.length) return Promise.resolve();
      var task = tasks[nextIdx++];
      return fetchSingleRangeChunk(url, task.start, task.end, signal, onDeltaBytes, 0).then(
        function (bytes) {
          if (signal && signal.aborted) {
            throw new Error("Aborted");
          }
          // Serialize disk offset writes while keeping network fetches concurrent
          writeChain = writeChain.then(function () {
            if (signal && signal.aborted) return;
            return opfsApi.write(temp.writable, bytes, task.start);
          });
          return writeChain.then(runWorker);
        }
      );
    }

    var workers = [];
    for (var i = 0; i < workerCount; i++) {
      workers.push(runWorker());
    }

    return Promise.all(workers)
      .then(function () {
        return writeChain;
      })
      .then(function () {
        return temp.writable.close();
      })
      .then(function () {
        return temp.handle.getFile();
      })
      .then(function (file) {
        return { mode: "opfs", file: file, name: temp.name };
      })
      .catch(function (err) {
        try {
          temp.writable.abort().catch(function () {});
        } catch (e) {}
        opfsApi.removeFile(temp.name);
        throw err;
      });
  });
}

function downloadDirectVideo(video, src) {
  if (video.vsc.downloadJob) return;

  var aborted = false;
  var threads = getDownloadThreads();
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  var signal = controller ? controller.signal : null;

  video.vsc.downloadJob = {
    cancel: function () {
      aborted = true;
      if (controller) {
        try {
          controller.abort();
        } catch (e) {}
      }
      video.vsc.downloadJob = null;
      setDownloadButtonState(
        video,
        "idle",
        "↓",
        "Download buffered video (accelerates buffering if incomplete)"
      );
    }
  };

  setDownloadButtonState(video, "active", "0%", "Downloading video... Click to cancel");

  function runSingleThreadFetch(title) {
    var fetchOpts = {};
    if (signal) fetchOpts.signal = signal;

    return smartFetch(src, fetchOpts).then(function (response) {
      if (!response.ok) {
        throw new Error("HTTP " + response.status);
      }
      var contentType = response.headers.get("content-type") || "";
      var total = Number(response.headers.get("content-length")) || 0;

      if (!response.body || typeof response.body.getReader !== "function") {
        return response.blob().then(function (blob) {
          return { blob: blob, contentType: contentType || blob.type, firstBytes: null };
        });
      }

      var reader = response.body.getReader();
      var chunks = [];
      var received = 0;
      var firstBytes = null;

      function pump() {
        return reader.read().then(function (res) {
          if (aborted) {
            try {
              reader.cancel();
            } catch (e) {}
            return null;
          }
          if (res.done) {
            var cleanType = contentType.split(";")[0].trim() || "application/octet-stream";
            var blob = new Blob(chunks, { type: cleanType });
            chunks.length = 0;
            return {
              blob: blob,
              contentType: contentType,
              firstBytes: firstBytes
            };
          }
          var val = safeCopyBytes(res.value);
          if (!firstBytes && val && val.length) {
            firstBytes = val.slice(0, Math.min(val.length, 256));
          }
          chunks.push(val);
          received += val.byteLength;
          if (total > 0) {
            var pct = Math.min(99, Math.round((received / total) * 100));
            setDownloadButtonState(
              video,
              "active",
              pct + "%",
              "Downloading " + pct + "%... Click to cancel"
            );
          } else {
            var mb = (received / (1024 * 1024)).toFixed(1);
            setDownloadButtonState(
              video,
              "active",
              mb + "M",
              "Downloading " + mb + " MB... Click to cancel"
            );
          }
          return pump();
        });
      }

      return pump();
    });
  }

  resolveVideoTitle(video).then(function (title) {
    if (aborted) return;

    function runInPageDirect() {
      var startPromise =
        threads > 1
          ? probeRangeSupport(src, signal, 0)
              .then(function (probe) {
                if (aborted) return null;
                if (probe && probe.supported && probe.totalSize >= 2 * 1024 * 1024) {
                  var received = 0;
                  var total = probe.totalSize;
                  return fetchRangeToOpfsOrMemory(
                    src,
                    total,
                    threads,
                    signal,
                    function (delta) {
                      if (aborted) return;
                      received += delta;
                      var pct = Math.min(99, Math.round((received / total) * 100));
                      var tag = threads > 1 ? threads + "× " + pct + "%" : pct + "%";
                      setDownloadButtonState(
                        video,
                        "active",
                        tag,
                        "Downloading " + pct + "% (" + threads + " threads)... Click to cancel"
                      );
                    },
                    probe.firstBytes,
                    "direct"
                  ).then(function (dl) {
                    if (aborted) {
                      if (dl && dl.mode === "opfs" && window.__vscCapture && window.__vscCapture.opfs) {
                        window.__vscCapture.opfs.removeFile(dl.name);
                      }
                      return null;
                    }
                    var firstBytes = probe.firstBytes
                      ? probe.firstBytes.slice(0, Math.min(probe.firstBytes.length, 256))
                      : null;
                    if (dl.mode === "opfs") {
                      if (window.__vscCapture && window.__vscCapture.opfs) {
                        window.__vscCapture.opfs.scheduleRemove(dl.name, 180000);
                      }
                      return {
                        blob: dl.file,
                        contentType: probe.contentType,
                        firstBytes: firstBytes
                      };
                    }
                    var cleanType =
                      probe.contentType.split(";")[0].trim() || "application/octet-stream";
                    var blob = new Blob(dl.chunks, { type: cleanType });
                    dl.chunks.length = 0;
                    return {
                      blob: blob,
                      contentType: probe.contentType,
                      firstBytes: firstBytes
                    };
                  });
                }
                return runSingleThreadFetch(title);
              })
              .catch(function (err) {
                if (aborted) throw err;
                showMobileToast("Range failed -> 1-thread: " + err, true);
                return runSingleThreadFetch(title);
              })
          : runSingleThreadFetch(title);

      startPromise
        .then(function (res) {
          if (aborted || !res) return;
          video.vsc.downloadJob = null;
          var ext = guessExtFromMimeAndUrl(res.contentType, src, res.firstBytes);
          triggerBlobDownload(res.blob, title + "." + ext);
          flashDownloadResult(video, "✓", "Saved: " + title + "." + ext);
        })
        .catch(function (err) {
          if (aborted) return;
          log("Direct fetch failed, falling back to browser download: " + err, 4);
          video.vsc.downloadJob = null;
          var ext = guessExtFromUrl(src) || "mp4";
          triggerUrlDownloadFallback(src, title + "." + ext);
          flashDownloadResult(video, "✓", "Download started: " + title + "." + ext);
        });
    }

    if (tc.settings.backgroundDownload) {
      var bgJob = {
        kind: "direct",
        url: src,
        title: title,
        ext: guessExtFromUrl(src) || "mp4",
        threads: threads,
        useOpfs: Boolean(tc.settings.opfsDownload),
        referer: location.origin + location.pathname + location.search,
        origin: location.origin
      };
      if (
        startBackgroundDownloadJob(video, bgJob, function () {
          log("Direct background download fell back to in-page downloader", 4);
          runInPageDirect();
        })
      ) {
        return;
      }
    }

    runInPageDirect();
  });
}

function tryDownloadDashMultiThreaded(video, info, onFallback) {
  var capture = window.__vscCapture;
  var threads = getDownloadThreads();
  if (
    !capture ||
    typeof capture.getDashRangeUrls !== "function" ||
    typeof capture.detectMp4TrackKind !== "function" ||
    typeof capture.muxFmp4Chunks !== "function"
  ) {
    onFallback();
    return;
  }

  var now = Date.now();
  var candidates = capture.getDashRangeUrls().filter(function (item) {
    return now - item.lastSeenAt < 10 * 60 * 1000 && item.url;
  });
  if (!candidates.length) {
    onFallback();
    return;
  }

  var aborted = false;
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  var signal = controller ? controller.signal : null;

  video.vsc.downloadJob = {
    cancel: function () {
      aborted = true;
      if (controller) {
        try {
          controller.abort();
        } catch (e) {}
      }
      video.vsc.downloadJob = null;
      setDownloadButtonState(
        video,
        "idle",
        "↓",
        "Download buffered video (accelerates buffering if incomplete)"
      );
    }
  };

  var dashStartTag = threads > 1 ? threads + "× 0%" : "0%";
  setDownloadButtonState(
    video,
    "active",
    dashStartTag,
    "Probing DASH streams (" + threads + " threads)... Click to cancel"
  );

  // Probe up to 4 most recent Range media URLs to identify video and audio streams
  var toProbe = candidates.slice(0, 4);
  Promise.all(
    toProbe.map(function (item) {
      return probeRangeSupport(item.url, signal, item.totalSize)
        .then(function (probe) {
          if (!probe || !probe.supported || !probe.totalSize || !probe.firstBytes) return null;
          var kind = capture.detectMp4TrackKind(probe.firstBytes);
          if (kind === "unknown") {
            var ct = String(probe.contentType || item.contentType || "").toLowerCase();
            if (ct.indexOf("video/") === 0) kind = "video";
            else if (ct.indexOf("audio/") === 0) kind = "audio";
          }
          return {
            url: item.url,
            kind: kind,
            totalSize: probe.totalSize,
            contentType: probe.contentType || item.contentType || "",
            firstBytes: probe.firstBytes
          };
        })
        .catch(function () {
          return null;
        });
    })
  ).then(function (probed) {
    if (aborted) return;

    var videoTrack = null;
    var audioTrack = null;
    for (var i = 0; i < probed.length; i++) {
      var p = probed[i];
      if (!p) continue;
      if (p.kind === "video" && !videoTrack) videoTrack = p;
      else if (p.kind === "audio" && !audioTrack) audioTrack = p;
    }

    var needAudio = info.trackCount > 1;
    // Guard against matching a tiny single HLS fMP4 segment instead of a full single-file DASH track
    var minVideoBytes = isFinite(video.duration) && video.duration > 30 ? 512 * 1024 : 0;
    if (
      !videoTrack ||
      videoTrack.totalSize < minVideoBytes ||
      (needAudio && !audioTrack)
    ) {
      log(
        "DASH probe did not find full single-file tracks (video=" +
          Boolean(videoTrack) +
          ", audio=" +
          Boolean(audioTrack) +
          ")",
        4
      );
      video.vsc.downloadJob = null;
      onFallback();
      return;
    }
    log(
      "DASH tracks ready: video=" +
        videoTrack.totalSize +
        "B, audio=" +
        (audioTrack ? audioTrack.totalSize : 0) +
        "B, threads=" +
        threads,
      4
    );

    if (tc.settings.backgroundDownload) {
      var runInPageDash = function () {
        var grandTotal = videoTrack.totalSize + (audioTrack ? audioTrack.totalSize : 0);
        var received = 0;
        function onDeltaInPage(n) {
          if (aborted) return;
          received += n;
          var pct = Math.min(99, Math.round((received / grandTotal) * 100));
          var tag = threads > 1 ? threads + "× " + pct + "%" : pct + "%";
          setDownloadButtonState(
            video,
            "active",
            tag,
            "DASH " + pct + "% (" + threads + " threads)... Click to cancel"
          );
        }
        var audioThreads = audioTrack ? Math.min(2, Math.max(1, Math.floor(threads / 3))) : 0;
        var videoThreads = Math.max(1, threads - audioThreads);
        var vPromise = fetchRangeToOpfsOrMemory(
          videoTrack.url,
          videoTrack.totalSize,
          videoThreads,
          signal,
          onDeltaInPage,
          videoTrack.firstBytes,
          "dash_v"
        );
        var aPromise = audioTrack
          ? fetchRangeToOpfsOrMemory(
              audioTrack.url,
              audioTrack.totalSize,
              audioThreads,
              signal,
              onDeltaInPage,
              audioTrack.firstBytes,
              "dash_a"
            )
          : Promise.resolve(null);
        Promise.all([vPromise, aPromise, resolveVideoTitle(video)])
          .then(function (results) {
            var vRes = results[0];
            var aRes = results[1];
            var title = results[2];
            var opfsApi = capture && capture.opfs ? capture.opfs : null;
            if (aborted) {
              if (vRes && vRes.mode === "opfs" && opfsApi) opfsApi.removeFile(vRes.name);
              if (aRes && aRes.mode === "opfs" && opfsApi) opfsApi.removeFile(aRes.name);
              return;
            }
            video.vsc.downloadJob = null;
            if (aRes && vRes.mode === "opfs" && aRes.mode === "opfs" && opfsApi) {
              setDownloadButtonState(video, "active", "Mux", "Merging video & audio on disk...");
              return opfsApi.muxFmp4FilesToOpfs(vRes.file, aRes.file).then(function (muxed) {
                if (muxed && muxed.file && muxed.file.size > 0) {
                  opfsApi.removeFile(vRes.name);
                  opfsApi.removeFile(aRes.name);
                  opfsApi.scheduleRemove(muxed.name, 180000);
                  triggerBlobDownload(muxed.file, title + ".mp4");
                  flashDownloadResult(video, "✓", "Saved: " + title + ".mp4");
                  return;
                }
                opfsApi.scheduleRemove(vRes.name, 180000);
                opfsApi.scheduleRemove(aRes.name, 180000);
                triggerBlobDownload(vRes.file, title + ".mp4");
                setTimeout(function () {
                  triggerBlobDownload(aRes.file, title + " (audio).m4a");
                }, 350);
                flashDownloadResult(video, "✓", "Saved: " + title);
              });
            }
            if (aRes && vRes.mode === "memory" && aRes.mode === "memory") {
              var muxedBlob = capture.muxFmp4Chunks(vRes.chunks, aRes.chunks);
              if (muxedBlob && muxedBlob.size > 0) {
                vRes.chunks.length = 0;
                aRes.chunks.length = 0;
                triggerBlobDownload(muxedBlob, title + ".mp4");
                flashDownloadResult(video, "✓", "Saved: " + title + ".mp4");
                return;
              }
            }
            var ext = guessExtFromMimeAndUrl(videoTrack.contentType, videoTrack.url, videoTrack.firstBytes);
            if (vRes.mode === "opfs" && opfsApi) {
              opfsApi.scheduleRemove(vRes.name, 180000);
              triggerBlobDownload(vRes.file, title + "." + ext);
            } else {
              var singleBlob = new Blob(vRes.chunks, { type: videoTrack.contentType || "video/mp4" });
              vRes.chunks.length = 0;
              triggerBlobDownload(singleBlob, title + "." + ext);
            }
            flashDownloadResult(video, "✓", "Saved: " + title + "." + ext);
          })
          .catch(function (err) {
            if (aborted) return;
            log("In-page DASH fallback failed, falling back to MSE: " + err, 4);
            showMobileToast("DASH failed -> MSE fallback: " + err, true);
            video.vsc.downloadJob = null;
            onFallback();
          });
      };

      resolveVideoTitle(video).then(function (title) {
        if (aborted) return;
        var bgDashJob = {
          kind: "dash",
          title: title,
          threads: threads,
          useOpfs: Boolean(tc.settings.opfsDownload),
          referer: location.origin + location.pathname + location.search,
          origin: location.origin,
          videoTrack: {
            url: videoTrack.url,
            totalSize: videoTrack.totalSize,
            contentType: videoTrack.contentType,
            ext: guessExtFromMimeAndUrl(videoTrack.contentType, videoTrack.url, videoTrack.firstBytes)
          },
          audioTrack: audioTrack
            ? {
                url: audioTrack.url,
                totalSize: audioTrack.totalSize,
                contentType: audioTrack.contentType,
                ext: guessExtFromMimeAndUrl(
                  audioTrack.contentType,
                  audioTrack.url,
                  audioTrack.firstBytes
                )
              }
            : null
        };
        if (!startBackgroundDownloadJob(video, bgDashJob, runInPageDash)) {
          video.vsc.downloadJob = null;
          runInPageDash();
        }
      });
      return;
    }

    var grandTotal = videoTrack.totalSize + (audioTrack ? audioTrack.totalSize : 0);
    var received = 0;
    function onDelta(n) {
      if (aborted) return;
      received += n;
      var pct = Math.min(99, Math.round((received / grandTotal) * 100));
      var tag = threads > 1 ? threads + "× " + pct + "%" : pct + "%";
      setDownloadButtonState(
        video,
        "active",
        tag,
        "DASH " + pct + "% (" + threads + " threads)... Click to cancel"
      );
    }

    var audioThreads = audioTrack ? Math.min(2, Math.max(1, Math.floor(threads / 3))) : 0;
    var videoThreads = Math.max(1, threads - audioThreads);

    var vPromise = fetchRangeToOpfsOrMemory(
      videoTrack.url,
      videoTrack.totalSize,
      videoThreads,
      signal,
      onDelta,
      videoTrack.firstBytes,
      "dash_v"
    );
    var aPromise = audioTrack
      ? fetchRangeToOpfsOrMemory(
          audioTrack.url,
          audioTrack.totalSize,
          audioThreads,
          signal,
          onDelta,
          audioTrack.firstBytes,
          "dash_a"
        )
      : Promise.resolve(null);

    Promise.all([vPromise, aPromise, resolveVideoTitle(video)])
      .then(function (res) {
        var vRes = res[0];
        var aRes = res[1];
        var title = res[2];
        var opfsApi = capture && capture.opfs ? capture.opfs : null;

        if (aborted) {
          if (opfsApi) {
            if (vRes && vRes.mode === "opfs") opfsApi.removeFile(vRes.name);
            if (aRes && aRes.mode === "opfs") opfsApi.removeFile(aRes.name);
          }
          return;
        }
        video.vsc.downloadJob = null;

        // OPFS disk-to-disk streaming muxing (supports multi-GB movies with ~20 MB RAM!)
        if (aRes && vRes.mode === "opfs" && aRes.mode === "opfs" && opfsApi) {
          setDownloadButtonState(video, "active", "Mux", "Merging video & audio on disk...");
          return opfsApi.muxFmp4FilesToOpfs(vRes.file, aRes.file).then(function (muxed) {
            if (muxed && muxed.file && muxed.file.size > 0) {
              opfsApi.removeFile(vRes.name);
              opfsApi.removeFile(aRes.name);
              opfsApi.scheduleRemove(muxed.name, 180000);
              triggerBlobDownload(muxed.file, title + ".mp4");
              flashDownloadResult(video, "✓", "Saved: " + title + ".mp4");
              return;
            }
            // Fallback to separate OPFS files if muxing failed
            opfsApi.scheduleRemove(vRes.name, 180000);
            opfsApi.scheduleRemove(aRes.name, 180000);
            triggerBlobDownload(vRes.file, title + ".mp4");
            setTimeout(function () {
              triggerBlobDownload(aRes.file, title + " (audio).m4a");
            }, 350);
            flashDownloadResult(video, "✓", "Saved: " + title);
          });
        }

        if (aRes) {
          var vChunks = vRes.chunks;
          var aChunks = aRes.chunks;
          var muxed = capture.muxFmp4Chunks(vChunks, aChunks);
          if (muxed && muxed.size > 0) {
            vChunks.length = 0;
            aChunks.length = 0;
            triggerBlobDownload(muxed, title + ".mp4");
            flashDownloadResult(video, "✓", "Saved: " + title + ".mp4");
            return;
          }
          var vBlob = new Blob(vChunks, { type: "video/mp4" });
          var aBlob = new Blob(aChunks, { type: "audio/mp4" });
          vChunks.length = 0;
          aChunks.length = 0;
          triggerBlobDownload(vBlob, title + ".mp4");
          setTimeout(function () {
            triggerBlobDownload(aBlob, title + " (audio).m4a");
          }, 350);
          flashDownloadResult(video, "✓", "Saved: " + title);
        } else {
          var ext = guessExtFromMimeAndUrl(
            videoTrack.contentType,
            videoTrack.url,
            videoTrack.firstBytes
          );
          if (vRes.mode === "opfs" && opfsApi) {
            opfsApi.scheduleRemove(vRes.name, 180000);
            triggerBlobDownload(vRes.file, title + "." + ext);
          } else {
            var singleBlob = new Blob(vRes.chunks, { type: videoTrack.contentType || "video/mp4" });
            vRes.chunks.length = 0;
            triggerBlobDownload(singleBlob, title + "." + ext);
          }
          flashDownloadResult(video, "✓", "Saved: " + title + "." + ext);
        }
      })
      .catch(function (err) {
        if (aborted) return;
        log("DASH multi-thread download failed, falling back to MSE buffering: " + err, 4);
        video.vsc.downloadJob = null;
        onFallback();
      });
  });
}

// --- HLS (.m3u8) multi-threaded segment downloader (+ AES-128 + OPFS) -------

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
  // Already aligned on MPEG-TS 188-byte packet sync boundary
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) {
    return bytes;
  }
  // Many HLS CDNs disguise .ts segments with a fake PNG/GIF/JPEG header before 0x47.
  // Scan up to 4 KB for a verified 3-packet MPEG-TS sync triplet (0x47 every 188 bytes).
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

function fetchHlsSegmentBytes(seg, keyCache, signal, attempt) {
  var opts = {};
  if (signal) opts.signal = signal;
  if (seg.byteRange) {
    opts.headers = { Range: "bytes=" + seg.byteRange.start + "-" + seg.byteRange.end };
  }

  function getCryptoKey(uri) {
    if (keyCache.has(uri)) return keyCache.get(uri);
    var kOpts = {};
    if (signal) kOpts.signal = signal;
    var p = smartFetch(uri, kOpts)
      .then(function (r) {
        if (!r.ok) throw new Error("Key HTTP " + r.status);
        return r.arrayBuffer();
      })
      .then(function (ab) {
        var keyBytes = safeCopyBytes(ab);
        return crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
      });
    keyCache.set(uri, p);
    return p;
  }

  return smartFetch(seg.url, opts)
    .then(function (resp) {
      if (!resp.ok) throw new Error("Segment HTTP " + resp.status);
      return resp.arrayBuffer();
    })
    .then(function (ab) {
      var segBytes = safeCopyBytes(ab);
      if (!seg.key || seg.key.method !== "AES-128") {
        return segBytes;
      }
      var iv = seg.key.iv || seqToIvBytes(seg.seq);
      return getCryptoKey(seg.key.uri).then(function (cryptoKey) {
        return crypto.subtle
          .decrypt({ name: "AES-CBC", iv: iv }, cryptoKey, segBytes)
          .then(function (plain) {
            return safeCopyBytes(plain);
          });
      });
    })
    .catch(function (err) {
      var safeErr = new Error(String(err && err.message ? err.message : err));
      if (signal && signal.aborted) throw safeErr;
      var tries = attempt || 0;
      if (tries < 2) {
        return new Promise(function (resolve) {
          setTimeout(resolve, tries === 0 ? 400 : 1000);
        }).then(function () {
          return fetchHlsSegmentBytes(seg, keyCache, signal, tries + 1);
        });
      }
      throw safeErr;
    });
}

function tryDownloadHlsMultiThreaded(video, onFallback, skipBackground) {
  var capture = window.__vscCapture;
  if (!capture || typeof capture.getHlsPlaylists !== "function") {
    onFallback();
    return;
  }

  var playlists = capture.getHlsPlaylists();
  if (!playlists || !playlists.length) {
    onFallback();
    return;
  }

  var threads = getDownloadThreads();
  var aborted = false;
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  var signal = controller ? controller.signal : null;

  video.vsc.downloadJob = {
    cancel: function () {
      aborted = true;
      if (controller) {
        try {
          controller.abort();
        } catch (e) {}
      }
      video.vsc.downloadJob = null;
      setDownloadButtonState(video, "idle", "↓", "Download video");
    }
  };

  var startTag = threads > 1 ? threads + "× 0%" : "0%";
  setDownloadButtonState(
    video,
    "active",
    startTag,
    "Resolving HLS playlist (" + threads + " threads)... Click to cancel"
  );

  if (tc.settings.backgroundDownload && !skipBackground) {
    resolveVideoTitle(video).then(function (title) {
      if (aborted) return;
      var plainPlaylists = playlists.map(function (p) {
        return {
          url: String(p.url || ""),
          text: typeof p.text === "string" ? p.text : null,
          isMedia: Boolean(p.isMedia)
        };
      });
      var bgHlsJob = {
        kind: "hls",
        title: title,
        threads: threads,
        useOpfs: Boolean(tc.settings.opfsDownload),
        referer: location.origin + location.pathname + location.search,
        origin: location.origin,
        playlists: plainPlaylists
      };
      var fallbackToInPageHls = function () {
        log("Background HLS failed; retrying with in-page multi-threaded HLS", 4);
        tryDownloadHlsMultiThreaded(video, onFallback, true);
      };
      if (!startBackgroundDownloadJob(video, bgHlsJob, fallbackToInPageHls)) {
        video.vsc.downloadJob = null;
        fallbackToInPageHls();
      }
    });
    return;
  }

  function loadPlaylistText(item) {
    if (item.text) return Promise.resolve({ url: item.url, text: item.text });
    var opts = {};
    if (signal) opts.signal = signal;
    return smartFetch(item.url, opts).then(function (r) {
      if (!r.ok) throw new Error("Playlist HTTP " + r.status);
      return r.text().then(function (t) {
        return { url: r.url || item.url, text: t };
      });
    });
  }

  function resolveMediaPlaylists() {
    // Prefer master playlist if available so we detect separate audio renditions (#EXT-X-MEDIA:TYPE=AUDIO)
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

  function downloadHlsTrackToOpfsOrMemory(media, trackThreads, opfsApi, prefix, onSegDone) {
    var segments = media.segments;
    var totalSegs = segments.length;
    var maxSkips = Math.max(2, Math.floor(totalSegs * 0.05));
    var skippedSegs = 0;
    var ext = media.ext || "ts";
    var keyCache = new Map();
    var tempPromise = opfsApi ? opfsApi.createTempFile(prefix) : Promise.resolve(null);

    return tempPromise.then(function (temp) {
      if (aborted) {
        if (temp) {
          try {
            temp.writable.abort().catch(function () {});
          } catch (e) {}
          opfsApi.removeFile(temp.name);
        }
        throw new Error("Aborted");
      }

      var useOpfs = Boolean(temp);
      var nextIdx = 0;
      var nextWriteIdx = 0;
      var pending = new Map();
      var memResults = useOpfs ? null : new Array(totalSegs);
      var writeChain = Promise.resolve();

      function flushOrderedToOpfs() {
        while (pending.has(nextWriteIdx)) {
          var segBytes = pending.get(nextWriteIdx);
          pending.delete(nextWriteIdx);
          nextWriteIdx++;
          if (segBytes && segBytes.byteLength > 0) {
            (function (chunk) {
              writeChain = writeChain.then(function () {
                if (aborted) return;
                return opfsApi.write(temp.writable, chunk);
              });
            })(segBytes);
          }
        }
      }

      function runWorker() {
        if (aborted) return Promise.reject(new Error("Aborted"));
        if (nextIdx >= totalSegs) return Promise.resolve();
        var idx = nextIdx++;
        return fetchHlsSegmentBytes(segments[idx], keyCache, signal, 0)
          .catch(function (err) {
            if (aborted) throw err;
            var msg = String(err && err.message ? err.message : err);
            if (
              (msg.indexOf("Segment HTTP 404") !== -1 || msg.indexOf("Segment HTTP 410") !== -1) &&
              !segments[idx].isMap &&
              skippedSegs < maxSkips
            ) {
              skippedSegs++;
              return new Uint8Array(0);
            }
            throw new Error(msg);
          })
          .then(function (bytes) {
            if (aborted) throw new Error("Aborted");
            if (bytes.byteLength > 0) {
              var segIsFmp4 = isFmp4Bytes(bytes);
              if (idx === 0 && ext === "ts" && segIsFmp4) {
                ext = "mp4";
              }
              if (ext === "ts" && !segIsFmp4) {
                bytes = stripTsLeadingGarbage(bytes);
              }
            }
            if (onSegDone) onSegDone();

            if (useOpfs) {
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

      var workerCount = Math.min(Math.max(1, trackThreads), totalSegs);
      var workers = [];
      for (var w = 0; w < workerCount; w++) {
        workers.push(runWorker());
      }

      return Promise.all(workers)
        .then(function () {
          if (aborted) throw new Error("Aborted");
          if (useOpfs) {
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
          }
          return { mode: "memory", chunks: memResults, ext: ext };
        })
        .catch(function (err) {
          if (temp) {
            try {
              temp.writable.abort().catch(function () {});
            } catch (e) {}
            opfsApi.removeFile(temp.name);
          }
          throw err;
        });
    });
  }

  resolveMediaPlaylists()
    .then(function (resolved) {
      if (aborted) return;
      var vMedia = resolved && resolved.video;
      var aMedia = resolved && resolved.audio;
      if (
        !vMedia ||
        vMedia.isMaster ||
        vMedia.unsupportedEncryption ||
        !vMedia.segments ||
        !vMedia.segments.length ||
        (!vMedia.hasEndList && !vMedia.isVod)
      ) {
        log("HLS playlist unsuitable for direct multi-thread download, falling back to MSE", 4);
        video.vsc.downloadJob = null;
        onFallback();
        return;
      }

      var hasAudio = Boolean(
        aMedia &&
          !aMedia.isMaster &&
          !aMedia.unsupportedEncryption &&
          aMedia.segments &&
          aMedia.segments.length
      );
      var grandTotalSegs = vMedia.segments.length + (hasAudio ? aMedia.segments.length : 0);
      var doneCount = 0;
      var isAndroid = /Android/i.test(navigator.userAgent || "");
      var opfsApi = !isAndroid && tc.settings.opfsDownload && capture.opfs ? capture.opfs : null;

      function onSegDone() {
        doneCount++;
        var pct = Math.min(99, Math.round((doneCount / grandTotalSegs) * 100));
        var tag = threads > 1 ? threads + "× " + pct + "%" : pct + "%";
        setDownloadButtonState(
          video,
          "active",
          tag,
          "HLS " + pct + "% (" + doneCount + "/" + grandTotalSegs + ", " + threads + " threads)... Click to cancel"
        );
      }

      log(
        "HLS multi-thread start: videoSegs=" +
          vMedia.segments.length +
          ", audioSegs=" +
          (hasAudio ? aMedia.segments.length : 0) +
          ", ext=" +
          vMedia.ext +
          ", threads=" +
          threads +
          ", opfs=" +
          Boolean(opfsApi),
        4
      );

      var audioThreads = hasAudio ? Math.min(2, Math.max(1, Math.floor(threads / 3))) : 0;
      var videoThreads = Math.max(1, threads - audioThreads);

      var pV = downloadHlsTrackToOpfsOrMemory(vMedia, videoThreads, opfsApi, "hls_v", onSegDone);
      var pA = hasAudio
        ? downloadHlsTrackToOpfsOrMemory(aMedia, audioThreads, opfsApi, "hls_a", onSegDone)
        : Promise.resolve(null);

      return Promise.all([pV, pA, resolveVideoTitle(video)]).then(function (res) {
        var vRes = res[0];
        var aRes = res[1];
        var title = res[2];
        if (aborted) {
          if (opfsApi) {
            if (vRes && vRes.mode === "opfs") opfsApi.removeFile(vRes.name);
            if (aRes && aRes.mode === "opfs") opfsApi.removeFile(aRes.name);
          }
          return;
        }
        video.vsc.downloadJob = null;

        // Separate video + audio fMP4 HLS -> lossless mux into one .mp4!
        if (aRes && vRes.mode === "opfs" && aRes.mode === "opfs" && opfsApi) {
          setDownloadButtonState(video, "active", "Mux", "Merging HLS video & audio on disk...");
          return opfsApi.muxFmp4FilesToOpfs(vRes.file, aRes.file).then(function (muxed) {
            if (muxed && muxed.file && muxed.file.size > 0) {
              opfsApi.removeFile(vRes.name);
              opfsApi.removeFile(aRes.name);
              opfsApi.scheduleRemove(muxed.name, 180000);
              triggerBlobDownload(muxed.file, title + ".mp4");
              flashDownloadResult(video, "✓", "Saved: " + title + ".mp4");
              return;
            }
            opfsApi.scheduleRemove(vRes.name, 180000);
            opfsApi.scheduleRemove(aRes.name, 180000);
            triggerBlobDownload(vRes.file, title + "." + vRes.ext);
            setTimeout(function () {
              triggerBlobDownload(aRes.file, title + " (audio)." + (aRes.ext === "mp4" ? "m4a" : aRes.ext));
            }, 350);
            flashDownloadResult(video, "✓", "Saved: " + title);
          });
        }

        if (aRes && vRes.mode === "memory" && aRes.mode === "memory") {
          var muxedBlob = capture.muxFmp4Chunks(vRes.chunks, aRes.chunks);
          if (muxedBlob && muxedBlob.size > 0) {
            vRes.chunks.length = 0;
            aRes.chunks.length = 0;
            triggerBlobDownload(muxedBlob, title + ".mp4");
            flashDownloadResult(video, "✓", "Saved: " + title + ".mp4");
            return;
          }
          var vBlob = new Blob(vRes.chunks, { type: vRes.ext === "mp4" ? "video/mp4" : "video/mp2t" });
          var aBlob = new Blob(aRes.chunks, { type: "audio/mp4" });
          vRes.chunks.length = 0;
          aRes.chunks.length = 0;
          triggerBlobDownload(vBlob, title + "." + vRes.ext);
          setTimeout(function () {
            triggerBlobDownload(aBlob, title + " (audio).m4a");
          }, 350);
          flashDownloadResult(video, "✓", "Saved: " + title);
          return;
        }

        // Single muxed HLS track (.ts or .mp4)
        var finalExt = vRes.ext || "ts";
        if (vRes.mode === "opfs" && opfsApi) {
          opfsApi.scheduleRemove(vRes.name, 180000);
          triggerBlobDownload(vRes.file, title + "." + finalExt);
        } else {
          var mime = finalExt === "mp4" ? "video/mp4" : "video/mp2t";
          var blob = new Blob(vRes.chunks, { type: mime });
          vRes.chunks.length = 0;
          triggerBlobDownload(blob, title + "." + finalExt);
        }
        flashDownloadResult(video, "✓", "Saved: " + title + "." + finalExt);
      });
    })
    .catch(function (err) {
      if (aborted) return;
      log("HLS multi-thread download failed, falling back to MSE recording: " + err, 4);
      showMobileToast("HLS failed -> MSE fallback: " + err, true);
      video.vsc.downloadJob = null;
      onFallback();
    });
}

if (chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || message.type !== "vscTriggerDownload") return;
    if (!tc.mediaElements || !tc.mediaElements.length) return;

    var capture = window.__vscCapture;
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < tc.mediaElements.length; i++) {
      var v = tc.mediaElements[i];
      if (!v || !v.vsc) continue;
      var src = v.currentSrc || v.src || "";
      var info = capture ? capture.getCaptureInfo(v) : null;
      if (!src && (!info || !info.hasMediaSource)) continue;
      var rect = v.getBoundingClientRect ? v.getBoundingClientRect() : { width: 0, height: 0 };
      var area = Math.max(0, rect.width * rect.height);
      var score =
        (v.paused ? 0 : 100000000) +
        (v.readyState > 0 ? 10000000 : 0) +
        (info && info.hasMediaSource ? 1000000 : 0) +
        area;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }

    if (!best) return; // Let other frames (e.g. video iframes) handle it
    downloadVideo(best);
    sendResponse({ ok: true });
    return true;
  });
}

function downloadVideo(video) {
  if (!video || !video.vsc) return;

  // Clicking again while active: save what's captured so far (MSE) or cancel (direct/DASH/HLS fetch).
  if (video.vsc.downloadJob) {
    video.vsc.downloadJob.cancel(true);
    return;
  }

  var src = video.currentSrc || video.src || "";
  var capture = window.__vscCapture;
  var info = capture ? capture.getCaptureInfo(video) : null;

  log("downloadVideo: src=" + src + ", hasMediaSource=" + Boolean(info && info.hasMediaSource) + ", tracks=" + (info ? info.trackCount : 0), 4);

  // 1. Direct progressive video (non-blob URL without MSE)
  if (src && src.indexOf("blob:") !== 0 && (!info || !info.hasMediaSource)) {
    log("downloadVideo: taking direct progressive path", 4);
    downloadDirectVideo(video, src);
    return;
  }

  if (!capture || !info || !info.hasMediaSource) {
    log("downloadVideo: no MediaSource detected", 4);
    flashDownloadResult(video, "!", "No video stream detected yet");
    return;
  }

  // 2. HLS .m3u8 playlists FIRST (so fMP4 HLS .m4s segments are never mistaken for single-file DASH!)
  // 3. DASH single-file Range URLs (e.g. Bilibili .m4s): multi-threaded Range + lossless fMP4 mux
  // 4. Fallback: on-demand MSE recording
  var hasHls =
    typeof capture.getHlsPlaylists === "function" && capture.getHlsPlaylists().length > 0;
  if (hasHls) {
    tryDownloadHlsMultiThreaded(video, function () {
      log("downloadVideo: falling back to on-demand MSE recording", 4);
      startMseAcceleratedBuffering(video);
    });
    return;
  }

  tryDownloadDashMultiThreaded(video, info, function () {
    log("downloadVideo: falling back to on-demand MSE recording", 4);
    startMseAcceleratedBuffering(video);
  });
}

function startMseAcceleratedBuffering(video) {
  var capture = window.__vscCapture;
  var duration = video.duration;

  if (!capture || typeof capture.startRecording !== "function" || !capture.startRecording(video)) {
    flashDownloadResult(video, "!", "Unable to start stream capture");
    return;
  }

  var origState = {
    currentTime: video.currentTime,
    paused: video.paused,
    muted: video.muted,
    playbackRate: video.playbackRate
  };

  var lastBytes = 0;
  var lastCovered = 0;
  var lastProgressAt = Date.now();
  var lastSeekAt = Date.now();
  var finished = false;
  var tickId = null;

  function finishAndRestore(shouldSave) {
    if (finished) return;
    finished = true;
    if (tickId !== null) {
      clearInterval(tickId);
      tickId = null;
    }
    video.vsc.downloadJob = null;
    try {
      capture.restoreBuffer();
    } catch (e) {}

    // Build & save before restoring playback (saveMseCapturedTracks frees chunks immediately)
    if (shouldSave) {
      saveMseCapturedTracks(video);
    } else {
      try {
        capture.stopRecording(video);
      } catch (e) {}
      setDownloadButtonState(
        video,
        "idle",
        "↓",
        "Download video"
      );
    }

    // Restore player state cleanly
    try {
      video.muted = origState.muted;
      video.playbackRate = origState.playbackRate;
      video.currentTime = origState.currentTime;
      if (origState.paused) {
        video.pause();
      } else {
        var p = video.play();
        if (p && typeof p.catch === "function") p.catch(function () {});
      }
    } catch (e) {}
  }

  video.vsc.downloadJob = {
    cancel: function (saveNow) {
      finishAndRestore(Boolean(saveNow));
    }
  };

  setDownloadButtonState(
    video,
    "active",
    "0%",
    "Caching stream (0%)... Click again to save now"
  );

  try {
    capture.boostBuffer((isFinite(duration) && duration > 0 ? duration : 3600) + 60);
  } catch (e) {}
  try {
    video.muted = true;
    video.currentTime = 0;
  } catch (e) {}

  tickId = setInterval(function () {
    if (finished) return;
    var now = Date.now();
    var curInfo = capture.getCaptureInfo(video);
    var curDuration = video.duration;
    var curCov = analyzeCoverage(curInfo.capturedRanges, curDuration);

    if (curInfo.totalBytes > lastBytes || curCov.covered > lastCovered + 0.25) {
      lastBytes = curInfo.totalBytes;
      lastCovered = curCov.covered;
      lastProgressAt = now;
    }

    setDownloadButtonState(
      video,
      "active",
      curCov.pct + "%",
      "Caching stream (" + curCov.pct + "%)... Click again to save now"
    );

    var done =
      !curInfo.anyUpdating &&
      curInfo.totalBytes > 0 &&
      (curCov.isComplete ||
        (curInfo.readyState === "ended" && curCov.covered >= curDuration - 1.5));

    if (done) {
      finishAndRestore(true);
      return;
    }

    var stalledMs = now - lastProgressAt;

    // Pump the buffer by seeking to the first unbuffered gap when the player slows or hits MSE window cap.
    if (curCov.firstGap) {
      var targetTime = Math.min(
        Math.max(0, curCov.firstGap.start - 0.5),
        Math.max(0, curDuration - 0.5)
      );
      var farFromGap = Math.abs(video.currentTime - targetTime) > 2.0;

      if (
        (farFromGap &&
          (stalledMs > 700 ||
            (now - lastSeekAt > 1500 && curCov.firstGap.start - video.currentTime > 12))) ||
        (curInfo.totalBytes === 0 && stalledMs > 1500 && now - lastSeekAt > 2000)
      ) {
        try {
          // If already near targetTime and still 0 bytes, nudge slightly so HLS/MSE triggers a fresh seek
          video.currentTime =
            !farFromGap && curInfo.totalBytes === 0 ? Math.min(targetTime + 0.1, curDuration) : targetTime;
          lastSeekAt = now;
        } catch (e) {}
      }

      // Some players only fetch segments while playing; kick-start muted playback if stalled.
      if (video.paused && stalledMs > 1200) {
        try {
          var playPromise = video.play();
          if (playPromise && typeof playPromise.catch === "function") {
            playPromise.catch(function () {});
          }
        } catch (e) {}
      }
    }

    // Safety timeout: if completely stalled for 15s, save what we have.
    if (stalledMs > 15000) {
      log("On-demand caching stalled for 15s; saving captured segments", 4);
      finishAndRestore(true);
    }
  }, 400);
}
