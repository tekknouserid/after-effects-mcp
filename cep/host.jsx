// Loaded into After Effects' ExtendScript engine when the MCP Bridge HTML panel
// opens. Loads the shared bridge command implementations (mcp-bridge-auto.jsx,
// copied next to this file by `npm run install-bridge`) in HEADLESS mode: no
// ScriptUI window and no repeating app.scheduleTask. The HTML panel calls
// mcpHeadlessRunPending() only when a command is actually waiting.
function mcpLoadBridge(jsxPath) {
    try {
        $.global.MCP_HEADLESS = true;
        $.evalFile(new File(jsxPath));
        return "ok:" + BRIDGE_VERSION;
    } catch (e) {
        return "error:" + e.toString() + (e.line ? " (line " + e.line + ")" : "");
    } finally {
        // Reset so a ScriptUI copy of the panel opened later is NOT headless.
        $.global.MCP_HEADLESS = false;
    }
}
