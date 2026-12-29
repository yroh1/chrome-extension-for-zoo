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

// Right-click "Ask Copilot about this": opens the panel with the selection, image
// or link attached. The panel picks it up from session storage.
async function createMenus() {
  const { settings } = await chrome.storage.local.get("settings");
  const on = settings?.features?.contextMenu ?? true; // ⚙ Settings → Features
  chrome.contextMenus.removeAll(() => {
    if (!on) return;
    chrome.contextMenus.create({ id: "ask-selection", title: "Ask Copilot about \u201c%s\u201d", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "ask-image", title: "Ask Copilot about this image", contexts: ["image"] });
    chrome.contextMenus.create({ id: "ask-link", title: "Ask Copilot about this link", contexts: ["link"] });
    chrome.contextMenus.create({ id: "ask-page", title: "Ask Copilot about this page", contexts: ["page"] });
  });
}
chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(createMenus);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  // sidePanel.open must run synchronously inside the click, before any await.
  if (tab?.windowId != null) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  const kind = info.menuItemId.replace("ask-", "");
  chrome.storage.session.set({
    askAbout: {
      kind,
      text: info.selectionText ?? "",
      srcUrl: info.srcUrl,
      linkUrl: info.linkUrl,
      linkText: info.selectionText,
      pageUrl: info.pageUrl ?? tab?.url,
      title: tab?.title,
      at: Date.now(),
    },
  });
});
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && c.settings && c.settings.newValue?.features?.contextMenu !== c.settings.oldValue?.features?.contextMenu) createMenus();
});
