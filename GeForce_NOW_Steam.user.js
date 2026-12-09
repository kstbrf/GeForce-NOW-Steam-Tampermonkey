// ==UserScript==
// @name         GeForce NOW Steam Status
// @name:ru      GeForce NOW Steam Status
// @namespace    https://github.com/kstbrf/GeForce-NOW-Steam-Tampermonkey
// @version      1.0.4
// @description  Shows GeForce NOW availability and launch status directly on Steam game pages
// @description:ru Отображает статус доступности игры в GeForce NOW прямо на страницах магазина Steam
// @author       kstbrf
// @match        https://store.steampowered.com/app/*
// @icon         https://play.geforcenow.com/favicon.ico
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @connect      api-prod.nvidia.com
// @connect      nvidia.com
// @run-at       document-idle
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/kstbrf/GeForce-NOW-Steam-Tampermonkey/main/GeForce_NOW_Steam.user.js
// @downloadURL  https://raw.githubusercontent.com/kstbrf/GeForce-NOW-Steam-Tampermonkey/main/GeForce_NOW_Steam.user.js
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // 1. СТИЛИ (styles.css из расширения)
  // =========================================================================

  GM_addStyle(`
    /* Row container matches Steam .dev_row native styling */
    .dev_row.gfn-status-row {
      display: flex !important;
      margin-top: 2px !important;
      margin-bottom: 2px !important;
      line-height: 16px !important;
      font-size: 12px !important;
    }

    /* Base status text style */
    .gfn-status {
      display: inline-flex !important;
      align-items: center !important;
      font-weight: 500 !important;
      text-decoration: none !important;
      transition: color 0.15s ease-in-out !important;
    }

    /* Ready-to-Play: NVIDIA Green */
    .gfn-status--ready {
      color: #76b900 !important;
      cursor: pointer !important;
    }

    .gfn-status--ready:hover {
      color: #92e000 !important;
      text-decoration: underline !important;
    }

    /* Install-to-Play: Amber / Golden Yellow */
    .gfn-status--install {
      color: #d9b800 !important;
      cursor: pointer !important;
    }

    .gfn-status--install:hover {
      color: #f0cc00 !important;
      text-decoration: underline !important;
    }

    /* Not Supported / Loading: Steam Neutral Gray */
    .gfn-status--none {
      color: #777c87 !important;
      cursor: default !important;
      user-select: text !important;
    }

    .gfn-status--loading {
      color: #8f98a0 !important;
      font-style: italic !important;
    }

    /* Accessible focus outlines for interactive links */
    .gfn-status--ready:focus-visible,
    .gfn-status--install:focus-visible {
      outline: 1px dotted #ffffff !important;
      outline-offset: 2px !important;
    }
  `);

  // =========================================================================
  // 2. МЕНЕДЖЕР ДАННЫХ (1-в-1 background.js)
  // =========================================================================

  const CONFIG = {
    apiUrl: 'https://api-prod.nvidia.com/services/gfngames/v1/gameList',
    cacheDurationMs: 24 * 60 * 60 * 1000, // 24 часа
    cacheKeyData: 'gfn_cache_data_v2',
    cacheKeyTime: 'gfn_cache_time_v2',
    maxPages: 35,
    requestTimeoutMs: 15000
  };

  class GFNDataManager {
    constructor() {
      this.gamesByAppId = new Map();
      this.lastFetch = 0;
      this.isLoaded = false;
      this.loadPromise = null;
    }

    buildGraphQLQuery(cursor = null) {
      const afterClause = cursor ? `, after:"${cursor}"` : '';

      return `{
        apps(country:"US" language:"en_US"${afterClause}) {
          numberReturned
          pageInfo {
            endCursor
            hasNextPage
          }
          items {
            title
            id
            sortName
            gfn {
              playType
              minimumMembershipTierLabel
            }
            variants {
              appStore
              publisherName
              id
              storeId
              storeUrl
            }
          }
        }
      }`;
    }

    fetchGraphQLPage(query) {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: CONFIG.apiUrl,
          headers: {
            'Accept': '*/*',
            'Accept-Language': 'en-US,en;q=0.9',
            'Content-Type': 'application/json',
            'Origin': 'https://www.nvidia.com',
            'Referer': 'https://www.nvidia.com/'
          },
          data: query,
          timeout: CONFIG.requestTimeoutMs,
          onload: (response) => {
            if (response.status >= 200 && response.status < 300) {
              try {
                const json = JSON.parse(response.responseText);
                if (json.errors && json.errors.length > 0) {
                  reject(new Error(`GraphQL Errors: ${JSON.stringify(json.errors)}`));
                } else {
                  resolve(json?.data?.apps);
                }
              } catch (e) {
                reject(new Error(`JSON Parse error: ${e.message}`));
              }
            } else {
              reject(new Error(`NVIDIA API HTTP ${response.status}`));
            }
          },
          ontimeout: () => reject(new Error('NVIDIA API request timeout')),
          onerror: (err) => reject(new Error(`Network error: ${err.statusText || 'unknown'}`))
        });
      });
    }

    extractAppId(url) {
      if (!url) return null;
      const match = url.match(/\/app\/(\d+)/);
      return match ? match[1] : null;
    }

    async fetchAllGFNGames() {
      console.log('[GFN Tampermonkey] Fetching game library from NVIDIA API...');

      let allItems = [];
      let cursor = null;
      let hasNextPage = true;
      let pageCount = 0;

      while (hasNextPage && pageCount < CONFIG.maxPages) {
        pageCount++;
        const query = this.buildGraphQLQuery(cursor);
        const apps = await this.fetchGraphQLPage(query);

        if (!apps || !Array.isArray(apps.items)) break;

        allItems = allItems.concat(apps.items);
        hasNextPage = Boolean(apps.pageInfo?.hasNextPage);
        cursor = apps.pageInfo?.endCursor || null;

        if (!hasNextPage || !cursor) break;
      }

      console.log(`[GFN Tampermonkey] Fetched ${allItems.length} raw games across ${pageCount} pages`);
      return this.indexGameItems(allItems);
    }

    indexGameItems(items) {
      const indexed = {};
      let r2pCount = 0;
      let i2pCount = 0;

      for (const game of items) {
        if (!game.variants || !Array.isArray(game.variants)) continue;

        const steamVariant = game.variants.find(v => v.appStore?.toUpperCase() === 'STEAM');
        if (!steamVariant) continue;

        const rawAppId = steamVariant.storeId != null ? String(steamVariant.storeId).trim() : null;
        const appId = rawAppId || this.extractAppId(steamVariant.storeUrl);

        if (!appId) continue;

        const playType = game.gfn?.playType || 'READY_TO_PLAY';
        const isInstall = playType === 'INSTALL_TO_PLAY';

        if (isInstall) {
          i2pCount++;
        } else {
          r2pCount++;
        }

        indexed[String(appId)] = {
          appId: String(appId),
          title: game.title,
          id: game.id,
          status: isInstall ? 'install_to_play' : 'ready_to_play',
          tier: game.gfn?.minimumMembershipTierLabel || null,
          gfnUrl: `https://play.geforcenow.com/games?game-id=${game.id}`
        };
      }

      console.log(`[GFN Tampermonkey] Processed ${Object.keys(indexed).length} Steam games: ${r2pCount} Ready-to-Play, ${i2pCount} Install-to-Play`);
      return indexed;
    }

    async initialize() {
      if (this.isLoaded) return;
      if (this.loadPromise) return this.loadPromise;

      this.loadPromise = (async () => {
        try {
          const cachedTime = GM_getValue(CONFIG.cacheKeyTime, 0);
          const cachedData = GM_getValue(CONFIG.cacheKeyData, null);
          const isExpired = Date.now() - cachedTime > CONFIG.cacheDurationMs;

          if (cachedData && !isExpired && Object.keys(cachedData).length > 0) {
            console.log(`[GFN Tampermonkey] Loaded ${Object.keys(cachedData).length} games from local cache`);
            this.populateMap(cachedData);
            this.isLoaded = true;
            return;
          }

          try {
            const freshData = await this.fetchAllGFNGames();
            GM_setValue(CONFIG.cacheKeyData, freshData);
            GM_setValue(CONFIG.cacheKeyTime, Date.now());
            this.populateMap(freshData);
            this.isLoaded = true;
            console.log(`[GFN Tampermonkey] Game cache updated successfully (${Object.keys(freshData).length} games)`);
          } catch (fetchErr) {
            console.warn('[GFN Tampermonkey] Failed to fetch fresh data:', fetchErr);
            if (cachedData && Object.keys(cachedData).length > 0) {
              console.log('[GFN Tampermonkey] Using expired cache as fallback');
              this.populateMap(cachedData);
              this.isLoaded = true;
            } else {
              throw fetchErr;
            }
          }
        } finally {
          this.loadPromise = null;
        }
      })();

      return this.loadPromise;
    }

    populateMap(dataObject) {
      this.gamesByAppId.clear();
      for (const [appId, game] of Object.entries(dataObject)) {
        this.gamesByAppId.set(String(appId), game);
      }
    }

    checkGame(appId) {
      const game = this.gamesByAppId.get(String(appId));
      if (!game) {
        return { status: 'not_supported', game: null };
      }

      return { status: game.status, game };
    }
  }

  // =========================================================================
  // 3. ИНЖЕКТОР С ИНДИКАТОРОМ ЗАГРУЗКИ
  // =========================================================================

  class SteamGFNInjector {
    constructor(dataManager) {
      this.dataManager = dataManager;
      this.currentAppId = null;
      this.observer = null;
      this.navigationObserver = null;
      this.lastUrl = window.location.href;
      this.isChecking = false;
    }

    getAppIdFromUrl() {
      const match = window.location.pathname.match(/\/app\/(\d+)/);
      return match ? match[1] : null;
    }

    async queryGameStatus(appId) {
      try {
        await this.dataManager.initialize();
        return this.dataManager.checkGame(appId);
      } catch (err) {
        console.error('[GFN Tampermonkey] Query error:', err);
        return { status: 'not_supported', game: null };
      }
    }

    createLoadingRow() {
      const row = document.createElement('div');
      row.className = 'dev_row gfn-status-row';
      row.setAttribute('data-gfn-appid', String(this.currentAppId));
      row.setAttribute('data-gfn-loading', 'true');

      const subtitle = document.createElement('div');
      subtitle.className = 'subtitle column';
      subtitle.textContent = 'GEFORCE NOW:';

      const summary = document.createElement('div');
      summary.className = 'summary column';

      const span = document.createElement('span');
      span.className = 'gfn-status gfn-status--none gfn-status--loading';
      span.title = 'Initial sync: fetching GeForce NOW game catalog (~5-10s)';
      span.textContent = 'Loading... (~5-10s)';

      summary.appendChild(span);
      row.appendChild(subtitle);
      row.appendChild(summary);
      return row;
    }

    createStatusRow(result) {
      const row = document.createElement('div');
      row.className = 'dev_row gfn-status-row';
      row.setAttribute('data-gfn-appid', String(this.currentAppId));

      const subtitle = document.createElement('div');
      subtitle.className = 'subtitle column';
      subtitle.textContent = 'GEFORCE NOW:';

      const summary = document.createElement('div');
      summary.className = 'summary column';

      const status = result?.status || 'not_supported';
      const game = result?.game;

      if (status === 'ready_to_play' && game) {
        const link = document.createElement('a');
        link.className = 'gfn-status gfn-status--ready';
        link.href = game.gfnUrl || `https://play.geforcenow.com/games?game-id=${game.id}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = 'Available on GeForce NOW (Ready to Play) — Click to open';
        link.textContent = 'Ready to Play';
        summary.appendChild(link);
      } else if (status === 'install_to_play' && game) {
        const link = document.createElement('a');
        link.className = 'gfn-status gfn-status--install';
        link.href = game.gfnUrl || `https://play.geforcenow.com/games?game-id=${game.id}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = 'Available on GeForce NOW (Session Download Required) — Click to open';
        link.textContent = 'Install to Play';
        summary.appendChild(link);
      } else {
        const span = document.createElement('span');
        span.className = 'gfn-status gfn-status--none';
        span.title = 'This game is currently not available on NVIDIA GeForce NOW';
        span.textContent = 'Not Supported';
        summary.appendChild(span);
      }

      row.appendChild(subtitle);
      row.appendChild(summary);
      return row;
    }

    findInsertionTarget() {
      const glanceContainers = [
        document.querySelector('.glance_ctn_responsive_left'),
        document.querySelector('.glance_ctn'),
        document.querySelector('.game_details')
      ];

      for (const container of glanceContainers) {
        if (!container) continue;

        const devRows = container.querySelectorAll('.dev_row');
        if (devRows.length > 0) {
          return {
            container: container,
            insertAfter: devRows[devRows.length - 1]
          };
        }

        const fallbackTarget = container.querySelector('.release_date') || container.querySelector('.user_reviews');
        if (fallbackTarget) {
          return {
            container: container,
            insertAfter: fallbackTarget
          };
        }
      }

      return null;
    }

    insertRow(rowElement) {
      const target = this.findInsertionTarget();
      if (!target) return false;

      const existing = document.querySelector('.gfn-status-row');
      if (existing) {
        existing.replaceWith(rowElement);
      } else if (target.insertAfter && target.insertAfter.parentNode) {
        target.insertAfter.parentNode.insertBefore(rowElement, target.insertAfter.nextSibling);
      } else {
        target.container.appendChild(rowElement);
      }
      return true;
    }

    async injectStatus() {
      if (this.isChecking) return;
      this.isChecking = true;

      try {
        const appId = this.getAppIdFromUrl();
        if (!appId) return;

        this.currentAppId = appId;

        // Если строка уже показана и это не loading — не трогаем
        const existingRow = document.querySelector('.gfn-status-row');
        if (existingRow && existingRow.getAttribute('data-gfn-appid') === String(appId) && !existingRow.getAttribute('data-gfn-loading')) {
          return;
        }

        // Если база еще скачивается — сразу покажем аккуратный индикатор Loading... (~5-10s)
        if (!this.dataManager.isLoaded) {
          const loadingRow = this.createLoadingRow();
          this.insertRow(loadingRow);
        }

        const result = await this.queryGameStatus(appId);

        if (this.getAppIdFromUrl() !== appId) return;

        const statusRow = this.createStatusRow(result);
        const inserted = this.insertRow(statusRow);

        if (!inserted) {
          this.waitForContainerAndInject(result, appId);
        } else {
          console.log(`[GFN Tampermonkey] Injected status: "${result.status}" for App ID ${appId}`);
        }
      } catch (err) {
        console.error('[GFN Tampermonkey] Injection error:', err);
      } finally {
        this.isChecking = false;
      }
    }

    waitForContainerAndInject(result, targetAppId) {
      if (this.observer) {
        this.observer.disconnect();
      }

      let attempts = 0;
      const maxAttempts = 20;

      const interval = setInterval(() => {
        attempts++;
        if (this.getAppIdFromUrl() !== targetAppId) {
          clearInterval(interval);
          return;
        }

        const target = this.findInsertionTarget();
        if (target) {
          clearInterval(interval);
          const statusRow = this.createStatusRow(result);
          this.insertRow(statusRow);
          console.log(`[GFN Tampermonkey] Injected status on attempt ${attempts}`);
        } else if (attempts >= maxAttempts) {
          clearInterval(interval);
          console.warn('[GFN Tampermonkey] Timed out waiting for Steam details container');
        }
      }, 500);
    }

    setupNavigationListener() {
      this.navigationObserver = new MutationObserver(() => {
        if (window.location.href !== this.lastUrl) {
          this.lastUrl = window.location.href;
          const newAppId = this.getAppIdFromUrl();
          if (newAppId && newAppId !== this.currentAppId) {
            console.log(`[GFN Tampermonkey] Detected navigation to new App ID: ${newAppId}`);
            this.injectStatus();
          }
        }
      });

      this.navigationObserver.observe(document.body, {
        childList: true,
        subtree: true
      });
    }

    init() {
      if (!this.getAppIdFromUrl()) return;

      this.injectStatus();
      this.setupNavigationListener();
    }
  }

  // =========================================================================
  // 4. ЗАПУСК
  // =========================================================================

  const dataManager = new GFNDataManager();
  const injector = new SteamGFNInjector(dataManager);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => injector.init());
  } else {
    injector.init();
  }

})();
