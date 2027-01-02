// ==UserScript==
// @name         WME Auto Unit Switcher
// @namespace    https://github.com/
// @version      1.0.15-beta.1
// @description  Automatically switches WME units between Metric and Imperial.
// @author       Thynamelessone
// @match        https://www.waze.com/*editor*
// @match        https://beta.waze.com/*editor*
// @exclude      https://www.waze.com/*user/*editor/*
// @grant        none
// @require      https://greasyfork.org/scripts/24851-wazewrap/code/WazeWrap.js
// @downloadURL  https://update.greasyfork.org/scripts/607137/WME%20Auto%20Unit%20Switcher.user.js
// @updateURL    https://update.greasyfork.org/scripts/607137/WME%20Auto%20Unit%20Switcher.user.js
// ==/UserScript==

/* global getWmeSdk, WazeWrap, GM_info */

(function () {
    'use strict';

    const SCRIPT_ID = "WME AUS";
    const SCRIPT_NAME = "WME Auto Unit Switcher";
    const updateMessage = "Smoother measure tool conversions during drag";
    const USERSCRIPT_URL = "https://greasyfork.org/en/scripts/607137-wme-auto-unit-switcher";

    const STORAGE_KEY = 'wme_auto_unit_switcher_country_rules_v2';
    const CUSTOM_RULE_IDS_KEY = 'wme_auto_unit_switcher_custom_rule_ids';
    const COUNTRY_NAMES_STORAGE_KEY = 'wme_auto_unit_switcher_country_names';
    const GLOBAL_MULTI_UNIT_KEY = 'wme_auto_unit_switcher_global_multi_unit';
    const LEGACY_V1_STORAGE_KEY = 'wme_auto_unit_switcher_country_rules';
    const LEGACY_UK_HYBRID_KEY = 'wme_auto_unit_switcher_uk_hybrid';

    const TARGET_ELEMENT_SELECTORS = [
        'wz-subhead3',
        '.length-attribute .value'
    ].join(',');

    const SHADOW_HOST_SELECTORS = [
        'wz-subhead3',
        '[class*="length"]',
        '[class*="unit"]',
        '[class*="panel"]'
    ].join(',');

    // 64x64 inline SVG ruler icon for WME Studio's script bar
    const SCRIPT_ICON_DATA_URL = 'data:image/svg+xml;utf8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="#0099ff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
        '<rect x="3" y="7" width="18" height="10" rx="2" fill="#0099ff" fill-opacity="0.15"/>' +
        '<path d="M7 7v4M11 7v3M15 7v4M19 7v3"/>' +
        '</svg>'
    );

    // Default Country Rules: { unit: 'imperial' | 'metric', multiUnit: boolean }
    const DEFAULT_COUNTRY_RULES = {
        235: { unit: 'imperial', multiUnit: false }, // United States
        234: { unit: 'imperial', multiUnit: false }, // United Kingdom
        182: { unit: 'imperial', multiUnit: false }, // Puerto Rico
        88:  { unit: 'imperial', multiUnit: false }, // Guam
        236: { unit: 'imperial', multiUnit: false }  // U.S. Virgin Islands
    };

    let sdk = null;
    // Map<number, { unit: 'imperial' | 'metric', multiUnit: boolean }>
    let countryRules = new Map();
    // Set<number> of country IDs explicitly added or modified by the user
    let customRuleIds = new Set();
    // Map<number, string> populated from WME SDK & cached in localStorage
    let cachedCountryNames = new Map();
    let sdkCatalogScanned = false;
    let globalMultiUnit = true;
    let lastCountryId = null;
    let activeCountryId = null;
    let multiUnitObserverInitialized = false;
    let permalinkGuardTimer = null;
    let reselectTimer = null;
    let badgeRafId = null;
    let isPointerDragging = false;
    let isSwitchingUnits = false;
    let isApplyingBadges = false;
    let sidebarTabPane = null;
    let isSidebarTabVisible = false;
    let countryListDirty = true;

    const observedShadowRoots = new WeakSet();
    const knownShadowRoots = new Set();
    const trackedBadgeElements = new Set();
    const pendingBadgeElements = new Set();

    function getDisplayName() {
        return (SCRIPT_NAME && SCRIPT_NAME.trim()) || (typeof GM_info !== 'undefined' && GM_info.script.name) || 'WME Auto Unit Switcher';
    }

    function getScriptId() {
        const clean = (SCRIPT_ID || '').trim().replace(/[^a-zA-Z0-9_-]/g, '-');
        return clean.length >= 3 ? clean : 'wme-auto-unit-switcher';
    }

    function isValidCountryName(name) {
        return typeof name === 'string' && name.trim().length > 0 && !/^Country ID:\s*\d+$/i.test(name.trim());
    }

    function setCachedCountryName(id, name, fromSdk = false) {
        if (typeof id !== 'number' || isNaN(id)) return false;
        if (!isValidCountryName(name)) return false;
        const cleanName = name.trim();

        if (fromSdk) {
            for (const [existingId, existingName] of cachedCountryNames.entries()) {
                if (existingId !== id && existingName.toLowerCase() === cleanName.toLowerCase()) {
                    cachedCountryNames.delete(existingId);
                }
            }
        }

        if (cachedCountryNames.get(id) !== cleanName) {
            cachedCountryNames.set(id, cleanName);
            return true;
        }
        return false;
    }

    function loadSettings() {
        cachedCountryNames = new Map();

        try {
            const savedNames = localStorage.getItem(COUNTRY_NAMES_STORAGE_KEY);
            if (savedNames) {
                const parsedNames = JSON.parse(savedNames);
                if (parsedNames && typeof parsedNames === 'object') {
                    Object.entries(parsedNames).forEach(([idStr, name]) => {
                        setCachedCountryName(parseInt(idStr, 10), name);
                    });
                }
            }
        } catch (e) {
            console.error(`${getDisplayName()}: Error loading cached country names.`, e);
        }

        try {
            const globalSaved = localStorage.getItem(GLOBAL_MULTI_UNIT_KEY);
            if (globalSaved !== null) {
                globalMultiUnit = globalSaved === 'true';
            }
        } catch (e) {
            console.error(`${getDisplayName()}: Error loading global multi-unit setting.`, e);
        }

        try {
            const savedCustomIds = localStorage.getItem(CUSTOM_RULE_IDS_KEY);
            if (savedCustomIds) {
                const parsedIds = JSON.parse(savedCustomIds);
                if (Array.isArray(parsedIds)) {
                    customRuleIds = new Set(parsedIds.map(id => parseInt(id, 10)).filter(id => !isNaN(id)));
                }
            }
        } catch (e) {
            console.error(`${getDisplayName()}: Error loading custom rule IDs.`, e);
        }

        try {
            const saved = localStorage.getItem(STORAGE_KEY);
            if (saved) {
                const parsed = JSON.parse(saved);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const map = new Map();
                    Object.entries(parsed).forEach(([idStr, cfg]) => {
                        const id = parseInt(idStr, 10);
                        if (!isNaN(id) && cfg && (cfg.unit === 'imperial' || cfg.unit === 'metric')) {
                            map.set(id, {
                                unit: cfg.unit,
                                multiUnit: Boolean(cfg.multiUnit)
                            });
                            setCachedCountryName(id, cfg.name);
                        }
                    });
                    countryRules = map;
                    return;
                }
            }

            // Migrate legacy v1 rules if present
            const legacySaved = localStorage.getItem(LEGACY_V1_STORAGE_KEY);
            if (legacySaved) {
                const legacyParsed = JSON.parse(legacySaved);
                const legacyUk = localStorage.getItem(LEGACY_UK_HYBRID_KEY);
                const ukEnabled = legacyUk !== null ? legacyUk === 'true' : true;

                if (legacyParsed && typeof legacyParsed === 'object') {
                    const map = new Map();
                    Object.entries(legacyParsed).forEach(([idStr, unit]) => {
                        const id = parseInt(idStr, 10);
                        if (!isNaN(id) && (unit === 'imperial' || unit === 'metric')) {
                            map.set(id, {
                                unit,
                                multiUnit: id === 234 ? ukEnabled : false
                            });
                            if (!Object.prototype.hasOwnProperty.call(DEFAULT_COUNTRY_RULES, id)) {
                                customRuleIds.add(id);
                            }
                        }
                    });
                    countryRules = map;
                    saveSettings();
                    return;
                }
            }
        } catch (e) {
            console.error(`${getDisplayName()}: Error loading settings, using defaults.`, e);
        }

        countryRules = new Map(
            Object.entries(DEFAULT_COUNTRY_RULES).map(([id, cfg]) => [parseInt(id, 10), { ...cfg }])
        );
    }

    function saveSettings() {
        try {
            const obj = {};
            countryRules.forEach((cfg, id) => {
                const knownName = getCountryName(id);
                obj[id] = {
                    unit: cfg.unit,
                    multiUnit: Boolean(cfg.multiUnit),
                    ...(isValidCountryName(knownName) ? { name: knownName } : {})
                };
            });
            localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
            localStorage.setItem(GLOBAL_MULTI_UNIT_KEY, String(globalMultiUnit));
            localStorage.setItem(CUSTOM_RULE_IDS_KEY, JSON.stringify(Array.from(customRuleIds)));
            saveCountryNamesCache();
        } catch (e) {
            console.error(`${getDisplayName()}: Error saving settings.`, e);
        }
    }

    function saveCountryNamesCache() {
        try {
            const namesObj = {};
            cachedCountryNames.forEach((name, id) => {
                if (isValidCountryName(name)) {
                    namesObj[id] = name;
                }
            });
            localStorage.setItem(COUNTRY_NAMES_STORAGE_KEY, JSON.stringify(namesObj));
        } catch (e) {
            console.error(`${getDisplayName()}: Error saving country names cache.`, e);
        }
    }

    function cacheLoadedCountryNames(scanAllSdkIds = false) {
        if (!sdk || !sdk.DataModel || !sdk.DataModel.Countries) return false;
        let updated = false;

        try {
            const topCountry = sdk.DataModel.Countries.getTopCountry();
            if (topCountry && setCachedCountryName(topCountry.id, topCountry.name, true)) {
                updated = true;
            }
        } catch (_) {}

        try {
            const loadedCountries = sdk.DataModel.Countries.getAll() || [];
            for (let i = 0; i < loadedCountries.length; i++) {
                const c = loadedCountries[i];
                if (c && setCachedCountryName(c.id, c.name, true)) {
                    updated = true;
                }
            }
        } catch (_) {}

        if (scanAllSdkIds && !sdkCatalogScanned && sdk.DataModel.Countries.getById) {
            for (let id = 1; id <= 400; id++) {
                try {
                    const c = sdk.DataModel.Countries.getById({ countryId: id });
                    if (c && setCachedCountryName(c.id, c.name, true)) {
                        updated = true;
                    }
                } catch (_) {}
            }
            sdkCatalogScanned = true;
        }

        if (updated) {
            saveCountryNamesCache();
        }

        return updated;
    }

    function getCountryName(countryId) {
        if (sdk && sdk.DataModel && sdk.DataModel.Countries) {
            try {
                const top = sdk.DataModel.Countries.getTopCountry();
                if (top && top.id === countryId && isValidCountryName(top.name)) {
                    setCachedCountryName(countryId, top.name, true);
                    return top.name.trim();
                }
            } catch (_) {}

            if (cachedCountryNames.has(countryId)) {
                return cachedCountryNames.get(countryId);
            }

            try {
                if (sdk.DataModel.Countries.getById) {
                    const c = sdk.DataModel.Countries.getById({ countryId });
                    if (c && isValidCountryName(c.name)) {
                        setCachedCountryName(countryId, c.name, true);
                        return c.name.trim();
                    }
                }
            } catch (_) {}
        }

        if (cachedCountryNames.has(countryId)) {
            return cachedCountryNames.get(countryId);
        }
        return `Country ID: ${countryId}`;
    }

    function resolveCountryInput(rawInput) {
        cacheLoadedCountryNames(false);
        const query = (rawInput || '').trim();
        if (!query || /^\d+$/.test(query)) return null;

        const searchInCache = () => {
            const lowerQuery = query.toLowerCase();
            const allEntries = Array.from(cachedCountryNames.entries());

            const exact = allEntries
                .filter(([, name]) => name.toLowerCase() === lowerQuery)
                .sort((a, b) => a[0] - b[0]);
            if (exact.length > 0) return { id: exact[0][0], name: exact[0][1] };

            const prefix = allEntries
                .filter(([, name]) => name.toLowerCase().startsWith(lowerQuery))
                .sort((a, b) => a[1].length - b[1].length || a[0] - b[0]);
            if (prefix.length > 0) return { id: prefix[0][0], name: prefix[0][1] };

            const partial = allEntries
                .filter(([, name]) => name.toLowerCase().includes(lowerQuery))
                .sort((a, b) => a[1].length - b[1].length || a[0] - b[0]);
            if (partial.length > 0) return { id: partial[0][0], name: partial[0][1] };

            return null;
        };

        const cachedMatch = searchInCache();
        if (cachedMatch) return cachedMatch;

        // Lazy one-time catalog scan only when user submits an unmatched name
        if (!sdkCatalogScanned) {
            cacheLoadedCountryNames(true);
            return searchInCache();
        }
        return null;
    }

    function updateCountryDatalist(datalistEl, rawQuery) {
        if (!datalistEl) return;
        cacheLoadedCountryNames(false);
        const query = (rawQuery || '').trim().toLowerCase();

        if (!query) {
            datalistEl.innerHTML = '';
            return;
        }

        const allValidEntries = Array.from(cachedCountryNames.entries())
            .filter(([, name]) => isValidCountryName(name));

        if (allValidEntries.some(([, name]) => name.toLowerCase() === query)) {
            datalistEl.innerHTML = '';
            return;
        }

        const matches = allValidEntries
            .filter(([, name]) => name.toLowerCase().includes(query))
            .sort((a, b) => {
                const aStarts = a[1].toLowerCase().startsWith(query) ? 0 : 1;
                const bStarts = b[1].toLowerCase().startsWith(query) ? 0 : 1;
                return aStarts - bStarts || a[1].localeCompare(b[1]) || a[0] - b[0];
            });

        datalistEl.innerHTML = matches
            .slice(0, 30)
            .map(([, name]) => `<option value="${name}"></option>`)
            .join('');
    }

    function getRuleForCountry(countryId) {
        return countryRules.get(countryId) || { unit: 'metric', multiUnit: false };
    }

    function isMultiUnitActiveForCurrentCountry() {
        if (globalMultiUnit) return true;
        if (activeCountryId == null) return false;
        return Boolean(getRuleForCountry(activeCountryId).multiUnit);
    }

    // --- SDK & WazeWrap Bootstrap ---

    async function bootstrap() {
        try {
            if (window.SDK_INITIALIZED) {
                await window.SDK_INITIALIZED;
            } else {
                await new Promise((resolve) => {
                    if (typeof getWmeSdk === 'function') return resolve();
                    window.addEventListener('wme-initialized', resolve, { once: true });
                });
            }

            sdk = getWmeSdk({
                scriptId: getScriptId(),
                scriptName: getDisplayName()
            });

            if (!sdk.State || !sdk.State.isReady()) {
                await sdk.Events.once({ eventName: 'wme-ready' });
            }

            waitForWazeWrap();
        } catch (err) {
            console.error(`${getDisplayName()}: Failed to initialize WME SDK.`, err);
        }
    }

    function waitForWazeWrap(tries = 1) {
        if (typeof WazeWrap !== 'undefined' && WazeWrap.Ready) {
            init(true);
        } else if (tries < 50) {
            setTimeout(() => waitForWazeWrap(++tries), 200);
        } else {
            console.warn(`${getDisplayName()}: WazeWrap did not load in time, continuing with SDK only.`);
            init(false);
        }
    }

    async function init(hasWazeWrap = true) {
        const displayName = getDisplayName();

        loadSettings();
        injectStudioStyles();
        await registerSidebarTab(displayName);
        setupMultiUnitObserver();

        sdk.Events.on({ eventName: 'wme-map-move-end', eventHandler: onMapUpdate });
        sdk.Events.on({ eventName: 'wme-map-data-loaded', eventHandler: onMapUpdate });

        if (hasWazeWrap && updateMessage && updateMessage.trim() !== "") {
            const scriptVersion = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '';
            WazeWrap.Interface.ShowScriptUpdate(
                displayName,
                scriptVersion,
                updateMessage,
                USERSCRIPT_URL || "https://github.com/Thynamelessone/WME-AutoUnitSwitcher",
                ""
            );
        }

        onMapUpdate();
        console.log(`${displayName}: Initialized with WME SDK.`);
    }

    // --- Targeted Multi-Unit Conversion (wz-subhead3, .length-attribute .value) ---

    function formatNumber(val) {
        return val >= 100
            ? Math.round(val).toLocaleString()
            : val.toFixed(1).replace(/\.0$/, '');
    }

    function formatConversionFromFeet(feetValue) {
        const yards = feetValue / 3;
        const meters = feetValue * 0.3048;
        return `(${formatNumber(yards)} yd / ${formatNumber(meters)} m)`;
    }

    function formatConversionFromMeters(metersValue) {
        const yards = metersValue / 0.9144;
        const feet = metersValue / 0.3048;
        return `(${formatNumber(yards)} yd / ${formatNumber(feet)} ft)`;
    }

    function findMatchingTargetElement(node) {
        if (!node) return null;
        const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
        if (el.id === 'wme-aus-container' || (el.closest && el.closest('#wme-aus-container'))) return null;
        if (el.classList && el.classList.contains('wme-aus-extra-unit')) return el.parentElement || null;

        if (typeof el.matches === 'function' && el.matches(TARGET_ELEMENT_SELECTORS)) {
            return el;
        }
        if (typeof el.closest === 'function') {
            const matchedAncestor = el.closest(TARGET_ELEMENT_SELECTORS);
            if (matchedAncestor) return matchedAncestor;
        }
        return null;
    }

    function registerShadowRootsIn(rootNode) {
        if (!rootNode || typeof rootNode.querySelectorAll !== 'function') return;
        if (rootNode.nodeType === Node.ELEMENT_NODE && rootNode.shadowRoot) {
            knownShadowRoots.add(rootNode.shadowRoot);
            observeRootForMultiUnit(rootNode.shadowRoot);
        }
        rootNode.querySelectorAll(SHADOW_HOST_SELECTORS).forEach((el) => {
            if (el.shadowRoot) {
                knownShadowRoots.add(el.shadowRoot);
                observeRootForMultiUnit(el.shadowRoot);
            }
        });
    }

    function collectTargetElementsInSubtree(rootNode, resultSet) {
        if (!rootNode) return;
        if (rootNode.nodeType === Node.ELEMENT_NODE && rootNode.id === 'wme-aus-container') return;

        if (typeof rootNode.querySelectorAll === 'function') {
            rootNode.querySelectorAll(TARGET_ELEMENT_SELECTORS).forEach((el) => {
                if (!el.closest || !el.closest('#wme-aus-container')) {
                    resultSet.add(el);
                }
            });
            registerShadowRootsIn(rootNode);
        }

        if (rootNode.nodeType === Node.ELEMENT_NODE && rootNode.shadowRoot) {
            knownShadowRoots.add(rootNode.shadowRoot);
            observeRootForMultiUnit(rootNode.shadowRoot);
            collectTargetElementsInSubtree(rootNode.shadowRoot, resultSet);
        }
    }

    function flushPendingBadgeElements() {
        badgeRafId = null;
        if (isApplyingBadges || pendingBadgeElements.size === 0) return;

        if (!isMultiUnitActiveForCurrentCountry()) {
            pendingBadgeElements.clear();
            clearMultiUnitNodes();
            return;
        }

        const batch = Array.from(pendingBadgeElements);
        pendingBadgeElements.clear();

        isApplyingBadges = true;
        try {
            for (let i = 0; i < batch.length; i++) {
                processTargetElement(batch[i]);
            }
        } finally {
            isApplyingBadges = false;
        }
    }

    function scheduleBadgeBatch(elements) {
        elements.forEach((el) => pendingBadgeElements.add(el));
        if (badgeRafId !== null) return;
        badgeRafId = requestAnimationFrame(flushPendingBadgeElements);
    }

    function observeRootForMultiUnit(rootNode) {
        if (!rootNode || observedShadowRoots.has(rootNode)) return;
        observedShadowRoots.add(rootNode);

        const observer = new MutationObserver((mutations) => {
            if (isApplyingBadges || !isMultiUnitActiveForCurrentCountry()) return;

            const elementsToCheck = new Set();

            for (let i = 0; i < mutations.length; i++) {
                const mutation = mutations[i];
                const matchedFromTarget = findMatchingTargetElement(mutation.target);
                if (matchedFromTarget) {
                    elementsToCheck.add(matchedFromTarget);
                }

                if (mutation.type === 'childList') {
                    if (mutation.target && typeof mutation.target.querySelectorAll === 'function') {
                        mutation.target.querySelectorAll(TARGET_ELEMENT_SELECTORS).forEach((el) => {
                            if (!el.closest || !el.closest('#wme-aus-container')) {
                                elementsToCheck.add(el);
                            }
                        });
                    }
                    for (let j = 0; j < mutation.addedNodes.length; j++) {
                        const node = mutation.addedNodes[j];
                        const matchedAdded = findMatchingTargetElement(node);
                        if (matchedAdded) elementsToCheck.add(matchedAdded);
                        if (node.nodeType === Node.ELEMENT_NODE) {
                            collectTargetElementsInSubtree(node, elementsToCheck);
                        }
                    }
                }
            }

            if (elementsToCheck.size > 0) {
                scheduleBadgeBatch(elementsToCheck);
            }
        });

        observer.observe(rootNode, {
            childList: true,
            subtree: true,
            characterData: true
        });
    }

    function setupMultiUnitObserver() {
        if (multiUnitObserverInitialized) return;
        multiUnitObserverInitialized = true;

        document.addEventListener('pointerdown', () => {
            isPointerDragging = true;
        }, { passive: true });

        const endPointerDrag = () => {
            isPointerDragging = false;
            if (pendingBadgeElements.size > 0) {
                scheduleBadgeBatch([]);
            } else if (trackedBadgeElements.size > 0) {
                scheduleBadgeBatch(Array.from(trackedBadgeElements));
            }
        };

        document.addEventListener('pointerup', endPointerDrag, { passive: true });
        document.addEventListener('pointercancel', endPointerDrag, { passive: true });

        observeRootForMultiUnit(document.body);
    }

    function clearMultiUnitNodes() {
        isApplyingBadges = true;
        try {
            trackedBadgeElements.forEach((el) => {
                if (!el || !el.isConnected) return;
                el.querySelectorAll('.wme-aus-extra-unit').forEach(badge => badge.remove());
                delete el.dataset.wmeAusVal;
            });
            trackedBadgeElements.clear();

            const removeInRoot = (root) => {
                if (!root) return;
                root.querySelectorAll('.wme-aus-extra-unit').forEach(el => el.remove());
                root.querySelectorAll('[data-wme-aus-val]').forEach(el => {
                    delete el.dataset.wmeAusVal;
                });
            };
            removeInRoot(document.body);
            knownShadowRoots.forEach(removeInRoot);
        } finally {
            isApplyingBadges = false;
        }
    }

    function removeBadgeFromElement(el) {
        if (!el) return;
        el.querySelectorAll('.wme-aus-extra-unit').forEach(badge => badge.remove());
        delete el.dataset.wmeAusVal;
        trackedBadgeElements.delete(el);
    }

    function processTargetElement(el) {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
        if (el.id === 'wme-aus-container' || (el.closest && el.closest('#wme-aus-container'))) return;

        let rawText = '';
        for (let i = 0; i < el.childNodes.length; i++) {
            const child = el.childNodes[i];
            if (child.nodeType === Node.TEXT_NODE) {
                rawText += child.nodeValue;
            } else if (child.nodeType === Node.ELEMENT_NODE && !child.classList.contains('wme-aus-extra-unit')) {
                rawText += child.textContent;
            }
        }

        const trimmedText = rawText.trim();
        const match = trimmedText.match(/^(\d[\d,]*\.?\d*)\s*(ft|feet|m|meters?|metres?)\b/i);
        if (!match) {
            if (!isPointerDragging) {
                removeBadgeFromElement(el);
            }
            return;
        }

        const numericVal = parseFloat(match[1].replace(/,/g, ''));
        const unitToken = match[2].toLowerCase();

        if (isNaN(numericVal) || numericVal <= 0) {
            if (!isPointerDragging) {
                removeBadgeFromElement(el);
            }
            return;
        }

        const isFeet = unitToken === 'ft' || unitToken === 'feet';
        const stateKey = `${isFeet ? 'ft' : 'm'}:${numericVal}`;
        const conversionText = isFeet
            ? formatConversionFromFeet(numericVal)
            : formatConversionFromMeters(numericVal);

        let badge = el.querySelector('.wme-aus-extra-unit');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'wme-aus-extra-unit';
            badge.style.cssText = 'font-size: 0.9em; opacity: 0.9; font-weight: 500; white-space: nowrap; margin-left: 4px; display: inline;';
            el.appendChild(badge);
        } else if (el.lastElementChild !== badge) {
            el.appendChild(badge);
        }

        if (badge.textContent !== conversionText) {
            badge.textContent = conversionText;
        }
        el.dataset.wmeAusVal = stateKey;
        trackedBadgeElements.add(el);
    }

    function updateMultiUnitNodes() {
        if (!isMultiUnitActiveForCurrentCountry()) {
            clearMultiUnitNodes();
            return;
        }

        const targetElements = new Set();
        collectTargetElementsInSubtree(document.body, targetElements);
        knownShadowRoots.forEach((root) => collectTargetElementsInSubtree(root, targetElements));

        isApplyingBadges = true;
        try {
            targetElements.forEach(processTargetElement);
        } finally {
            isApplyingBadges = false;
        }
    }

    // --- WME Studio Theme-Aware CSS (with full fallbacks) ---

    function injectStudioStyles() {
        if (document.getElementById('wme-aus-styles')) return;

        const style = document.createElement('style');
        style.id = 'wme-aus-styles';
        style.textContent = `
            #wme-aus-container {
                --aus-bg: var(--wme-studio-surface, var(--background_default, #ffffff));
                --aus-text: var(--wme-studio-text, var(--content_default, #202124));
                --aus-muted: var(--wme-studio-text-muted, var(--content_p2, #666666));
                --aus-border: var(--wme-studio-border, var(--hairline, #dadce0));
                --aus-input: var(--wme-studio-input, var(--background_variant, #f5f6f7));
                --aus-hover: var(--wme-studio-hover, #ebedef);
                --aus-accent: var(--wme-studio-accent, var(--primary, #0099ff));
                --aus-on-accent: var(--wme-studio-on-accent, #ffffff);
                --aus-radius: var(--wme-studio-radius, 4px);
                --aus-btn-radius: var(--wme-studio-button-radius, 4px);

                padding: 10px;
                font-family: var(--ws-font, 'Open Sans', sans-serif);
                font-size: 13px;
                color: var(--aus-text);
                background: var(--aus-bg);
                display: block !important;
                visibility: visible !important;
                opacity: 1 !important;
                width: 100%;
                box-sizing: border-box;
            }

            html[data-wme-studio-theme="dark"] #wme-aus-container,
            html[data-wme-studio-theme="black"] #wme-aus-container {
                color-scheme: dark;
            }

            #wme-aus-container h4 {
                margin-top: 0;
                font-weight: 600;
                color: var(--aus-text);
            }

            .wme-aus-desc {
                color: var(--aus-muted);
                font-size: 12px;
                margin-bottom: 10px;
            }

            #wme-aus-status {
                background: var(--aus-input);
                border-left: 3px solid var(--aus-accent);
                border-radius: var(--aus-radius);
                padding: 6px 8px;
                margin-bottom: 12px;
                font-size: 12px;
                color: var(--aus-text);
            }

            .wme-aus-option-box {
                display: flex;
                align-items: flex-start;
                gap: 8px;
                padding: 6px 8px;
                margin-bottom: 12px;
                background: var(--aus-input);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-radius);
                font-size: 12px;
                cursor: pointer;
            }

            .wme-aus-option-box input {
                margin-top: 2px;
                cursor: pointer;
            }

            .wme-aus-input-row {
                display: flex;
                gap: 5px;
                margin-bottom: 10px;
            }

            #wme-aus-add-id {
                flex: 1;
                min-width: 0;
                padding: 4px 6px;
                background: var(--aus-input);
                color: var(--aus-text);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-radius);
                font-size: 12px;
            }

            #wme-aus-add-id.wme-aus-input-error {
                border-color: #e06c75;
            }

            #wme-aus-add-unit {
                padding: 4px 6px;
                background: var(--aus-input);
                color: var(--aus-text);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-radius);
                font-size: 12px;
                cursor: pointer;
            }

            #wme-aus-add-btn {
                padding: 4px 10px;
                background: var(--aus-accent);
                color: var(--aus-on-accent);
                border: none;
                border-radius: var(--aus-btn-radius);
                cursor: pointer;
                font-size: 12px;
                font-weight: 600;
                white-space: nowrap;
            }

            .wme-aus-section-title {
                font-weight: 600;
                margin-bottom: 6px;
                font-size: 12px;
                border-bottom: 1px solid var(--aus-border);
                padding-bottom: 4px;
                color: var(--aus-text);
            }

            #wme-aus-country-list {
                max-height: 300px;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                gap: 6px;
                margin-bottom: 12px;
            }

            .wme-aus-country-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
                padding: 5px 8px;
                background: var(--aus-input);
                color: var(--aus-text);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-radius);
                margin: 0;
                font-weight: normal;
                transition: background-color 0.15s ease;
            }

            html[data-wme-studio-motion="reduced"] .wme-aus-country-row {
                transition: none;
            }

            .wme-aus-country-row:hover {
                background: var(--aus-hover);
            }

            .wme-aus-country-info {
                flex: 1;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .wme-aus-country-id {
                color: var(--aus-muted);
            }

            .wme-aus-row-controls {
                display: flex;
                align-items: center;
                gap: 5px;
                flex-shrink: 0;
            }

            .wme-aus-unit-select {
                padding: 2px 4px;
                background: var(--aus-bg);
                color: var(--aus-text);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-radius);
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
            }

            .wme-aus-unit-select.is-imperial {
                color: #e06c75;
            }

            .wme-aus-unit-select.is-metric {
                color: #4caf50;
            }

            .wme-aus-multi-toggle {
                display: inline-flex;
                align-items: center;
                gap: 3px;
                padding: 2px 5px;
                background: var(--aus-bg);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-radius);
                font-size: 10px;
                color: var(--aus-muted);
                cursor: pointer;
                margin: 0;
                user-select: none;
            }

            .wme-aus-multi-toggle input {
                margin: 0;
                cursor: pointer;
            }

            .wme-aus-multi-toggle.is-active {
                color: var(--aus-accent);
                border-color: var(--aus-accent);
                font-weight: 600;
            }

            .wme-aus-remove-btn {
                padding: 1px 5px;
                background: transparent;
                color: var(--aus-muted);
                border: 1px solid transparent;
                border-radius: var(--aus-radius);
                cursor: pointer;
                font-size: 12px;
                line-height: 1.4;
            }

            .wme-aus-remove-btn:hover {
                color: #e06c75;
                border-color: var(--aus-border);
                background: var(--aus-bg);
            }

            #wme-aus-reset-btn {
                width: 100%;
                padding: 6px;
                background: var(--aus-input);
                color: var(--aus-text);
                border: 1px solid var(--aus-border);
                border-radius: var(--aus-btn-radius);
                cursor: pointer;
                font-size: 12px;
            }

            #wme-aus-reset-btn:hover {
                background: var(--aus-hover);
            }

            .wme-aus-footer {
                margin-top: 8px;
                font-size: 11px;
                color: var(--aus-muted);
                text-align: right;
            }
        `;
        document.head.appendChild(style);
    }

    // --- Core Unit Switching Logic (SDK) ---

    function hasSelectedSegments() {
        try {
            const sel = sdk && sdk.Editing && sdk.Editing.getSelection ? sdk.Editing.getSelection() : null;
            return Boolean(sel && Array.isArray(sel.ids) && sel.ids.length > 0);
        } catch (_) {
            return false;
        }
    }

    function onMapUpdate() {
        cacheLoadedCountryNames(false);
        checkAndSetUnits();
        countryListDirty = true;
        if (isSidebarTabVisible && sidebarTabPane) {
            refreshCountryListUI(sidebarTabPane);
        }
        updateMultiUnitNodes();
    }

    function checkAndSetUnits(force = false) {
        if (!sdk || isSwitchingUnits) return;

        const topCountry = sdk.DataModel.Countries.getTopCountry();
        if (!topCountry) return;

        const countryId = topCountry.id;
        activeCountryId = countryId;

        setCachedCountryName(countryId, topCountry.name, true);

        if (!isMultiUnitActiveForCurrentCountry()) {
            clearMultiUnitNodes();
        }

        const rule = getRuleForCountry(countryId);
        const shouldBeImperial = rule.unit === 'imperial';
        const prefs = sdk.Settings.getUserSettings();
        const isCurrentlyImperial = Boolean(prefs && prefs.isImperial);
        const targetRadioId = shouldBeImperial ? 'prefs-unit-imperial' : 'prefs-unit-metric';
        const targetRadio = document.getElementById(targetRadioId);
        const domOutOfSync = Boolean(targetRadio && !targetRadio.checked);
        const needsSwitch = (shouldBeImperial !== isCurrentlyImperial) || domOutOfSync;

        if (!needsSwitch) {
            updateStatusBanner(topCountry.name, shouldBeImperial);
            return;
        }

        if (!force && countryId === lastCountryId && !domOutOfSync) {
            return;
        }

        if (!force && lastCountryId === null && hasSelectedSegments()) {
            if (!permalinkGuardTimer) {
                permalinkGuardTimer = setTimeout(() => {
                    permalinkGuardTimer = null;
                    checkAndSetUnits(true);
                }, 400);
            }
            return;
        }

        lastCountryId = countryId;
        setWMEUnits(shouldBeImperial, topCountry.name);
    }

    function setWMEUnits(useImperial, countryName) {
        isSwitchingUnits = true;
        try {
            if (document.activeElement && typeof document.activeElement.blur === 'function') {
                document.activeElement.blur();
            }

            const prevSelection = sdk && sdk.Editing && sdk.Editing.getSelection
                ? sdk.Editing.getSelection()
                : null;
            const selectedIds = prevSelection && Array.isArray(prevSelection.ids)
                ? [...prevSelection.ids]
                : [];

            if (selectedIds.length > 0 && sdk.Editing && typeof sdk.Editing.setSelection === 'function') {
                sdk.Editing.setSelection({ ids: [] });
            }

            sdk.Settings.setUserSettings({ isImperial: useImperial });

            const targetId = useImperial ? 'prefs-unit-imperial' : 'prefs-unit-metric';
            const radioBtn = document.getElementById(targetId);
            if (radioBtn && !radioBtn.checked) {
                radioBtn.click();
            }

            if (selectedIds.length > 0 && sdk.Editing && typeof sdk.Editing.setSelection === 'function') {
                if (reselectTimer) {
                    clearTimeout(reselectTimer);
                }
                reselectTimer = setTimeout(() => {
                    reselectTimer = null;
                    try {
                        sdk.Editing.setSelection({ ids: selectedIds });
                    } catch (_) {}
                }, 150);
            }

            const unitLabel = useImperial ? 'Imperial (ft/mi)' : 'Metric (m/km)';
            console.log(`${getDisplayName()}: Switched to ${unitLabel} for ${countryName}.`);
            updateStatusBanner(countryName, useImperial);
        } catch (err) {
            console.error(`${getDisplayName()}: Failed to switch units.`, err);
        } finally {
            setTimeout(() => {
                isSwitchingUnits = false;
            }, 200);
        }
    }

    // --- UI & Sidebar Registration (SDK) ---

    function buildUIElement(displayName) {
        const version = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '';

        const container = document.createElement('div');
        container.id = 'wme-aus-container';
        container.innerHTML = `
            <h4>${displayName}</h4>
            <p class="wme-aus-desc">
                Configure <b>Imperial</b> or <b>Metric</b> units per country. Unlisted countries default to <b>Metric</b>.
            </p>

            <div id="wme-aus-status">
                Detecting country...
            </div>

            <label class="wme-aus-option-box">
                <input type="checkbox" id="wme-aus-global-multi-chk" ${globalMultiUnit ? 'checked' : ''} />
                <span>
                    <b>Show Multiple Units Globally</b><br>
                    <small style="display: block; color: var(--aus-muted); text-wrap: wrap;">Show <code>(yd / m)</code> or <code>(yd / ft)</code> in all countries.</small>
                </span>
            </label>

            <div class="wme-aus-input-row">
                <input type="text" id="wme-aus-add-id" list="wme-aus-country-datalist" placeholder="Search country name" />
                <datalist id="wme-aus-country-datalist"></datalist>
                <select id="wme-aus-add-unit" title="Unit system for this country">
                    <option value="imperial">Imperial</option>
                    <option value="metric">Metric</option>
                </select>
                <button id="wme-aus-add-btn" type="button">Add</button>
            </div>

            <div class="wme-aus-section-title">
                Configured & Loaded Map Countries
            </div>
            <div id="wme-aus-country-list"></div>

            <button id="wme-aus-reset-btn" type="button">
                Reset to Defaults
            </button>
            <div class="wme-aus-footer">
                v${version}
            </div>
        `;

        const globalMultiChk = container.querySelector('#wme-aus-global-multi-chk');
        const addBtn = container.querySelector('#wme-aus-add-btn');
        const addInput = container.querySelector('#wme-aus-add-id');
        const countryDatalist = container.querySelector('#wme-aus-country-datalist');
        const addUnitSelect = container.querySelector('#wme-aus-add-unit');
        const resetBtn = container.querySelector('#wme-aus-reset-btn');

        globalMultiChk.addEventListener('change', (e) => {
            globalMultiUnit = e.target.checked;
            saveSettings();
            countryListDirty = true;
            refreshCountryListUI(container);
            if (isMultiUnitActiveForCurrentCountry()) {
                updateMultiUnitNodes();
            } else {
                clearMultiUnitNodes();
            }
        });

        addInput.addEventListener('input', () => {
            addInput.classList.remove('wme-aus-input-error');
            updateCountryDatalist(countryDatalist, addInput.value);
        });

        const handleAddCountry = () => {
            const resolved = resolveCountryInput(addInput.value);
            const selectedUnit = addUnitSelect.value === 'imperial' ? 'imperial' : 'metric';
            if (resolved && resolved.id > 0) {
                setCachedCountryName(resolved.id, resolved.name, true);
                const existing = countryRules.get(resolved.id);
                countryRules.set(resolved.id, {
                    unit: selectedUnit,
                    multiUnit: existing ? existing.multiUnit : false
                });
                customRuleIds.add(resolved.id);
                saveSettings();
                addInput.value = '';
                countryDatalist.innerHTML = '';
                addInput.classList.remove('wme-aus-input-error');
                countryListDirty = true;
                refreshCountryListUI(container);
                checkAndSetUnits(true);
            } else {
                addInput.classList.add('wme-aus-input-error');
            }
        };

        addBtn.addEventListener('click', handleAddCountry);
        addInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') handleAddCountry();
        });

        resetBtn.addEventListener('click', () => {
            countryRules = new Map(
                Object.entries(DEFAULT_COUNTRY_RULES).map(([id, cfg]) => [parseInt(id, 10), { ...cfg }])
            );
            customRuleIds = new Set();
            globalMultiUnit = true;
            globalMultiChk.checked = true;
            saveSettings();
            countryListDirty = true;
            refreshCountryListUI(container);
            checkAndSetUnits(true);
            if (isMultiUnitActiveForCurrentCountry()) {
                updateMultiUnitNodes();
            } else {
                clearMultiUnitNodes();
            }
        });

        refreshCountryListUI(container, true);
        const topCountry = sdk.DataModel.Countries.getTopCountry();
        if (topCountry) {
            const isImp = getRuleForCountry(topCountry.id).unit === 'imperial';
            updateStatusBanner(topCountry.name, isImp, container);
        }

        return container;
    }

    async function registerSidebarTab(displayName) {
        try {
            const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
            sidebarTabPane = tabPane;

            tabLabel.innerText = 'Auto Units';
            tabLabel.title = `${displayName} Settings`;
            tabLabel.dataset.scriptName = displayName;
            tabLabel.dataset.iconUrl = (typeof GM_info !== 'undefined' && GM_info.script.icon) || SCRIPT_ICON_DATA_URL;
            if (USERSCRIPT_URL) {
                tabLabel.dataset.userscriptUrl = USERSCRIPT_URL;
            }

            const mount = () => {
                if (!tabPane) return false;
                if (!tabPane.querySelector('#wme-aus-container')) {
                    tabPane.appendChild(buildUIElement(displayName));
                }
                return true;
            };

            if (!mount()) {
                const observer = new MutationObserver(() => {
                    if (mount()) observer.disconnect();
                });
                observer.observe(document.body, { childList: true, subtree: true });
            }

            tabLabel.addEventListener('click', () => {
                mount();
                isSidebarTabVisible = true;
                cacheLoadedCountryNames(false);
                refreshCountryListUI(tabPane, true);
            });

            document.addEventListener('click', (e) => {
                if (!tabLabel.contains(e.target) && tabPane && !tabPane.contains(e.target)) {
                    isSidebarTabVisible = false;
                }
            }, { passive: true });
        } catch (err) {
            console.error(`${displayName}: Error registering SDK sidebar tab:`, err);
        }
    }

    function updateStatusBanner(countryName, isImperial, root = sidebarTabPane || document) {
        const statusEl = root.querySelector('#wme-aus-status');
        if (statusEl) {
            const multiLabel = isMultiUnitActiveForCurrentCountry()
                ? (isImperial ? ' + yd/m' : ' + yd/ft')
                : '';
            statusEl.innerHTML = `Active: <b>${countryName}</b><br>Mode: <b>${isImperial ? 'Imperial (ft/mi)' : 'Metric (m/km)'}${multiLabel}</b>`;
        }
    }

    function refreshCountryListUI(root = sidebarTabPane || document, force = false) {
        const listContainer = root.querySelector('#wme-aus-country-list');
        if (!listContainer || !sdk) return;
        if (!force && !countryListDirty && listContainer.childElementCount > 0) return;

        const knownCountries = new Map();
        const loadedIds = new Set();

        const loadedCountries = sdk.DataModel.Countries.getAll() || [];
        for (let i = 0; i < loadedCountries.length; i++) {
            const c = loadedCountries[i];
            if (c && typeof c.id === 'number') {
                setCachedCountryName(c.id, c.name, true);
            }
        }

        if (typeof activeCountryId === 'number') {
            loadedIds.add(activeCountryId);
            knownCountries.set(activeCountryId, getCountryName(activeCountryId));
        }

        customRuleIds.forEach(id => {
            if (!knownCountries.has(id)) {
                knownCountries.set(id, getCountryName(id));
            }
        });

        const sortedEntries = Array.from(knownCountries.entries())
            .filter(([id]) => loadedIds.has(id) || customRuleIds.has(id))
            .sort((a, b) => a[1].localeCompare(b[1]));

        const fragment = document.createDocumentFragment();
        sortedEntries.forEach(([id, name]) => {
            const rule = getRuleForCountry(id);
            const currentUnit = rule.unit;
            const isMulti = Boolean(rule.multiUnit);
            const isDefaultCountry = Object.prototype.hasOwnProperty.call(DEFAULT_COUNTRY_RULES, id);
            const isCustomized = customRuleIds.has(id);
            const multiToggleLabel = currentUnit === 'imperial' ? '+yd/m' : '+yd/ft';
            const multiToggleTitle = currentUnit === 'imperial'
                ? 'Show Yards & Meters next to Feet'
                : 'Show Yards & Feet next to Meters';

            const row = document.createElement('div');
            row.className = 'wme-aus-country-row';
            row.dataset.countryId = String(id);
            row.dataset.countryName = name;

            row.innerHTML = `
                <span class="wme-aus-country-info" title="${name} (${id})">
                    ${name} <small class="wme-aus-country-id">(${id})</small>
                </span>
                <span class="wme-aus-row-controls">
                    <select class="wme-aus-unit-select ${currentUnit === 'imperial' ? 'is-imperial' : 'is-metric'}" data-country-id="${id}">
                        <option value="imperial" ${currentUnit === 'imperial' ? 'selected' : ''}>Imperial</option>
                        <option value="metric" ${currentUnit === 'metric' ? 'selected' : ''}>Metric</option>
                    </select>
                    ${!globalMultiUnit ? `
                        <label class="wme-aus-multi-toggle ${isMulti ? 'is-active' : ''}" title="${multiToggleTitle}">
                            <input type="checkbox" ${isMulti ? 'checked' : ''} />
                            <span>${multiToggleLabel}</span>
                        </label>
                    ` : ''}
                    ${isCustomized ? `<button type="button" class="wme-aus-remove-btn" title="${isDefaultCountry ? 'Restore default rule' : 'Remove custom rule'}">✕</button>` : ''}
                </span>
            `;

            const select = row.querySelector('.wme-aus-unit-select');
            select.addEventListener('change', (e) => {
                setCachedCountryName(id, name, true);
                const newUnit = e.target.value === 'imperial' ? 'imperial' : 'metric';
                const prev = getRuleForCountry(id);
                countryRules.set(id, { unit: newUnit, multiUnit: prev.multiUnit });
                customRuleIds.add(id);
                saveSettings();
                countryListDirty = true;
                refreshCountryListUI(root, true);
                checkAndSetUnits(true);
                updateMultiUnitNodes();
            });

            const multiChk = row.querySelector('.wme-aus-multi-toggle input');
            if (multiChk) {
                multiChk.addEventListener('change', (e) => {
                    setCachedCountryName(id, name, true);
                    const prev = getRuleForCountry(id);
                    countryRules.set(id, { unit: prev.unit, multiUnit: e.target.checked });
                    customRuleIds.add(id);
                    saveSettings();
                    countryListDirty = true;
                    refreshCountryListUI(root, true);
                    if (id === activeCountryId) {
                        const topCountry = sdk.DataModel.Countries.getTopCountry();
                        if (topCountry) {
                            updateStatusBanner(topCountry.name, prev.unit === 'imperial', root);
                        }
                        if (isMultiUnitActiveForCurrentCountry()) {
                            updateMultiUnitNodes();
                        } else {
                            clearMultiUnitNodes();
                        }
                    }
                });
            }

            const removeBtn = row.querySelector('.wme-aus-remove-btn');
            if (removeBtn) {
                removeBtn.addEventListener('click', () => {
                    if (isDefaultCountry) {
                        countryRules.set(id, { ...DEFAULT_COUNTRY_RULES[id] });
                    } else {
                        countryRules.delete(id);
                    }
                    customRuleIds.delete(id);
                    saveSettings();
                    countryListDirty = true;
                    refreshCountryListUI(root, true);
                    checkAndSetUnits(true);
                    updateMultiUnitNodes();
                });
            }

            fragment.appendChild(row);
        });

        listContainer.replaceChildren(fragment);
        countryListDirty = false;
    }

    bootstrap();
})();