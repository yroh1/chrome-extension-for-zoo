// Clicking the toolbar icon (or Ctrl/Cmd+Shift+Y) opens the side panel.
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

// Show the personality's icon on the toolbar button from startup.
async function applyIcon() {
  const { settings } = await chrome.storage.local.get("settings");
  if (settings?.personality === "chanel") {
    chrome.action.setIcon({ path: { 16: "icons/chanel-16.png", 32: "icons/chanel-32.png", 48: "icons/chanel-48.png", 128: "icons/chanel-128.png" } });
    chrome.action.setTitle({ title: "Chanel · Browser Copilot" });
  }
}
chrome.runtime.onStartup.addListener(applyIcon);
chrome.runtime.onInstalled.addListener(applyIcon);
