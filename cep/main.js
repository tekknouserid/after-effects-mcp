/*
 * MCP Bridge - HTML (CEP) panel for After Effects.
 *
 * Why this exists: the old ScriptUI panel polled for commands by running an
 * ExtendScript timer (app.scheduleTask) 4 times a second. After Effects refuses
 * to run ANY script while a modal dialog is open (Composition Settings, Save As,
 * missing fonts, ...) and pops "Cannot run a script while a modal dialog is
 * waiting for response". That alert is itself modal, it froze the bridge, and AE
 * stopped the timer for good.
 *
 * This panel polls the bridge folder from JavaScript (Node fs), which never
 * touches AE's script engine. It only calls into ExtendScript when a command is
 * actually waiting, so with no MCP activity a dialog can never trigger the error.
 * If a command arrives while a dialog IS open, AE refuses it once; the panel
 * records that in the heartbeat so the server can say "a dialog is open in AE"
 * instead of a bare timeout, and it does not retry (a retry would pop the alert
 * again).
 *
 * The command implementations are shared with the ScriptUI panel: host.jsx loads
 * mcp-bridge-auto.jsx in headless mode and exposes mcpHeadlessRunPending().
 */
(function () {
  "use strict";

  var POLL_MS = 250;
  var HEARTBEAT_MS = 2000;
  var INFLIGHT_GIVEUP_MS = 10 * 60 * 1000; // AE never answered: free the slot
  var MAX_LOG = 150;

  function createRunner(deps) {
    var fs = deps.fs, path = deps.path, os = deps.os, env = deps.env || {};
    var evalScript = deps.evalScript; // (script, cb(resultString))
    var now = deps.now || function () { return Date.now(); };
    var ui = deps.ui || { status: function () {}, log: function () {} };
    var jsxPath = deps.jsxPath;

    var st = {
      autoRun: deps.autoRun !== false,
      loaded: false,
      loading: false,
      bridgeVersion: null,
      inFlight: null, // { commandId, command, since }
      lastError: null, // { commandId, message, t }
      lastSeenId: "",
      lastHeartbeat: 0,
      lastCmdMtime: -1,
      lastCompleted: null,
      timer: null
    };

    function bridgeDir() {
      if (env.AE_MCP_BRIDGE_DIR) return env.AE_MCP_BRIDGE_DIR;
      if (env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, "ae-mcp-bridge");
      return path.join(os.homedir(), "Documents", "ae-mcp-bridge");
    }
    function file(name) { return path.join(bridgeDir(), name); }
    function readJson(name) {
      try { return JSON.parse(fs.readFileSync(file(name), "utf8")); } catch (e) { return null; }
    }
    function writeJson(name, obj) {
      try {
        var dir = bridgeDir();
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        var tmp = file(name) + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(obj));
        try { fs.renameSync(tmp, file(name)); }
        catch (e) { fs.writeFileSync(file(name), JSON.stringify(obj)); }
      } catch (e2) { /* best effort */ }
    }

    function refreshStatus() {
      if (!st.autoRun) return ui.status("busy", "Paused", "Auto-run is off: commands are not run.");
      if (st.inFlight) {
        var secs = Math.round((now() - st.inFlight.since) / 1000);
        return ui.status("busy", "Running: " + st.inFlight.command,
          secs >= 3 ? "Waiting " + secs + "s for After Effects (a dialog open, or AE busy rendering)." : "");
      }
      if (!st.loaded) return ui.status("err", "Bridge not loaded", "Will load when the next command arrives, or click Reload bridge.");
      var sub = "Bridge " + (st.bridgeVersion || "?") + " - folder: " + bridgeDir();
      if (st.lastError) sub = "Last problem: " + st.lastError.message;
      ui.status("ok", "Ready", sub);
    }

    function heartbeat(force) {
      var t = now();
      if (!force && t - st.lastHeartbeat < HEARTBEAT_MS) return;
      st.lastHeartbeat = t;
      writeJson("ae_mcp_heartbeat.json", {
        t: t,
        host: "cep",
        autoRun: st.autoRun,
        bridgeVersion: st.bridgeVersion,
        loaded: st.loaded,
        inFlight: st.inFlight,
        lastError: st.lastError
      });
    }

    function isScriptRefused(res) {
      // CEP returns this string when ExtendScript could not run at all
      // (e.g. AE has a modal dialog open).
      return typeof res !== "string" || res === "EvalScript error." || res.indexOf("EvalScript error") === 0;
    }

    // Top-level ExtendScript (evalScript runs it in the GLOBAL scope), so that
    // $.evalFile defines the bridge's functions and vars globally. Its value is
    // the last expression: "ok:<version>" or "error:<message>".
    function mcpGlobalLoadScript(p) {
      var token = String(now()) + "-" + Math.floor(Math.random() * 1e6);
      var P = JSON.stringify(p), T = JSON.stringify(token);
      // ok() only when the GLOBAL mcpHeadlessRunPending carries this load's token,
      // i.e. it really is the copy we just loaded (not a stale one left behind by
      // the old ScriptUI panel). First try $.evalFile; if that did not land in the
      // global scope, fall back to a top-level eval of the file's source.
      return "$.global.MCP_HEADLESS = true; $.global.__mcpLoadToken = " + T + "; $.global.__mcpLoadResult = '';" +
        "function __mcpIsOurs() { return typeof mcpHeadlessRunPending === 'function' && mcpHeadlessRunPending.__loadToken === " + T + "; }" +
        "try { $.evalFile(new File(" + P + ")); } catch (e1) { $.global.__mcpLoadResult = 'error:' + e1.toString() + (e1.line ? ' (line ' + e1.line + ')' : ''); }" +
        "if (!__mcpIsOurs() && $.global.__mcpLoadResult === '') {" +
        "  try { var __f = new File(" + P + "); __f.encoding = 'UTF-8'; __f.open('r'); var __src = __f.read(); __f.close(); eval(__src); }" +
        "  catch (e2) { $.global.__mcpLoadResult = 'error:' + e2.toString() + (e2.line ? ' (line ' + e2.line + ')' : ''); } }" +
        "if ($.global.__mcpLoadResult === '') { $.global.__mcpLoadResult = __mcpIsOurs() ? ('ok:' + BRIDGE_VERSION) : 'error:the bridge loaded but its functions are not global'; }" +
        "$.global.MCP_HEADLESS = false;" +
        "$.global.__mcpLoadResult;";
    }

    function load(cb) {
      if (st.loading) return;
      st.loading = true;
      var script = mcpGlobalLoadScript(String(jsxPath).replace(/\\/g, "/"));
      evalScript(script, function (res) {
        st.loading = false;
        if (typeof res === "string" && res.indexOf("ok:") === 0) {
          st.loaded = true;
          st.bridgeVersion = res.slice(3);
          ui.log("Bridge " + st.bridgeVersion + " loaded into After Effects.");
        } else {
          st.loaded = false;
          ui.log((isScriptRefused(res)
            ? "After Effects refused to load the bridge (a dialog may be open). Will retry when a command arrives."
            : "Could not load the bridge: " + res), "e");
        }
        refreshStatus();
        heartbeat(true);
        if (cb) cb(st.loaded);
      });
    }

    function dispatch(cmd) {
      st.inFlight = { commandId: cmd.commandId, command: cmd.command, since: now() };
      heartbeat(true);
      refreshStatus();
      var go = function () {
        evalScript("mcpHeadlessRunPending()", function (res) {
          var cur = st.inFlight;
          st.inFlight = null;
          if (isScriptRefused(res)) {
            st.lastError = {
              commandId: cmd.commandId,
              message: "After Effects refused to run '" + cmd.command + "' (usually because a dialog was open).",
              t: now()
            };
            ui.log("AE refused '" + cmd.command + "' - a dialog was probably open. Not retrying.", "e");
          } else if (/mcpHeadlessRunPending|is undefined|not a function/i.test(res)) {
            st.loaded = false;
            st.lastError = { commandId: cmd.commandId, message: "Bridge scripts were not loaded in AE: " + res, t: now() };
            ui.log("Bridge scripts missing in AE (" + res + "). Reloading.", "e");
            st.lastSeenId = ""; // let the same command be tried once more after reload
            load();
          } else {
            var parsed = null;
            try { parsed = JSON.parse(res); } catch (e) { /* ignore */ }
            if (parsed && !parsed.ran && parsed.outcome === "nothing-new" &&
                parsed.commandId !== (cmd.commandId || cmd.timestamp)) {
              // AE ran our entry point but never even read the command: the bridge
              // scripts in AE are in a bad state. Reload them and try once more.
              if (!cmd._retried) {
                ui.log("Bridge in AE did not read '" + cmd.command + "'. Reloading the bridge and retrying once.", "w");
                st.loaded = false;
                cmd._retried = true;
                load(function (okLoad) { if (okLoad) dispatch(cmd); });
                heartbeat(true);
                refreshStatus();
                return;
              }
              st.lastError = { commandId: cmd.commandId, message: "The bridge in After Effects did not read '" + cmd.command + "' even after a reload. Close and reopen the MCP Bridge panel.", t: now() };
              ui.log(st.lastError.message, "e");
              heartbeat(true);
              refreshStatus();
              return;
            }
            var ok = parsed && parsed.ran;
            st.lastCompleted = { commandId: cmd.commandId, t: now() };
            if (st.lastError && st.lastError.commandId !== cmd.commandId) st.lastError = null;
            var took = cur ? ((now() - cur.since) / 1000).toFixed(1) + "s" : "";
            var why = parsed && parsed.outcome === "expired" ? " (started too late - AE was blocked; skipped so it can't run as a surprise edit)"
              : parsed && parsed.outcome === "acked-elsewhere" ? " (already run by the other bridge panel)"
              : parsed && parsed.outcome === "nothing-new" ? " (already handled)" : "";
            ui.log((ok ? "Done: " : "Skipped: ") + cmd.command + " " + took + why, ok ? "" : "w");
          }
          heartbeat(true);
          refreshStatus();
        });
      };
      if (st.loaded) go();
      else load(function (ok) {
        if (ok) go();
        else {
          st.inFlight = null;
          st.lastError = { commandId: cmd.commandId, message: "After Effects refused to load the bridge (a dialog was probably open).", t: now() };
          heartbeat(true);
          refreshStatus();
        }
      });
    }

    function tick() {
      heartbeat(false);
      if (st.inFlight && now() - st.inFlight.since > INFLIGHT_GIVEUP_MS) {
        ui.log("After Effects never answered '" + st.inFlight.command + "'. Freeing the bridge.", "e");
        st.inFlight = null;
        refreshStatus();
      }
      if (st.inFlight) { refreshStatus(); return; }
      var stat;
      try { stat = fs.statSync(file("ae_command.json")); } catch (e) { return; }
      if (stat.mtimeMs === st.lastCmdMtime) return;
      var cmd = readJson("ae_command.json");
      if (!cmd) return; // mid-write; try next tick
      st.lastCmdMtime = stat.mtimeMs;
      var id = cmd.commandId || cmd.timestamp || "";
      if (!id || id === st.lastSeenId) return;
      if (!st.autoRun) return; // leave it; picked up if auto-run is switched back on in time
      st.lastSeenId = id;
      var exp = Number(cmd.expiresAtMs);
      if (exp > 0 && now() > exp) {
        // Expired before we even saw it: never bother AE with it.
        ui.log("Skipped expired command: " + cmd.command, "w");
        return;
      }
      dispatch(cmd);
    }

    function start() {
      // Do not replay whatever command was sitting in the folder before we started.
      var existing = readJson("ae_command.json");
      if (existing) st.lastSeenId = existing.commandId || existing.timestamp || "";
      try { st.lastCmdMtime = fs.statSync(file("ae_command.json")).mtimeMs; } catch (e) { /* none */ }
      ui.log("MCP Bridge panel started. Folder: " + bridgeDir());
      heartbeat(true);
      refreshStatus();
      load();
      st.timer = setInterval(tick, POLL_MS);
    }
    function stop() { if (st.timer) clearInterval(st.timer); st.timer = null; }
    function setAutoRun(v) {
      st.autoRun = !!v;
      if (st.autoRun) st.lastCmdMtime = -1; // re-read the folder now
      heartbeat(true); refreshStatus();
      ui.log("Auto-run " + (st.autoRun ? "ON" : "OFF"));
    }

    return { start: start, stop: stop, tick: tick, load: load, setAutoRun: setAutoRun, state: st, bridgeDir: bridgeDir };
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { createRunner: createRunner };

  // ---- Browser (CEP) bootstrap ----------------------------------------------
  if (typeof window === "undefined" || !window.__adobe_cep__ || !window.document) return;
  var req = (typeof require === "function") ? require : (window.cep_node && window.cep_node.require);
  var fs = req("fs"), path = req("path"), os = req("os");
  var env = (typeof process !== "undefined" && process.env) ? process.env : {};

  function extensionDir() {
    var p = "";
    try { p = decodeURI(window.__adobe_cep__.getSystemPath("extension")); } catch (e) { /* fall back */ }
    if (!p) p = decodeURI(window.location.pathname).replace(/\/[^/]*$/, "");
    p = p.replace(/^file:\/{2,3}/, "");
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1); // "/C:/..." -> "C:/..."
    if (!/^[A-Za-z]:/.test(p) && p.charAt(0) !== "/") p = "/" + p;
    return p;
  }

  var $ = function (id) { return document.getElementById(id); };
  var logEl = $("log");
  var ui = {
    status: function (kind, text, sub) {
      $("dot").className = "dot " + kind;
      $("status").textContent = text;
      $("sub").textContent = sub || "";
    },
    log: function (msg, cls) {
      var line = document.createElement("div");
      if (cls) line.className = cls;
      line.textContent = new Date().toLocaleTimeString() + "  " + msg;
      logEl.insertBefore(line, logEl.firstChild);
      while (logEl.childNodes.length > MAX_LOG) logEl.removeChild(logEl.lastChild);
    }
  };

  var savedAuto = true;
  try { savedAuto = window.localStorage.getItem("mcpAutoRun") !== "0"; } catch (e) { /* ignore */ }

  var runner = createRunner({
    fs: fs, path: path, os: os, env: env, ui: ui, autoRun: savedAuto,
    jsxPath: path.join(extensionDir(), "mcp-bridge-auto.jsx"),
    evalScript: function (script, cb) { window.__adobe_cep__.evalScript(script, cb); }
  });
  $("autorun").checked = savedAuto;
  $("autorun").addEventListener("change", function (e) {
    try { window.localStorage.setItem("mcpAutoRun", e.target.checked ? "1" : "0"); } catch (err) { /* ignore */ }
    runner.setAutoRun(e.target.checked);
  });
  $("reload").addEventListener("click", function () { runner.state.loaded = false; runner.load(); });
  runner.start();
})();
