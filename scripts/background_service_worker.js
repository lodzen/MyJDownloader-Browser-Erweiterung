'use strict';

const CLICK_AND_LOAD_SETTING_KEY = 'CLICKNLOAD_ACTIVE';
const CONNECTION_STATE_KEY = 'MYJD_CONNECTION_ACTIVE';
const DEFAULT_TOOLBAR_WIDTH = 420;
const DEFAULT_TOOLBAR_HEIGHT = 384;
const REQUEST_QUEUE_STORAGE_KEY = 'CNL_REQUEST_QUEUE';
const REQUEST_QUEUE = {};
const SETTINGS_CLIPBOARD_OBSERVER = 'CLIPBOARD_OBSERVER';
const SETTINGS_CONTEXT_MENU_SIMPLE = 'CONTEXT_MENU_SIMPLE';

const LOCALHOST_PATTERNS = [
  'http://127.0.0.1:9666/*',
  'http://localhost:9666/*'
];

const FLASH_ADD_PATH = '/flash/add';
const FLASH_ADD_CRYPTED_PATH = '/flash/addcrypted2';
const JDCHECK_PATH = '/jdcheck.js';
const CROSS_DOMAIN_PATH = '/crossdomain.xml';
const FROM_EXTENSION_FLAG = '?fromExtension';

let clickAndLoadEnabled = true;
let connectionActive = false;
let clipboardObserverActive = false;
let stateInitialized = false;

// Initialize on install/startup
chrome.runtime.onInstalled.addListener(async () => {
  console.log('Service worker: Extension installed/updated');
  await initializeState();
});

// Also initialize immediately (for when service worker wakes up)
const stateInitializationPromise = initializeState();

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') {
    return;
  }
  if (CLICK_AND_LOAD_SETTING_KEY in changes) {
    clickAndLoadEnabled = changes[CLICK_AND_LOAD_SETTING_KEY].newValue !== false;
  }
  if (CONNECTION_STATE_KEY in changes) {
    const wasConnected = connectionActive;
    connectionActive = changes[CONNECTION_STATE_KEY].newValue !== false;
    updateBadge();
    
    // Initialize or remove context menus based on connection state
    if (connectionActive && !wasConnected) {
      // Just became connected - initialize everything
      try {
        await initSettings();
        await initMenuItems();
        await injectContentScripts();
        console.log('Initialized context menus and content scripts on connection');
      } catch (e) {
        console.warn('Failed to init menus on connection change:', e);
      }
    } else if (!connectionActive && wasConnected) {
      // Just became disconnected - clean up
      try {
        await chrome.contextMenus.removeAll();
        console.log('Removed context menus on disconnect');
      } catch (e) {
        console.warn('Failed to remove menus on disconnect:', e);
      }
    }
  }
  if (SETTINGS_CLIPBOARD_OBSERVER in changes) {
    clipboardObserverActive = changes[SETTINGS_CLIPBOARD_OBSERVER].newValue === true;
    updateBadge();
  }
});

chrome.webRequest.onBeforeRequest.addListener(
  handleClickAndLoadRequest,
  { urls: LOCALHOST_PATTERNS },
  ['requestBody']
);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.name) {
    return;
  }

  // Ignore messages forwarded by this service worker to avoid loops
  if (message._fromServiceWorker) {
    return;
  }

  if (message.name === 'myjd-toolbar') {
    const result = handleToolbarMessage(message, sender, sendResponse);
    // Return true if handler needs async response, false otherwise
    return result === true;
  }

  if (message.name === 'myjd-selection' && message.action === 'new-selection') {
    if (sender.tab) {
      const data = message.data || {};
      addTextToRequestQueue(data.text, data.html, sender.tab);
    }
    sendResponse({});
    return false;
  }

  if (message.name === 'close-me') {
    handleCloseMeMessage(message, sender);
    sendResponse({});
    return false;
  }

  if (message.name === 'cnl-support') {
    sendResponse({ data: { cnlSupported: true } });
    return false;
  }
});

// Queued requests intentionally survive tab closure: the add-links flow is
// decoupled from the triggering page, so the user must still be able to send
// a captured package after the Click'n'Load trigger tab is gone. Requests
// are only removed by explicit send/cancel/remove actions.

// Keyboard commands
if (chrome.commands !== undefined) {
  chrome.commands.onCommand.addListener((command) => {
    if (command === 'toggle-clipboard-observer') {
      chrome.storage.local.get([SETTINGS_CLIPBOARD_OBSERVER], (result) => {
        const newValue = !(result && result[SETTINGS_CLIPBOARD_OBSERVER] === true);
        chrome.storage.local.set({ [SETTINGS_CLIPBOARD_OBSERVER]: newValue });
      });
    }
  });
}

// Context menu click handler
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) {
    return;
  }

  try {
    switch (info.menuItemId) {
      case 'download_page':
        // Add page URL to request queue and open toolbar
        await addPageToRequestQueue(tab);
        openToolbarInTab(tab.id);
        break;

      case 'download_selection':
        // Request selection from content script
        sendTabMessage(tab.id, { action: 'get-selection', tabId: tab.id });
        break;

      case 'simple_menu_item':
        // Smart menu: handle based on context
        if (info.selectionText) {
          sendTabMessage(tab.id, { action: 'get-selection', tabId: tab.id });
        } else if (info.linkUrl) {
          await addLinkToRequestQueue(info.linkUrl, tab);
          openToolbarInTab(tab.id);
        } else if (info.srcUrl) {
          await addLinkToRequestQueue(info.srcUrl, tab);
          openToolbarInTab(tab.id);
        } else {
          await addPageToRequestQueue(tab);
          openToolbarInTab(tab.id);
        }
        break;

      case 'download_link':
        if (info.linkUrl) {
          await addLinkToRequestQueue(info.linkUrl, tab);
          openToolbarInTab(tab.id);
        }
        break;

      case 'download_video':
      case 'download_image':
      case 'download_audio':
        if (info.srcUrl) {
          await addLinkToRequestQueue(info.srcUrl, tab);
          openToolbarInTab(tab.id);
        }
        break;
    }
  } catch (error) {
    console.warn('Context menu action failed:', error);
  }
});

// Add page URL to request queue
async function addPageToRequestQueue(tab) {
  if (!tab || !tab.id) {
    return;
  }

  const time = Date.now();
  const id = `${tab.id}-${time}-${Math.random() * 10000}`;

  if (!REQUEST_QUEUE[tab.id]) {
    REQUEST_QUEUE[tab.id] = [];
  }

  const newLink = {
    id: id,
    time: time,
    parent: {
      url: tab.url,
      title: tab.title,
      favIconUrl: tab.favIconUrl
    },
    content: tab.url,
    type: 'link'
  };

  // Check for duplicates
  const existing = REQUEST_QUEUE[tab.id].find(
    (item) => item.type === 'link' && item.content === tab.url
  );

  if (!existing) {
    REQUEST_QUEUE[tab.id].push(newLink);
    persistQueue();
  }
}

// Add link URL to request queue
async function addLinkToRequestQueue(linkUrl, tab) {
  if (!tab || !tab.id || !linkUrl) {
    return;
  }

  const time = Date.now();
  const id = `${tab.id}-${time}-${Math.random() * 10000}`;

  if (!REQUEST_QUEUE[tab.id]) {
    REQUEST_QUEUE[tab.id] = [];
  }

  const newLink = {
    id: id,
    time: time,
    parent: {
      url: tab.url,
      title: tab.title,
      favIconUrl: tab.favIconUrl
    },
    content: linkUrl,
    type: 'link'
  };

  // Check for duplicates
  const existing = REQUEST_QUEUE[tab.id].find(
    (item) => item.type === 'link' && item.content === linkUrl
  );

  if (!existing) {
    REQUEST_QUEUE[tab.id].push(newLink);
    persistQueue();
  }
}

async function initializeState() {
  if (stateInitialized) {
    return;
  }
  stateInitialized = true;
  try {
    const result = await new Promise((resolve, reject) => {
      chrome.storage.local.get(
        [CLICK_AND_LOAD_SETTING_KEY, CONNECTION_STATE_KEY, REQUEST_QUEUE_STORAGE_KEY, SETTINGS_CLIPBOARD_OBSERVER],
        (result) => {
          if (chrome.runtime.lastError) {
            reject(chrome.runtime.lastError);
          } else {
            resolve(result);
          }
        }
      );
    });

    clickAndLoadEnabled = result[CLICK_AND_LOAD_SETTING_KEY] !== false;
    connectionActive = result[CONNECTION_STATE_KEY] === true;
    clipboardObserverActive = result[SETTINGS_CLIPBOARD_OBSERVER] === true;
    restoreQueue(result[REQUEST_QUEUE_STORAGE_KEY]);
    
    console.log('Service worker initialized. Connection active:', connectionActive);
    
    // Initialize context menus and badge if already connected
    if (connectionActive) {
      try {
        await initSettings();
        await initMenuItems();
        updateBadge();
        console.log('Initialized context menus on startup - connection was already active');
      } catch (e) {
        console.error('Failed to initialize on startup:', e);
      }
    } else {
      updateBadge();
      console.log('Not connected on startup - context menus not created');
    }
  } catch (error) {
    console.error('Failed to initialize state:', error);
  }
}

function handleClickAndLoadRequest(details) {
  const clonedDetails = cloneRequestDetails(details);
  stateInitializationPromise
    .then(() => handleInitializedClickAndLoadRequest(clonedDetails))
    .catch((error) => console.warn('Failed to handle ClickAndLoad request', error));
}

function handleInitializedClickAndLoadRequest(details) {
  if (!shouldProcessClickAndLoad(details.url)) {
    return;
  }

  const path = extractPath(details.url);

  if (isJdCheckPath(path)) {
    if (details.tabId >= 0) {
      injectJdCheckFlag(details.tabId);
    }
    return;
  }

  if (isCrossDomainPath(path) || isFromExtension(details.url)) {
    return;
  }

  if (isFlashAddPath(path) || isFlashAddCryptedPath(path)) {
    queueMicrotask(() => processFlashAddRequest(details));
  }
}

function shouldProcessClickAndLoad(url) {
  return clickAndLoadEnabled && url;
}

function isFlashAddPath(path) {
  return path && path.startsWith(FLASH_ADD_PATH);
}

function isFlashAddCryptedPath(path) {
  return path && path.startsWith(FLASH_ADD_CRYPTED_PATH);
}

function isJdCheckPath(path) {
  return path && path.endsWith(JDCHECK_PATH);
}

function isCrossDomainPath(path) {
  return path && path.endsWith(CROSS_DOMAIN_PATH);
}

function isFromExtension(url) {
  return url && url.indexOf(FROM_EXTENSION_FLAG) !== -1;
}

function extractPath(url) {
  try {
    return new URL(url).pathname;
  } catch (e) {
    return '';
  }
}

function injectJdCheckFlag(tabId) {
  try {
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        window.jdownloader = true;
      }
    }).catch((e) => {
      console.warn('Failed to inject jdcheck flag', e);
    });
  } catch (e) {
    console.warn(e);
  }
}

async function processFlashAddRequest(details) {
  if (details.tabId === -1) {
    return;
  }

  const tab = await safeGetTab(details.tabId);
  if (!tab) {
    return;
  }

  try {
    if (details.type === 'main_frame') {
      await handleMainFrameRequest(tab, details);
    } else {
      await queueRequestForTab(tab, details);
      notifyQueueChanged(tab.id);
      openAddLinksPopup();
    }
  } catch (error) {
    console.warn('Failed to process ClickAndLoad request', error);
  }
}

async function handleMainFrameRequest(tab, details) {
  const targetTab = await resolveTargetTab(tab);
  if (!targetTab) {
    return;
  }

  await queueRequestForTab(targetTab, details);

  notifyQueueChanged(targetTab.id);
  openAddLinksPopup();

  if (targetTab.id !== tab.id) {
    try {
      await chrome.tabs.remove(tab.id);
    } catch (e) {
      console.warn(e);
    }
  } else {
    // Same-tab main frame navigation was blocked by DNR and lands on an
    // error page - navigate back so the user stays on the source page.
    try {
      chrome.tabs.goBack(tab.id, () => {
        if (chrome.runtime.lastError) {
          // No history to go back to - leave the tab as is.
        }
      });
    } catch (e) {}
  }
}

async function resolveTargetTab(tab) {
  if (tab.openerTabId) {
    const opener = await safeGetTab(tab.openerTabId);
    if (opener) {
      return opener;
    }
  }

  try {
    const [activeTab] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true
    });
    if (activeTab) {
      return activeTab;
    }
  } catch (e) {
    console.warn(e);
  }

  return tab;
}

async function queueRequestForTab(tab, details) {
  const formData = details.requestBody?.formData || {};
  const cnlContent = buildCnlContent(formData, details.url);

  const parentUrl =
    tab.url && !tab.url.startsWith('chrome://newtab') ? tab.url : cnlContent.source || tab.url;

  const now = Date.now();
  const signature =
    JSON.stringify(cnlContent.requestBody.formData) + '|' + (cnlContent.package || '');
  const existing = REQUEST_QUEUE[tab.id] || [];
  // Chrome retries blocked POSTs - an identical CNL submission within a few
  // seconds is the same user action and must not be queued twice.
  const isDuplicate = existing.some(
    (entry) =>
      entry.type === 'cnl' &&
      now - entry.time < 10000 &&
      JSON.stringify(entry.content?.requestBody?.formData) + '|' + (entry.content?.package || '') ===
        signature
  );
  if (isDuplicate) {
    return;
  }

  const request = {
    id: generateRequestId(),
    type: 'cnl',
    time: now,
    parent: {
      url: parentUrl,
      title: tab.title || cnlContent.package,
      favIconUrl: tab.favIconUrl
    },
    content: cnlContent
  };

  if (!REQUEST_QUEUE[tab.id]) {
    REQUEST_QUEUE[tab.id] = [];
  }

  REQUEST_QUEUE[tab.id].push(request);
  persistQueue();
}

function buildCnlContent(formData, requestUrl) {
  return {
    url: requestUrl,
    requestBody: { formData: formData },
    source: firstValue(formData.source) || firstValue(formData.referer),
    package: firstValue(formData.package),
    passwords: normalizeArray(formData.passwords),
    urls: normalizeArray(formData.urls),
    jk: firstValue(formData.jk),
    crypted: normalizeArray(formData.crypted),
    custom: formData
  };
}

function normalizeArray(value) {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.map((entry) => decodeURIComponentSafe(entry));
  }
  return [decodeURIComponentSafe(value)];
}

function firstValue(value) {
  if (Array.isArray(value)) {
    return decodeURIComponentSafe(value[0]);
  }
  if (value !== undefined) {
    return decodeURIComponentSafe(value);
  }
  return undefined;
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch (e) {
    return value;
  }
}

function openToolbarInTab(tabId) {
  notifyQueueChanged(tabId);
  sendTabMessage(tabId, { action: 'open-in-page-toolbar', tabId });
}

function sendTabMessage(tabId, message) {
  try {
    chrome.tabs.sendMessage(tabId, message, () => {
      if (chrome.runtime.lastError) {
        // ignore missing receivers
      }
    });
  } catch (e) {
    console.warn(e);
  }
}

function notifyQueueChanged(tabId) {
  if (!tabId && tabId !== 0) {
    return;
  }
  chrome.tabs.sendMessage(tabId, { action: 'link-info-update', tabId }, () => {
    if (chrome.runtime.lastError) {
      // ignore missing receivers
    }
  });
}

function openAddLinksPopup() {
  updateQueueBadge();
  try {
    Promise.resolve(chrome.action.openPopup()).catch(function () {
      openAddLinksPopupWindow();
    });
  } catch (e) {
    openAddLinksPopupWindow();
  }
}

// Fallback when chrome.action.openPopup() is unavailable (e.g. no user
// activation): open the extension popup page in its own small window. The
// page detects pending queue entries and shows the add-links view.
let addLinksPopupWindowId = null;
let addLinksPopupOpening = false;

function openAddLinksPopupWindow() {
  console.log('Popup could not be opened programmatically - using window fallback');
  if (addLinksPopupWindowId !== null) {
    chrome.windows.get(addLinksPopupWindowId, function (existingWindow) {
      if (chrome.runtime.lastError || !existingWindow) {
        addLinksPopupWindowId = null;
        addLinksPopupOpening = true;
        createAddLinksPopupWindow();
      } else {
        chrome.windows.update(addLinksPopupWindowId, { focused: true });
      }
    });
    return;
  }
  if (addLinksPopupOpening) {
    return;
  }
  addLinksPopupOpening = true;
  createAddLinksPopupWindow();
}

function createAddLinksPopupWindow() {
  chrome.windows.create(
    {
      url: chrome.runtime.getURL('popup.html'),
      type: 'popup',
      width: 430,
      height: 520
    },
    function (createdWindow) {
      addLinksPopupOpening = false;
      if (chrome.runtime.lastError) {
        console.warn(chrome.runtime.lastError.message);
        return;
      }
      addLinksPopupWindowId = createdWindow ? createdWindow.id : null;
    }
  );
}

chrome.windows.onRemoved.addListener(function (windowId) {
  if (windowId === addLinksPopupWindowId) {
    addLinksPopupWindowId = null;
  }
});

function getPendingRequestCount() {
  return Object.keys(REQUEST_QUEUE).reduce(function (total, key) {
    const queue = REQUEST_QUEUE[key];
    return total + (Array.isArray(queue) ? queue.length : 0);
  }, 0);
}

function updateQueueBadge() {
  try {
    const count = getPendingRequestCount();
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ color: '#e8a33d' });
    }
  } catch (e) {}
}

function cloneRequestDetails(details) {
  return {
    url: details.url,
    method: details.method,
    tabId: details.tabId,
    type: details.type,
    timeStamp: details.timeStamp,
    requestBody: cloneRequestBody(details.requestBody)
  };
}

function cloneRequestBody(body) {
  if (!body) {
    return {};
  }
  if (body.formData) {
    const cloned = {};
    Object.keys(body.formData).forEach((key) => {
      const value = body.formData[key];
      cloned[key] = Array.isArray(value) ? value.slice(0) : [value];
    });
    return { formData: cloned };
  }
  if (body.raw && body.raw.length > 0) {
    const decoded = decodeRawRequest(body.raw);
    return {
      formData: parseFormData(decoded)
    };
  }
  return {};
}

function decodeRawRequest(buffers) {
  const chunks = [];
  buffers.forEach((buffer) => {
    if (buffer && buffer.bytes) {
      chunks.push(new Uint8Array(buffer.bytes));
    }
  });
  if (chunks.length === 0) {
    return '';
  }
  const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  chunks.forEach((chunk) => {
    merged.set(chunk, offset);
    offset += chunk.length;
  });
  return new TextDecoder('utf-8').decode(merged);
}

function parseFormData(body) {
  const result = {};
  if (!body) {
    return result;
  }

  body.split('&').forEach((pair) => {
    const [key, value] = pair.split('=');
    if (!key) {
      return;
    }
    const decodedKey = decodeURIComponentSafe(key);
    const decodedValue = decodeURIComponentSafe(value || '');
    if (result[decodedKey] === undefined) {
      result[decodedKey] = [decodedValue];
    } else {
      result[decodedKey].push(decodedValue);
    }
  });
  return result;
}

// Helper function to find and send message to popup or options page
function sendMessageToPopupOrOptions(message, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(new Error('Message timeout: No response from popup/options page'));
    }, timeout);

    // Use runtime messaging to communicate with extension pages
    // Extension pages (popup/options) can listen with chrome.runtime.onMessage
    chrome.runtime.sendMessage(
      { ...message, _fromServiceWorker: true },
      (response) => {
        clearTimeout(timeoutId);
        if (chrome.runtime.lastError) {
          // No extension page is listening or available
          reject(new Error('No popup or options page available'));
        } else {
          resolve(response);
        }
      }
    );
  });
}

// Broadcast session state changes to all tabs
function broadcastSessionChange(isLoggedIn) {
  chrome.tabs.query({}, (tabs) => {
    tabs.forEach((tab) => {
      sendTabMessage(tab.id, {
        name: 'myjd-toolbar',
        action: 'session-change',
        data: { isLoggedIn }
      });
    });
  });

  // Also send via runtime message for popup/options pages
  try {
    chrome.runtime.sendMessage({
      name: 'myjd-toolbar',
      action: 'session-change',
      data: { isLoggedIn }
    }, () => {
      if (chrome.runtime.lastError) {
        // ignore missing receivers
      }
    });
  } catch (e) {
    // ignore
  }
}

// Get session state from storage
async function getSessionStateFromStorage() {
  return new Promise((resolve) => {
    chrome.storage.local.get([CONNECTION_STATE_KEY], (result) => {
      const isLoggedIn = result[CONNECTION_STATE_KEY] === true;
      resolve(isLoggedIn);
    });
  });
}

// Update connection state in storage
function updateConnectionState(isActive) {
  connectionActive = isActive;
  chrome.storage.local.set({ [CONNECTION_STATE_KEY]: isActive });
  updateBadge();
}

// Update badge based on connection and clipboard observer state
function updateBadge() {
  const badge = { text: '', color: '' };
  
  if (!connectionActive) {
    badge.text = '!';
    badge.color = '#f3d435';
  }
  
  if (clipboardObserverActive) {
    badge.text = 'Clip';
    badge.color = '#368a8f';
  }
  
  // Update badge using MV3 chrome.action API
  if (badge.text !== undefined) {
    chrome.action.setBadgeText({ text: badge.text });
  }
  if (badge.color !== undefined && badge.color !== '') {
    chrome.action.setBadgeBackgroundColor({ color: badge.color });
  } else if (badge.text === '') {
    // Clear badge color if no badge text
    chrome.action.setBadgeText({ text: '' });
  }
}

// Inject content scripts into all open tabs
async function injectContentScripts() {
  try {
    const manifest = chrome.runtime.getManifest();
    const contentScripts = manifest.content_scripts || [];
    const allScripts = [];
    
    // Collect all content script files
    contentScripts.forEach((scriptConfig) => {
      if (scriptConfig.js && Array.isArray(scriptConfig.js)) {
        allScripts.push(...scriptConfig.js);
      }
    });

    if (allScripts.length === 0) {
      return;
    }

    // Get all windows and tabs
    const windows = await chrome.windows.getAll({ populate: true });
    
    for (const window of windows) {
      if (window.tabs && window.tabs.length > 0) {
        for (const tab of window.tabs) {
          // Skip blocked URLs
          if (!tab.url || 
              (!tab.url.startsWith('http://') && !tab.url.startsWith('https://')) ||
              tab.url.startsWith('https://chrome.google.com/webstore/')) {
            continue;
          }

          // Inject all scripts
          for (const script of allScripts) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                files: [script]
              });
            } catch (e) {
              // Ignore errors for tabs that can't be scripted
              console.warn(`Failed to inject ${script} into tab ${tab.id}:`, e);
            }
          }
        }
      }
    }
  } catch (error) {
    console.warn('Failed to inject content scripts:', error);
  }
}

// Initialize settings from storage
async function initSettings() {
  return new Promise((resolve, reject) => {
    try {
      chrome.storage.local.get([SETTINGS_CLIPBOARD_OBSERVER, SETTINGS_CONTEXT_MENU_SIMPLE], (result) => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
          return;
        }
        // Update clipboard observer state
        clipboardObserverActive = result[SETTINGS_CLIPBOARD_OBSERVER] === true;
        // Settings are stored, we can use them when needed
        resolve(result);
      });
    } catch (e) {
      reject(e);
    }
  });
}

// Initialize context menu items
async function initMenuItems() {
  try {
    // Remove all existing menu items first to avoid duplicates
    try {
      await chrome.contextMenus.removeAll();
    } catch (e) {
      // Ignore if no menus exist or if removal fails
      // This is safe - we'll handle individual items below
    }

    // Get context menu setting
    const settings = await new Promise((resolve) => {
      chrome.storage.local.get([SETTINGS_CONTEXT_MENU_SIMPLE], (result) => {
        resolve(result || {});
      });
    });

    const isSimpleMenu = settings[SETTINGS_CONTEXT_MENU_SIMPLE] !== false; // Default to true

    // Helper function to safely create a menu item
    // Removes the item first if it exists, then creates it
    async function createMenuItemSafely(item) {
      try {
        // Always try to remove the item first (idempotent operation)
        try {
          await chrome.contextMenus.remove(item.id);
        } catch (e) {
          // Item doesn't exist, which is fine - continue to create
        }
        
        // Small delay to ensure removal completes before creation
        await new Promise(resolve => setTimeout(resolve, 10));
        
        // Now create the item
        await chrome.contextMenus.create(item);
      } catch (e) {
        // If we still get a duplicate error, try one more time
        if (e.message && (e.message.includes('duplicate id') || e.message.includes('Cannot create item'))) {
          try {
            // Force remove and wait a bit longer
            await chrome.contextMenus.remove(item.id);
            await new Promise(resolve => setTimeout(resolve, 50));
            await chrome.contextMenus.create(item);
          } catch (retryError) {
            // If it still fails, log but don't throw - menu might already be correct
            console.warn(`Menu item ${item.id} may already exist, skipping:`, retryError.message);
          }
        } else {
          // Other errors should be logged
          console.error(`Failed to create menu item ${item.id}:`, e);
        }
      }
    }

    if (isSimpleMenu) {
      // Simple menu: single item
      await createMenuItemSafely({
        id: 'simple_menu_item',
        title: chrome.i18n.getMessage('context_menu_download_with_jdownloader') || 'Download with JDownloader',
        contexts: ['all']
      });
      console.log('Created simple context menu');
    } else {
      // Full menu: multiple items
      const menuItems = [
        { id: 'download_page', title: chrome.i18n.getMessage('context_menu_add_page') || 'Add page', contexts: ['all'] },
        { id: 'download_selection', title: chrome.i18n.getMessage('context_menu_add_selection') || 'Add selection', contexts: ['selection'] },
        { id: 'download_link', title: chrome.i18n.getMessage('context_menu_add_link') || 'Add link', contexts: ['link'] },
        { id: 'download_video', title: chrome.i18n.getMessage('context_menu_add_video') || 'Add video', contexts: ['video'] },
        { id: 'download_audio', title: chrome.i18n.getMessage('context_menu_add_audio') || 'Add audio', contexts: ['audio'] },
        { id: 'download_image', title: chrome.i18n.getMessage('context_menu_add_image') || 'Add image', contexts: ['image'] }
      ];

      for (const item of menuItems) {
        await createMenuItemSafely(item);
      }
      console.log('Created full context menu');
    }
  } catch (error) {
    console.error('Failed to initialize context menu items:', error);
  }
}

// Initialize connected state (enable CNL interceptor and context menus)
async function initConnected() {
  try {
    // CNL interceptor is already set up globally, just ensure it's enabled
    // The connectionActive flag controls it
    
    // Initialize context menus
    await initMenuItems();
    
    // Update badge
    updateBadge();
  } catch (error) {
    console.warn('Failed to initialize connected state:', error);
  }
}

// Handle login success notification from popup
async function handleLoginSuccess(message, sender, sendResponse) {
  try {
    console.log('Service worker: Login success notification received');
    updateConnectionState(true);
    broadcastSessionChange(true);
    
    // Initialize settings and connected state
    try {
      await initSettings();
      await initConnected();
      await injectContentScripts();
      console.log('Service worker: Initialization after login completed');
    } catch (initError) {
      console.warn('Initialization after login failed:', initError);
    }
    
    sendResponse({ data: true });
  } catch (error) {
    console.error('Login success handler error:', error);
    sendResponse({ data: false, error: error.message });
  }
}

// Handle login failure notification from popup
async function handleLoginFailed(message, sender, sendResponse) {
  try {
    console.log('Service worker: Login failure notification received');
    updateConnectionState(false);
    broadcastSessionChange(false);
    initDisconnected().catch((e) => console.warn('initDisconnected failed:', e));
    sendResponse({ data: true });
  } catch (error) {
    console.error('Login failed handler error:', error);
    sendResponse({ data: false });
  }
}

// Handle login request (for messages from other sources like content scripts)
async function handleLogin(message, sender, sendResponse) {
  try {
    console.log('Service worker: handleLogin called', { hasData: !!message.data, hasCredentials: !!(message.data && message.data.credentials) });
    
    if (!message.data || !message.data.credentials) {
      console.warn('Service worker: Login request missing credentials');
      sendResponse({ error: 'credentials missing' });
      updateConnectionState(false);
      broadcastSessionChange(false);
      initDisconnected().catch((e) => console.warn('initDisconnected failed:', e));
      return;
    }

    // Forward to popup/options page (for non-popup sources)
    console.log('Service worker: Forwarding login request to popup/options page');
    try {
      const response = await sendMessageToPopupOrOptions({
        name: 'myjd-toolbar',
        action: 'login',
        data: message.data,
        _fromServiceWorker: true
      });

      console.log('Service worker: Received login response', response);

      if (response && response.data === true) {
        updateConnectionState(true);
        broadcastSessionChange(true);
        
        // Initialize settings and connected state
        try {
          await initSettings();
          await initConnected();
          await injectContentScripts();
          console.log('Service worker: Initialization after login completed');
        } catch (initError) {
          console.warn('Initialization after login failed:', initError);
          // Don't fail login if initialization fails
        }
        
        sendResponse({ data: true });
      } else {
        updateConnectionState(false);
        broadcastSessionChange(false);
        initDisconnected().catch((e) => console.warn('initDisconnected failed:', e));
        sendResponse({ data: false, error: response?.error });
      }
    } catch (error) {
      console.error('Service worker: Login failed with error:', error);
      updateConnectionState(false);
      broadcastSessionChange(false);
      initDisconnected().catch((e) => console.warn('initDisconnected failed:', e));
      sendResponse({
        data: false,
        error: error.message || 'Failed to connect to popup/options page'
      });
    }
  } catch (error) {
    console.error('Login handler error:', error);
    sendResponse({ data: false, error: error.message });
  }
}

// Handle session info request
async function handleSessionInfo(message, sender, sendResponse) {
  try {
    // First check storage
    const isLoggedIn = await getSessionStateFromStorage();

    // Optionally query popup/options page for more accurate state
    try {
      const response = await sendMessageToPopupOrOptions({
        name: 'myjd-toolbar',
        action: 'session-info',
        _fromServiceWorker: true
      });
      if (response && response.data && typeof response.data.isLoggedIn === 'boolean') {
        sendResponse({ data: { isLoggedIn: response.data.isLoggedIn } });
        return;
      }
    } catch (e) {
      // Fall back to storage value
    }

    sendResponse({ data: { isLoggedIn } });
  } catch (error) {
    console.error('Session info handler error:', error);
    sendResponse({ data: { isLoggedIn: false } });
  }
}

// Initialize disconnected state (remove context menus, clear state)
async function initDisconnected() {
  try {
    // Remove all context menu items
    await chrome.contextMenus.removeAll();
    
    // Update badge
    updateBadge();
  } catch (error) {
    console.warn('Failed to initialize disconnected state:', error);
  }
}

// Handle logout request
async function handleLogout(message, sender, sendResponse) {
  try {
    // Forward to popup/options page
    try {
      const response = await sendMessageToPopupOrOptions({
        name: 'myjd-toolbar',
        action: 'logout',
        _fromServiceWorker: true
      });

      // Clear storage and initialize disconnected state
      chrome.storage.local.clear(() => {
        updateConnectionState(false);
        broadcastSessionChange(false);
        initDisconnected().catch((e) => console.warn('initDisconnected failed:', e));
        sendResponse({ data: response?.data !== false });
      });
    } catch (error) {
      console.warn('Logout failed:', error);
      // Still clear storage even if popup/options page is not available
      chrome.storage.local.clear(() => {
        updateConnectionState(false);
        broadcastSessionChange(false);
        initDisconnected().catch((e) => console.warn('initDisconnected failed:', e));
        sendResponse({ data: true });
      });
    }
  } catch (error) {
    console.error('Logout handler error:', error);
    sendResponse({ data: false, error: error.message });
  }
}

// Handle devices pull request
async function handleDevicesPull(message, sender, sendResponse) {
  try {
    // Forward to popup/options page
    try {
      const response = await sendMessageToPopupOrOptions({
        name: 'myjd-toolbar',
        action: 'devices-pull',
        _fromServiceWorker: true
      });

      if (response && response.data) {
        // Broadcast devices change
        chrome.tabs.query({}, (tabs) => {
          tabs.forEach((tab) => {
            try {
              chrome.tabs.sendMessage(tab.id, {
                name: 'myjd-toolbar',
                action: 'devices-change',
                data: response.data
              });
            } catch (e) {
              // Ignore errors
            }
          });
        });

        chrome.runtime.sendMessage({
          name: 'myjd-toolbar',
          action: 'devices-change',
          data: response.data
        });

        sendResponse({ data: response.data });
      } else {
        sendResponse({ error: response?.error || 'Failed to get devices' });
      }
    } catch (error) {
      console.warn('Devices pull failed:', error);
      sendResponse({
        error: error.message || 'Failed to connect to popup/options page'
      });
    }
  } catch (error) {
    console.error('Devices pull handler error:', error);
    sendResponse({ error: error.message });
  }
}

function handleToolbarMessage(message, sender, sendResponse) {
  const action = message.action;
  const data = message.data || {};

  switch (action) {
    case 'login':
      // Popup now handles login directly, but we still need to handle messages from other sources
      // For popup-initiated logins, they will notify us via login-success
      handleLogin(message, sender, sendResponse);
      return true; // Keep channel open for async response
    case 'login-success':
      // Popup successfully logged in - initialize context menus
      handleLoginSuccess(message, sender, sendResponse);
      return true;
    case 'login-failed':
      // Popup login failed - ensure we're in disconnected state
      handleLoginFailed(message, sender, sendResponse);
      return true;
    case 'session-info':
      handleSessionInfo(message, sender, sendResponse);
      return true; // Keep channel open for async response
    case 'logout':
      handleLogout(message, sender, sendResponse);
      return true; // Keep channel open for async response
    case 'devices-pull':
      handleDevicesPull(message, sender, sendResponse);
      return true; // Keep channel open for async response
    case 'link-info':
      stateInitializationPromise.then(() => {
        sendResponse({ data: getQueueForTab(data) });
      });
      return true;
    case 'remove-all-requests': {
      stateInitializationPromise.then(() => {
        const tabId = data.tabId;
        if (tabId === undefined) {
          clearAllRequestQueues();
        } else {
          clearRequestQueue(tabId);
        }
        sendResponse({});
      });
      return true;
    }
    case 'remove-requests': {
      stateInitializationPromise.then(() => {
        const tabId = data.tabId;
        const requestIds = Array.isArray(data.requestIds) ? data.requestIds : [];
        if (requestIds.length === 0) {
          sendResponse({ data: false });
          return;
        }
        if (tabId === undefined) {
          removeRequestsFromAllQueues(requestIds);
        } else {
          removeRequestsFromQueue(tabId, requestIds);
        }
        persistQueue().then(() => {
          sendResponse({ data: true });
        });
      });
      return true;
    }
    case 'remove-request': {
      stateInitializationPromise.then(() => {
        const tabId = data.tabId;
        if (tabId === undefined) {
          removeRequestFromAllQueues(data.requestId);
        } else {
          removeRequestFromQueue(tabId, data.requestId);
        }
        sendResponse({});
      });
      return true;
    }
    case 'tab-contentscript-injected':
      // The toolbar content script loads on every page - the request queue
      // must NOT be cleared here. Queued CNL/link requests are cached
      // deliberately so the user can still pick a target device and adjust
      // options after the triggering page reloaded or was closed.
      sendResponse({});
      return false;
    case 'close-in-page-toolbar': {
      const tabId = data.tabId ?? sender.tab?.id;
      if (tabId !== undefined) {
        closeInPageToolbar(tabId);
      }
      sendResponse({});
      return false;
    }
    case 'new-copy-event':
      // Clipboard observer: ask the content script for the current selection
      if (clipboardObserverActive && sender.tab && sender.tab.id !== undefined) {
        sendTabMessage(sender.tab.id, { action: 'get-selection', tabId: sender.tab.id });
      }
      sendResponse({});
      return false;
    default:
      sendResponse({});
      return false;
  }
}

function handleCloseMeMessage(message, sender) {
  let tabId = message?.data?.tabId;
  if (tabId === 'self' && sender.tab && sender.tab.id) {
    tabId = sender.tab.id;
  }
  const numericTabId = Number.parseInt(tabId, 10);
  if (Number.isNaN(numericTabId)) {
    return;
  }
  chrome.tabs.get(numericTabId, (tab) => {
    if (chrome.runtime.lastError) {
      return;
    }
    chrome.tabs.remove(numericTabId, () => {
      if (chrome.runtime.lastError) {
        return;
      }
      chrome.windows.get(tab.windowId, { populate: true }, (windowInfo) => {
        if (chrome.runtime.lastError || !windowInfo) {
          return;
        }
        const remainingTabs = windowInfo.tabs || [];
        const isNewTabWindow =
          remainingTabs.length === 1 && remainingTabs[0].url === 'about:newtab';
        if (remainingTabs.length === 0 || isNewTabWindow) {
          chrome.windows.remove(windowInfo.id);
        }
      });
    });
  });
}

function clearRequestQueue(tabId) {
  const normalizedId = normalizeTabId(tabId);
  if (normalizedId === undefined) {
    return;
  }
  REQUEST_QUEUE[normalizedId] = [];
  notifyQueueChanged(normalizedId);
  persistQueue();
}

function removeRequestsFromQueue(tabId, requestIds) {
  const normalizedId = normalizeTabId(tabId);
  if (normalizedId === undefined || !Array.isArray(requestIds) || requestIds.length === 0) {
    return false;
  }
  const queue = REQUEST_QUEUE[normalizedId] || [];
  const idsToRemove = new Set(requestIds);
  const filtered = queue.filter((request) => !idsToRemove.has(request.id));
  if (filtered.length === queue.length) {
    return false;
  }
  if (filtered.length === 0) {
    delete REQUEST_QUEUE[normalizedId];
  } else {
    REQUEST_QUEUE[normalizedId] = filtered;
  }
  notifyQueueChanged(normalizedId);
  return true;
}

function removeRequestFromQueue(tabId, requestId) {
  removeRequestsFromQueue(tabId, [requestId]);
  persistQueue();
}

function clearAllRequestQueues() {
  Object.keys(REQUEST_QUEUE).forEach((key) => {
    const tabId = normalizeTabId(key);
    delete REQUEST_QUEUE[key];
    if (tabId !== undefined) {
      notifyQueueChanged(tabId);
    }
  });
  persistQueue();
}

function removeRequestsFromAllQueues(requestIds) {
  if (!Array.isArray(requestIds) || requestIds.length === 0) {
    return false;
  }
  const idsToRemove = new Set(requestIds);
  let removed = false;
  Object.keys(REQUEST_QUEUE).forEach((key) => {
    const queue = REQUEST_QUEUE[key];
    if (!Array.isArray(queue)) {
      return;
    }
    const filtered = queue.filter((request) => !idsToRemove.has(request.id));
    if (filtered.length !== queue.length) {
      removed = true;
      if (filtered.length === 0) {
        delete REQUEST_QUEUE[key];
      } else {
        REQUEST_QUEUE[key] = filtered;
      }
      const tabId = normalizeTabId(key);
      if (tabId !== undefined) {
        notifyQueueChanged(tabId);
      }
    }
  });
  return removed;
}

function removeRequestFromAllQueues(requestId) {
  removeRequestsFromAllQueues([requestId]);
  persistQueue();
}

function closeInPageToolbar(tabId) {
  const normalizedId = normalizeTabId(tabId);
  if (normalizedId === undefined) {
    return;
  }
  sendTabMessage(normalizedId, { action: 'close-in-page-toolbar', tabId: normalizedId });
}

function addTextToRequestQueue(previewText, content, tab) {
  if (!tab || !tab.id) {
    return;
  }
  const enqueue = () => {
    sendTabMessage(tab.id, { action: 'open-in-page-toolbar', tabId: tab.id });
    setTimeout(() => {
      const time = Date.now();
      if (!REQUEST_QUEUE[tab.id]) {
        REQUEST_QUEUE[tab.id] = [];
      }
      REQUEST_QUEUE[tab.id].push({
        id: generateRequestId(),
        time: time,
        parent: { url: tab.url, title: tab.title, favIconUrl: tab.favIconUrl },
        content: content,
        previewText: previewText,
        type: 'text'
      });
      persistQueue();
      sendTabMessage(tab.id, { action: 'link-info-update', tabId: tab.id });
    }, 200);
  };
  // Ensure the toolbar content script is present (tabs loaded before the
  // extension may not have it). The script is idempotent.
  try {
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['contentscripts/toolbarContentscript.js']
    }).then(enqueue).catch(enqueue);
  } catch (e) {
    enqueue();
  }
}

async function safeGetTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (e) {
    return null;
  }
}

function normalizeTabId(value) {
  const numericValue = Number.parseInt(value, 10);
  return Number.isNaN(numericValue) ? undefined : numericValue;
}

function getQueueForTab(value) {
  const tabId = normalizeTabId(value?.tabId ?? value);
  if (tabId === undefined) {
    return Object.keys(REQUEST_QUEUE).reduce(function (all, key) {
      const queue = REQUEST_QUEUE[key];
      return all.concat(Array.isArray(queue) ? queue : []);
    }, []);
  }
  return REQUEST_QUEUE[tabId] || [];
}

function generateRequestId() {
  if (crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function persistQueue() {
  const queueSnapshot = JSON.parse(JSON.stringify(REQUEST_QUEUE));
  return new Promise((resolve) => {
    const finish = () => {
      updateQueueBadge();
      try {
        chrome.runtime.sendMessage({ action: 'link-info-update', tabId: 'all' }, () => {
          if (chrome.runtime.lastError) {
            // No extension page is listening - fine.
          }
        });
      } catch (e) {}
      resolve();
    };

    try {
      chrome.storage.local.set({ [REQUEST_QUEUE_STORAGE_KEY]: queueSnapshot }, () => {
        if (chrome.runtime.lastError) {
          console.warn('Failed to persist request queue:', chrome.runtime.lastError);
        }
        finish();
      });
    } catch (e) {
      finish();
    }
  });
}

function restoreQueue(savedQueue) {
  if (!savedQueue || typeof savedQueue !== 'object') {
    return;
  }
  Object.keys(savedQueue).forEach((key) => {
    const tabId = normalizeTabId(key);
    if (tabId === undefined) {
      return;
    }
    REQUEST_QUEUE[tabId] = savedQueue[key] || [];
  });
  updateQueueBadge();
}

