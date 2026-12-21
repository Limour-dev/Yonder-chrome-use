import { handle } from './browser.js';

let port;
let retry;
let delay = 500;

function reconnect() {
  port = undefined;
  retry = setTimeout(() => {
    retry = undefined;
    connect();
  }, delay);
  delay = Math.min(delay * 2, 15000);
}

function connect() {
  if (port || retry) return;
  try {
    const current = chrome.runtime.connectNative('com.yonder.chrome');
    port = current;
    current.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      reconnect();
    });
    current.onMessage.addListener(async request => {
      delay = 500;
      const response = await handle(request);
      // A result belongs to this port only. Never forward it after reconnecting.
      if (port === current) {
        try { current.postMessage(response); } catch { /* Port disconnected. */ }
      }
    });
  } catch {
    reconnect();
  }
}

chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
connect();
