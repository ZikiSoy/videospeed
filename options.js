var regStrip = /^[\r\t\f\v ]+|[\r\t\f\v ]+$/gm;

var tcDefaults = {
  speed: 1.0, // default:
  displayKeyCode: 86, // default: V
  rememberSpeed: false, // default: false
  audioBoolean: false, // default: false
  startHidden: false, // default: false
  forceLastSavedSpeed: false, //default: false
  enabled: true, // default enabled
  debugLogging: false, // default: false
  controllerOpacity: 0.3, // default: 0.3
  videoCacheTime: 10, // default: 10 minutes cache
  backgroundDownload: true, // default: run multi-threaded downloads in background script
  multiThreadDownload: true, // default: enabled
  downloadThreads: 4, // default: 4 concurrent Range threads
  opfsDownload: true, // experimental: OPFS disk staging for large downloads
  keyBindings: [
    { action: "display", key: 86, value: 0, force: false, predefined: true }, // V
    { action: "slower", key: 83, value: 0.1, force: false, predefined: true }, // S
    { action: "faster", key: 68, value: 0.1, force: false, predefined: true }, // D
    { action: "rewind", key: 90, value: 10, force: false, predefined: true }, // Z
    { action: "advance", key: 88, value: 10, force: false, predefined: true }, // X
    { action: "reset", key: 82, value: 1, force: false, predefined: true }, // R
    { action: "fast", key: 71, value: 1.8, force: false, predefined: true }, // G
    { action: "resetRatio", key: 65, value: 0, force: false, predefined: true }, // A
    { action: "pause", key: 75, value: 0, force: false, predefined: true } // K
  ],
  blacklist: `www.instagram.com
    twitter.com
    imgur.com
    teams.microsoft.com
  `.replace(regStrip, "")
};

var keyBindings = [];

var keyCodeAliases = {
  0: "null",
  null: "null",
  undefined: "null",
  32: "Space",
  37: "Left",
  38: "Up",
  39: "Right",
  40: "Down",
  96: "Num 0",
  97: "Num 1",
  98: "Num 2",
  99: "Num 3",
  100: "Num 4",
  101: "Num 5",
  102: "Num 6",
  103: "Num 7",
  104: "Num 8",
  105: "Num 9",
  106: "Num *",
  107: "Num +",
  109: "Num -",
  110: "Num .",
  111: "Num /",
  112: "F1",
  113: "F2",
  114: "F3",
  115: "F4",
  116: "F5",
  117: "F6",
  118: "F7",
  119: "F8",
  120: "F9",
  121: "F10",
  122: "F11",
  123: "F12",
  186: ";",
  188: "<",
  189: "-",
  187: "+",
  190: ">",
  191: "/",
  192: "~",
  219: "[",
  220: "\\",
  221: "]",
  222: "'",
  59:  ";",
  61:  "+",
  173: "-",
};

function recordKeyPress(e) {
  if (
    (e.keyCode >= 48 && e.keyCode <= 57) || // Numbers 0-9
    (e.keyCode >= 65 && e.keyCode <= 90) || // Letters A-Z
    keyCodeAliases[e.keyCode] // Other character keys
  ) {
    e.target.value =
      keyCodeAliases[e.keyCode] || String.fromCharCode(e.keyCode);
    e.target.keyCode = e.keyCode;

    e.preventDefault();
    e.stopPropagation();
  } else if (e.keyCode === 8) {
    // Clear input when backspace pressed
    e.target.value = "";
  } else if (e.keyCode === 27) {
    // When esc clicked, clear input
    e.target.value = "null";
    e.target.keyCode = null;
  }
}

function inputFilterNumbersOnly(e) {
  var char = String.fromCharCode(e.keyCode);
  if (!/[\d\.]$/.test(char) || !/^\d+(\.\d*)?$/.test(e.target.value + char)) {
    e.preventDefault();
    e.stopPropagation();
  }
}

function inputFocus(e) {
  e.target.value = "";
}

function inputBlur(e) {
  e.target.value =
    keyCodeAliases[e.target.keyCode] || String.fromCharCode(e.target.keyCode);
}

function updateShortcutInputText(inputId, keyCode) {
  document.getElementById(inputId).value =
    keyCodeAliases[keyCode] || String.fromCharCode(keyCode);
  document.getElementById(inputId).keyCode = keyCode;
}

function updateCustomShortcutInputText(inputItem, keyCode) {
  inputItem.value = keyCodeAliases[keyCode] || String.fromCharCode(keyCode);
  inputItem.keyCode = keyCode;
}

// List of custom actions for which customValue should be disabled
var customActionsNoValues = ["pause", "muted", "mark", "jump", "display", "resetRatio", "download"];

function appendOption(select, value, label) {
  var option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}

function add_shortcut() {
  var div = document.createElement("div");
  div.setAttribute("class", "row customs");

  var customDo = document.createElement("select");
  customDo.classList.add("customDo");
  [
    ["slower", "Decrease speed"],
    ["faster", "Increase speed"],
    ["rewind", "Rewind"],
    ["advance", "Advance"],
    ["reset", "Reset speed"],
    ["fast", "Preferred speed"],
    ["resetRatio", "Reset video ratio"],
    ["muted", "Mute"],
    ["pause", "Pause"],
    ["mark", "Set marker"],
    ["jump", "Jump to marker"],
    ["download", "Download buffered video"],
    ["display", "Show/hide controller"]
  ].forEach(function (item) {
    appendOption(customDo, item[0], item[1]);
  });
  div.appendChild(customDo);

  var customKey = document.createElement("input");
  customKey.classList.add("customKey");
  customKey.type = "text";
  customKey.placeholder = "press a key";
  div.appendChild(customKey);

  var customValue = document.createElement("input");
  customValue.classList.add("customValue");
  customValue.type = "text";
  customValue.placeholder = "value (0.10)";
  div.appendChild(customValue);

  var customForce = document.createElement("select");
  customForce.classList.add("customForce");
  appendOption(customForce, "false", "Let website shortcuts also run");
  appendOption(customForce, "true", "Block website shortcuts");
  var customForceLabel = document.createElement("label");
  customForceLabel.classList.add("forceLabel");
  customForceLabel.textContent = "Website keys";
  div.appendChild(customForceLabel);
  div.appendChild(customForce);

  var removeButton = document.createElement("button");
  removeButton.classList.add("removeParent");
  removeButton.textContent = "X";
  div.appendChild(removeButton);

  var customs_element = document.getElementById("customs");
  customs_element.insertBefore(
    div,
    customs_element.children[customs_element.childElementCount - 1]
  );
}

function createKeyBindings(item) {
  const action = item.querySelector(".customDo").value;
  const key = item.querySelector(".customKey").keyCode;
  const value = Number(item.querySelector(".customValue").value);
  const force = item.querySelector(".customForce").value;
  const predefined = !!item.id; //item.id ? true : false;

  keyBindings.push({
    action: action,
    key: key,
    value: value,
    force: force,
    predefined: predefined
  });
}

// Validates settings before saving
function validate() {
  var valid = true;
  var status = document.getElementById("status");
  document
    .getElementById("blacklist")
    .value.split("\n")
    .forEach((match) => {
      match = match.replace(regStrip, "");
      if (match.startsWith("/")) {
        try {
          var regexp = new RegExp(match);
        } catch (err) {
          status.textContent =
            "Error: Invalid blacklist regex: " + match + ". Unable to save";
          valid = false;
          return;
        }
      }
    });
  return valid;
}

// Saves options to chrome.storage
function save_options() {
  if (validate() === false) {
    return;
  }
  keyBindings = [];
  Array.from(document.querySelectorAll(".customs")).forEach((item) =>
    createKeyBindings(item)
  ); // Remove added shortcuts

  var rememberSpeed = document.getElementById("rememberSpeed").checked;
  var forceLastSavedSpeed = document.getElementById("forceLastSavedSpeed").checked;
  var audioBoolean = document.getElementById("audioBoolean").checked;
  var enabled = document.getElementById("enabled").checked;
  var debugLogging = document.getElementById("debugLogging").checked;
  var startHidden = document.getElementById("startHidden").checked;
  var controllerOpacity = document.getElementById("controllerOpacity").value;
  var videoCacheTime = Number(document.getElementById("videoCacheTime").value);
  var backgroundDownload = document.getElementById("backgroundDownload").checked;
  var multiThreadDownload = document.getElementById("multiThreadDownload").checked;
  var downloadThreads = Number(document.getElementById("downloadThreads").value);
  if (!isFinite(downloadThreads) || downloadThreads < 1) downloadThreads = 1;
  if (downloadThreads > 16) downloadThreads = 16;
  downloadThreads = Math.round(downloadThreads);
  var opfsDownload = document.getElementById("opfsDownload").checked;
  var blacklist = document.getElementById("blacklist").value;

  chrome.storage.sync.remove([
    "resetSpeed",
    "speedStep",
    "fastSpeed",
    "rewindTime",
    "advanceTime",
    "resetKeyCode",
    "slowerKeyCode",
    "fasterKeyCode",
    "rewindKeyCode",
    "advanceKeyCode",
    "fastKeyCode"
  ]);
  chrome.storage.sync.set(
    {
      rememberSpeed: rememberSpeed,
      forceLastSavedSpeed: forceLastSavedSpeed,
      audioBoolean: audioBoolean,
      enabled: enabled,
      debugLogging: debugLogging,
      startHidden: startHidden,
      controllerOpacity: controllerOpacity,
      videoCacheTime: isNaN(videoCacheTime) ? 10 : videoCacheTime,
      backgroundDownload: backgroundDownload,
      multiThreadDownload: multiThreadDownload,
      downloadThreads: downloadThreads,
      opfsDownload: opfsDownload,
      keyBindings: keyBindings,
      blacklist: blacklist.replace(regStrip, "")
    },
    function () {
      // Update status to let user know options were saved.
      var status = document.getElementById("status");
      status.textContent = "Options saved";
      setTimeout(function () {
        status.textContent = "";
      }, 1000);
    }
  );
}

// Restores options from chrome.storage
function restore_options() {
  chrome.storage.sync.get(tcDefaults, function (storage) {
    document.getElementById("rememberSpeed").checked = storage.rememberSpeed;
    document.getElementById("forceLastSavedSpeed").checked = storage.forceLastSavedSpeed;
    document.getElementById("audioBoolean").checked = storage.audioBoolean;
    document.getElementById("enabled").checked = storage.enabled;
    document.getElementById("debugLogging").checked = storage.debugLogging;
    document.getElementById("startHidden").checked = storage.startHidden;
    document.getElementById("controllerOpacity").value =
      storage.controllerOpacity;
    document.getElementById("videoCacheTime").value =
      storage.videoCacheTime !== undefined ? storage.videoCacheTime : 10;
    document.getElementById("backgroundDownload").checked =
      storage.backgroundDownload !== undefined ? Boolean(storage.backgroundDownload) : true;
    var mtChecked =
      storage.multiThreadDownload !== undefined ? Boolean(storage.multiThreadDownload) : true;
    document.getElementById("multiThreadDownload").checked = mtChecked;
    document.getElementById("downloadThreads").value =
      storage.downloadThreads !== undefined ? storage.downloadThreads : 4;
    document.getElementById("downloadThreads").disabled = !mtChecked;
    document.getElementById("opfsDownload").checked =
      storage.opfsDownload !== undefined ? Boolean(storage.opfsDownload) : true;
    document.getElementById("blacklist").value = storage.blacklist;

    // ensure that there is a "display" binding for upgrades from versions that had it as a separate binding
    if (storage.keyBindings.filter((x) => x.action == "display").length == 0) {
      storage.keyBindings.push({
        action: "display",
        value: 0,
        force: false,
        predefined: true
      });
    }

    // ensure that there is a "resetRatio" binding for upgrades from versions without it
    if (storage.keyBindings.filter((x) => x.action == "resetRatio").length == 0) {
      storage.keyBindings.push({
        action: "resetRatio",
        key: 65,
        value: 0,
        force: false,
        predefined: true
      });
    }

    // ensure that there is a "pause" binding for upgrades from versions without it
    if (storage.keyBindings.filter((x) => x.action == "pause").length == 0) {
      storage.keyBindings.push({
        action: "pause",
        key: 75,
        value: 0,
        force: false,
        predefined: true
      });
    }

    for (let i in storage.keyBindings) {
      var item = storage.keyBindings[i];
      if (item.predefined) {
        //do predefined ones because their value needed for overlay
        // document.querySelector("#" + item["action"] + " .customDo").value = item["action"];
        if (item["action"] == "display" && typeof item["key"] === "undefined") {
          item["key"] = storage.displayKeyCode || tcDefaults.displayKeyCode; // V
        }

        if (customActionsNoValues.includes(item["action"]))
          document.querySelector(
            "#" + item["action"] + " .customValue"
          ).disabled = true;

        updateCustomShortcutInputText(
          document.querySelector("#" + item["action"] + " .customKey"),
          item["key"]
        );
        document.querySelector("#" + item["action"] + " .customValue").value =
          item["value"];
        document.querySelector("#" + item["action"] + " .customForce").value =
          item["force"];
      } else {
        // new ones
        add_shortcut();
        const dom = document.querySelector(".customs:last-of-type");
        dom.querySelector(".customDo").value = item["action"];

        if (customActionsNoValues.includes(item["action"]))
          dom.querySelector(".customValue").disabled = true;

        updateCustomShortcutInputText(
          dom.querySelector(".customKey"),
          item["key"]
        );
        dom.querySelector(".customValue").value = item["value"];
        dom.querySelector(".customForce").value = item["force"];
      }
    }
  });
}

function restore_defaults() {
  chrome.storage.sync.set(tcDefaults, function () {
    restore_options();
    document
      .querySelectorAll(".removeParent")
      .forEach((button) => button.click()); // Remove added shortcuts
    // Update status to let user know options were saved.
    var status = document.getElementById("status");
    status.textContent = "Default options restored";
    setTimeout(function () {
      status.textContent = "";
    }, 1000);
  });
}

document.addEventListener("DOMContentLoaded", function () {
  restore_options();

  document.getElementById("save").addEventListener("click", save_options);
  document.getElementById("add").addEventListener("click", add_shortcut);
  document.getElementById("restore").addEventListener("click", restore_defaults);
  document.getElementById("multiThreadDownload").addEventListener("change", function (e) {
    document.getElementById("downloadThreads").disabled = !e.target.checked;
  });

  function eventCaller(event, className, funcName) {
    if (!event.target.classList || !event.target.classList.contains(className)) {
      return;
    }
    funcName(event);
  }

  document.addEventListener("keypress", (event) => {
    eventCaller(event, "customValue", inputFilterNumbersOnly);
  });
  document.addEventListener("focus", (event) => {
    eventCaller(event, "customKey", inputFocus);
  });
  document.addEventListener("blur", (event) => {
    eventCaller(event, "customKey", inputBlur);
  });
  document.addEventListener("keydown", (event) => {
    eventCaller(event, "customKey", recordKeyPress);
  });
  document.addEventListener("click", (event) => {
    eventCaller(event, "removeParent", function () {
      event.target.parentNode.remove();
    });
  });
  document.addEventListener("change", (event) => {
    eventCaller(event, "customDo", function () {
      if (customActionsNoValues.includes(event.target.value)) {
        event.target.nextElementSibling.nextElementSibling.disabled = true;
        event.target.nextElementSibling.nextElementSibling.value = 0;
      } else {
        event.target.nextElementSibling.nextElementSibling.disabled = false;
      }
    });
  });
});
