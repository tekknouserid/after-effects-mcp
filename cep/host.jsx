// Loaded into After Effects' ExtendScript engine when the MCP Bridge HTML panel
// opens. The panel loads the shared bridge command implementations
// (mcp-bridge-auto.jsx, copied next to this file by `npm run install-bridge`) in
// HEADLESS mode: no ScriptUI window and no repeating app.scheduleTask. It then
// calls mcpHeadlessRunPending() only when a command is actually waiting.
//
// NOTE: the load itself is sent by main.js as TOP-LEVEL code (see
// mcpGlobalLoadScript there), not wrapped in a function here: in AE, $.evalFile
// called from inside a function defines the file's functions/vars in that
// function's scope, so they never became global and the panel ended up calling a
// stale global copy left behind by the old ScriptUI panel.
function mcpBridgeLoaded() {
    return (typeof mcpHeadlessRunPending === "function" && typeof BRIDGE_VERSION !== "undefined")
        ? "ok:" + BRIDGE_VERSION : "missing";
}
