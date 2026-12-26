// ==UserScript==
// @name         SubsGigs Spot Alerts
// @namespace    https://subsgigs-alpha.vercel.app/
// @version      19.0.0
// @description  Alerts when an ongoing campaign has open spots.
// @match        https://subsgigs-alpha.vercel.app/*
// @run-at       document-start
// @grant        GM_notification
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      kemvnhqbfaztwyhcerqh.supabase.co
// ==/UserScript==

(() => {
    'use strict';

    const origError = console.error;
    console.error = function (...args) {
        if (typeof args[0] === 'string' && args[0].includes('Minified React error #418')) return;
        origError.apply(console, args);
    };

    const CONFIG = {
        capacityPollMs: 500,
        absentMs: 1500,
        maintenanceInterval: 10 * 60 * 1000,

        renewBelowMs: 8 * 60 * 1000,
        dangerBelowMs: 130 * 1000,

        vercelWaitMs: 60 * 1000,
        vercelWaitMaxMs: 5 * 60 * 1000,

        supabaseUrl: 'https://kemvnhqbfaztwyhcerqh.supabase.co',
        supabaseKey: 'sb_publishable_p1bpyo6pXEiVtXTVso4W_A_XYfLmOqv',

        alertTickMs: 300,
        alertFreshMs: 5000,
        alertRecheckMs: 2000,
        alertCooldownMs: 5 * 60 * 1000
    };

    const ID_RE = /\/campaigns\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
    const ENTERED_KEY = 'sg_entered';
    const ENTERED_RE = /already entered this campaign/i;

    const entered = new Set();
    const held = new Set();
    const spotCounts = new Map();
    const alertOpenSince = new Map();
    const alertGoneSince = new Map();
    const alertSentThisOpen = new Set();
    const alertLastSent = new Map();
    const alertNextCheck = new Map();
    const alertChecking = new Set();

    let reservationsReady = false;
    let userHasPriority = false;
    let capacityOkAt = 0;
    let capacityRunning = false;
    let feedUp = false;
    let alertLiveUnknownLogged = false;
    let vercelPauseUntil = 0;
    let vercelBackoffMs = CONFIG.vercelWaitMs;
    let hud = null;
    let hudMode = 'READY';
    let pendingHud = null;
    let triedReset = false;
    let loginNavStarted = false;

    function desktopNotice(title, text) {
        try {
            if (typeof GM_notification === 'function') {
                GM_notification({ title: title, text: text, timeout: 4000, highlight: true });
            }
        } catch (e) {}
    }

    function isSnagPage() {
        const heading = document.querySelector('h1');
        return !!(heading && /hit a snag/i.test(heading.textContent || ''));
    }

    function isLoginPage() {
        return location.pathname === '/login' || location.pathname.startsWith('/login/');
    }

    function gmGet(key, fallback) {
        try {
            if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        } catch (e) {}
        return fallback;
    }

    function gmSet(key, value) {
        try {
            if (typeof GM_setValue === 'function') GM_setValue(key, value);
        } catch (e) {}
    }

    function isCampaignId(id) {
        return typeof id === 'string' && ID_RE.test(`/campaigns/${id}`);
    }

    function loadEntered() {
        try {
            const list = JSON.parse(gmGet(ENTERED_KEY, '[]') || '[]');
            if (Array.isArray(list)) list.forEach(id => { if (isCampaignId(id)) entered.add(id); });
        } catch (e) {}
    }

    function markEntered(campaignId) {
        if (!isCampaignId(campaignId) || entered.has(campaignId)) return;
        entered.add(campaignId);
        gmSet(ENTERED_KEY, JSON.stringify([...entered].slice(-500)));
    }

    function alreadyHandled(campaignId) {
        return entered.has(campaignId) || held.has(campaignId);
    }

    function cookieJar() {
        const jar = new Map();
        const parts = document.cookie ? document.cookie.split('; ') : [];
        for (let i = 0; i < parts.length; i++) {
            const eq = parts[i].indexOf('=');
            if (eq < 1) continue;
            const name = parts[i].slice(0, eq);
            let value = parts[i].slice(eq + 1);
            try { value = decodeURIComponent(value); } catch (e) {}
            jar.set(name, value);
        }
        return jar;
    }

    function authCookieBase() {
        for (const name of cookieJar().keys()) {
            const match = name.match(/^(sb-[a-z0-9]+-auth-token)(?:\.\d+)?$/);
            if (match) return match[1];
        }
        return 'sb-kemvnhqbfaztwyhcerqh-auth-token';
    }

    function decodeBase64Url(text) {
        let b64 = text.replace(/-/g, '+').replace(/_/g, '/');
        if (b64.length % 4) b64 += '='.repeat(4 - (b64.length % 4));
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    function encodeBase64Url(text) {
        const bytes = new TextEncoder().encode(text);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
    }

    function readSession() {
        const jar = cookieJar();
        const names = [...jar.keys()].filter(name => /^sb-[a-z0-9]+-auth-token(?:\.\d+)?$/.test(name));
        if (!names.length) return null;

        const base = names[0].replace(/\.\d+$/, '');
        let raw = '';
        names
            .filter(name => name === base || name.startsWith(base + '.'))
            .sort((a, b) => {
                const ai = a === base ? -1 : Number(a.slice(base.length + 1));
                const bi = b === base ? -1 : Number(b.slice(base.length + 1));
                return ai - bi;
            })
            .forEach(name => { raw += jar.get(name) || ''; });

        if (!raw) return null;
        if (raw.startsWith('base64-')) {
            try { raw = decodeBase64Url(raw.slice('base64-'.length)); }
            catch (e) { return null; }
        }
        try { return JSON.parse(raw); }
        catch (e) { return null; }
    }

    function expiryLeft(session) {
        if (!session) return null;
        let expMs = null;
        if (typeof session.expires_at === 'number') expMs = session.expires_at * 1000;
        else if (session.access_token) {
            try {
                const body = JSON.parse(decodeBase64Url(session.access_token.split('.')[1]));
                if (typeof body.exp === 'number') expMs = body.exp * 1000;
            } catch (e) {}
        }
        return expMs == null ? null : expMs - Date.now();
    }

    function userId() {
        const session = readSession();
        if (!session || !session.access_token) return '';
        try {
            const body = JSON.parse(decodeBase64Url(session.access_token.split('.')[1]));
            return typeof body.sub === 'string' ? body.sub : '';
        } catch (e) {
            return '';
        }
    }

    function supabaseGet(path) {
        const session = readSession();
        const token = session && session.access_token;
        if (!token) return Promise.resolve(null);
        return fetch(`${CONFIG.supabaseUrl}${path}`, {
            cache: 'no-store',
            headers: {
                apikey: CONFIG.supabaseKey,
                Authorization: `Bearer ${token}`,
                Accept: 'application/json'
            }
        }).then(async response => {
            if (!response.ok) return null;
            const data = await response.json();
            return Array.isArray(data) ? data : null;
        }).catch(() => null);
    }

    async function syncProfile() {
        const me = userId();
        const path = me
            ? `/rest/v1/profiles?select=has_priority_access&id=eq.${me}&limit=1`
            : '/rest/v1/profiles?select=has_priority_access&limit=1';
        const rows = await supabaseGet(path);
        if (rows && rows[0]) userHasPriority = !!rows[0].has_priority_access;
    }

    let reservationSync = null;
    let lastPollMs = 0;

    function syncReservations() {
        if (!reservationSync) {
            reservationSync = readReservations().finally(() => { reservationSync = null; });
        }
        return reservationSync;
    }

    async function readReservations() {
        try {
            const me = userId();
            const rows = await supabaseGet('/rest/v1/campaign_spot_reservations?select=campaign_id,profile_id,expires_at,released_at&released_at=is.null');
            if (!rows) return;
            const now = Date.now();
            held.clear();
            rows.forEach(row => {
                if (!row || !isCampaignId(row.campaign_id) || row.released_at) return;
                if (me && row.profile_id && row.profile_id !== me) return;
                const until = Date.parse(row.expires_at);
                if (!Number.isFinite(until) || until <= now) return;
                held.add(row.campaign_id);
            });
        } finally {
            reservationsReady = true;
        }
    }

    function chunkCookie(name, value) {
        const limit = 3180;
        const encoded = encodeURIComponent(value);
        if (encoded.length <= limit) return [{ name, value }];

        const parts = [];
        let rest = encoded;
        while (rest.length > 0) {
            let piece = rest.slice(0, limit);
            const pct = piece.lastIndexOf('%');
            if (pct > limit - 3) piece = piece.slice(0, pct);
            while (piece.length > 0) {
                try {
                    decodeURIComponent(piece);
                    break;
                } catch (e) {
                    if (piece.length > 3 && piece.at(-3) === '%') piece = piece.slice(0, -3);
                    else throw e;
                }
            }
            parts.push(decodeURIComponent(piece));
            rest = rest.slice(piece.length);
        }
        return parts.map((part, index) => ({ name: `${name}.${index}`, value: part }));
    }

    function writeSession(session) {
        const base = authCookieBase();
        const value = 'base64-' + encodeBase64Url(JSON.stringify(session));
        const chunks = chunkCookie(base, value);
        const keep = new Set(chunks.map(chunk => chunk.name));
        const maxAge = 34560000;

        for (const name of cookieJar().keys()) {
            if ((name === base || name.startsWith(base + '.')) && !keep.has(name)) {
                document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
            }
        }
        for (const chunk of chunks) {
            document.cookie = `${chunk.name}=${encodeURIComponent(chunk.value)}; Max-Age=${maxAge}; Path=/; SameSite=Lax`;
        }
    }

    function rotateSession(session) {
        return new Promise(resolve => {
            if (!session || !session.refresh_token || typeof GM_xmlhttpRequest !== 'function') {
                resolve(false);
                return;
            }
            GM_xmlhttpRequest({
                method: 'POST',
                url: `${CONFIG.supabaseUrl}/auth/v1/token?grant_type=refresh_token`,
                headers: {
                    'Content-Type': 'application/json',
                    apikey: CONFIG.supabaseKey,
                    Authorization: `Bearer ${CONFIG.supabaseKey}`
                },
                data: JSON.stringify({ refresh_token: session.refresh_token }),
                timeout: 8000,
                onload(response) {
                    try {
                        const data = JSON.parse(response.responseText || '{}');
                        if (response.status !== 200 || !data.access_token || !data.refresh_token) {
                            resolve(false);
                            return;
                        }
                        writeSession({
                            ...session,
                            access_token: data.access_token,
                            refresh_token: data.refresh_token,
                            expires_in: data.expires_in,
                            expires_at: data.expires_at,
                            token_type: data.token_type || session.token_type || 'bearer',
                            user: data.user || session.user
                        });
                        resolve(true);
                    } catch (e) {
                        resolve(false);
                    }
                },
                onerror() { resolve(false); },
                ontimeout() { resolve(false); }
            });
        });
    }

    function scheduleRotate(session, recover) {
        const until = Number(gmGet('sg_rotate_until', 0));
        if (Date.now() < until) return;
        gmSet('sg_rotate_until', Date.now() + 8000);
        setHud(recover ? 'RENEWING AFTER SNAG' : 'RENEWING LOGIN');

        rotateSession(session).then(ok => {
            if (ok) {
                gmSet('sg_rotate_fails', 0);
                gmSet('sg_rotate_until', Date.now() + 20 * 60 * 1000);
                gmSet('sg_was_in', 1);
                setHud('LOGIN RENEWED');
                return;
            }

            const fails = Number(gmGet('sg_rotate_fails', 0)) + 1;
            gmSet('sg_rotate_fails', fails);
            gmSet('sg_rotate_until', 0);
            const left = expiryLeft(readSession());
            if (recover || fails >= 2 || left == null || left <= CONFIG.dangerBelowMs) goLogin();
        });
    }

    function storedLogin() {
        return {
            username: String(gmGet('sg_user', '') || '').trim().replace(/^@/, ''),
            password: String(gmGet('sg_pass', '') || '')
        };
    }

    function goLogin() {
        if (!gmGet('sg_auto', 1)) {
            setHud('AUTO LOGIN PAUSED');
            return;
        }
        const creds = storedLogin();
        if (!creds.username || !creds.password) {
            setHud('SET LOGIN IN MENU');
            return;
        }
        if (Number(gmGet('sg_login_fails', 0)) >= 3) {
            setHud('LOGIN FAILED');
            return;
        }
        if (isLoginPage()) {
            armLogin();
            return;
        }
        if (loginNavStarted) return;
        loginNavStarted = true;
        setHud('AUTO LOGIN');
        location.replace('/login');
    }

    function armLogin() {
        if (!gmGet('sg_auto', 1)) {
            setHud('AUTO LOGIN PAUSED');
            return;
        }
        const creds = storedLogin();
        if (!creds.username || !creds.password) {
            setHud('SET LOGIN IN MENU');
            return;
        }
        if (Number(gmGet('sg_login_fails', 0)) >= 3) {
            setHud('LOGIN FAILED');
            return;
        }
        if (window.__sgLoginArmed) return;
        window.__sgLoginArmed = true;

        const trySubmit = () => {
            const form = document.querySelector('form');
            const user = form && form.querySelector('input[name="username"]');
            const pass = form && form.querySelector('input[name="password"]');
            const actionKeyInput = form && form.querySelector('input[name="$ACTION_KEY"]');
            if (!form || !user || !pass || !actionKeyInput) return false;

            const alertBox = form.querySelector('[role="alert"]');
            if (alertBox && alertBox.textContent.trim()) {
                const fails = Number(gmGet('sg_login_fails', 0)) + 1;
                gmSet('sg_login_fails', fails);
                setHud(fails >= 3 ? 'LOGIN FAILED' : 'LOGIN REJECTED');
                return true;
            }

            const last = Number(gmGet('sg_login_at', 0));
            if (Date.now() - last < 4000) return true;

            user.value = creds.username;
            pass.value = creds.password;
            gmSet('sg_login_at', Date.now());
            setHud('AUTO LOGIN');
            form.submit();
            return true;
        };

        if (trySubmit()) return;
        const loginObserver = new MutationObserver(() => {
            if (trySubmit()) loginObserver.disconnect();
        });
        loginObserver.observe(document.documentElement, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', () => trySubmit(), { once: true });
    }

    function evaluateSession() {
        if (isLoginPage()) {
            armLogin();
            return;
        }

        const session = readSession();
        const left = expiryLeft(session);

        if (session && left > CONFIG.renewBelowMs) {
            gmSet('sg_was_in', 1);
            gmSet('sg_rotate_fails', 0);
            gmSet('sg_login_fails', 0);
            return;
        }

        if (session && left > CONFIG.dangerBelowMs) {
            scheduleRotate(session, false);
            return;
        }

        setHud(session ? 'TOKEN RISK' : 'SIGNED OUT');

        if (session && session.refresh_token && Number(gmGet('sg_rotate_fails', 0)) < 2) {
            scheduleRotate(session, true);
            return;
        }

        if (gmGet('sg_was_in', 0) || storedLogin().username) goLogin();
    }

    function watchPage() {
        if (isLoginPage()) return;
        if (!isSnagPage()) return;

        const session = readSession();
        const left = expiryLeft(session);
        if (session && left > CONFIG.dangerBelowMs) {
            if (triedReset) return;
            triedReset = true;
            const button = [...document.querySelectorAll('button')]
                .find(node => /try again/i.test(node.textContent || ''));
            if (button) button.click();
            return;
        }

        setHud('SNAG');
        if (Date.now() < Number(gmGet('sg_rotate_until', 0))) return;
        if (session && session.refresh_token && Number(gmGet('sg_rotate_fails', 0)) < 2) {
            scheduleRotate(session, true);
            return;
        }
        goLogin();
    }

    function createHUD() {
        if (hud || !document.body) return;
        try {
            hud = document.createElement('div');
            hud.id = 'sg-v18-hud';
            Object.assign(hud.style, {
                position: 'fixed',
                top: '10px',
                right: '10px',
                zIndex: '999999',
                padding: '6px 12px',
                background: 'rgba(17, 24, 39, 0.95)',
                color: '#10B981',
                border: '1px solid #374151',
                borderRadius: '20px',
                font: '11px monospace',
                fontWeight: 'bold',
                pointerEvents: 'none',
                boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
                backdropFilter: 'blur(4px)'
            });
            document.body.appendChild(hud);
            renderHUD(pendingHud || 'READY');
            pendingHud = null;
        } catch (e) {
            hud = null;
        }
    }

    function setHud(mode) {
        pendingHud = mode;
        hudMode = mode;
        if (document.body) renderHUD(mode);
    }

    function renderHUD(mode = 'READY') {
        if (!hud) {
            createHUD();
            if (!hud) return;
        }

        if (mode.includes('FAILED') || mode.includes('SIGNED OUT') || mode.includes('VERCEL') || mode.includes('PAUSED') || mode.includes('FEED DOWN')) {
            hud.style.borderColor = '#EF4444';
            hud.style.color = '#FCA5A5';
        } else if (mode.includes('RENEWED') || mode.includes('WATCHING')) {
            hud.style.borderColor = '#10B981';
            hud.style.color = '#10B981';
        } else if (
            mode.includes('RENEW') || mode.includes('LOGIN') || mode.includes('TOKEN') ||
            mode.includes('SNAG') || mode.includes('REJECTED')
        ) {
            hud.style.borderColor = '#F59E0B';
            hud.style.color = '#FCD34D';
        } else {
            hud.style.borderColor = '#374151';
            hud.style.color = '#9CA3AF';
        }

        hud.textContent = `SG v19.0.0 | ${mode}`;
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function noteVercelLimit() {
        if (Date.now() < vercelPauseUntil) return;
        const wait = vercelBackoffMs;
        vercelPauseUntil = Date.now() + wait;
        vercelBackoffMs = Math.min(vercelBackoffMs * 2, CONFIG.vercelWaitMaxMs);
        setHud(`PAUSED ${Math.ceil(wait / 1000)}s`);
    }

    async function fetchHtml(url, { pauseOnLimit = true } = {}) {
        const response = await fetch(url, {
            credentials: 'include',
            cache: 'no-store',
            priority: 'high'
        });
        if (response.status === 429) {
            if (pauseOnLimit) noteVercelLimit();
            return null;
        }
        if (response.status >= 500) return null; // site down for a moment: try again, no pause
        const html = await response.text();
        if (String(response.url || '').includes('/login') || /sign in to subsgigs/i.test(html)) {
            goLogin();
            return null;
        }
        return html;
    }

    function spotsLeft(campaignId) {
        const url = `${CONFIG.supabaseUrl}/rest/v1/campaign_capacity?select=spots_left&campaign_id=eq.${campaignId}`;
        return fetch(url, {
            cache: 'no-store',
            headers: {
                apikey: CONFIG.supabaseKey,
                Authorization: `Bearer ${CONFIG.supabaseKey}`,
                Accept: 'application/json'
            }
        }).then(async response => {
            if (!response.ok) return null;
            const rows = await response.json();
            if (!Array.isArray(rows) || !rows.length) return 0;
            const count = Number(rows[0].spots_left);
            return Number.isFinite(count) ? count : null;
        }).catch(() => null);
    }

    let liveOnlyMode = 'embed';
    function supaGet(path) {
        return fetch(`${CONFIG.supabaseUrl}${path}`, {
            cache: 'no-store',
            headers: {
                apikey: CONFIG.supabaseKey,
                Authorization: `Bearer ${CONFIG.supabaseKey}`,
                Accept: 'application/json'
            }
        }).then(async response => {
            if (!response.ok) return { ok: false, status: response.status };
            const rows = await response.json();
            return Array.isArray(rows) ? { ok: true, rows } : { ok: false, status: 0 };
        }).catch(() => ({ ok: false, status: 0 }));
    }

    // Only campaigns whose status is live (the capacity view also lists ended and draft ones)
    async function fetchOpenSpots() {
        if (liveOnlyMode === 'embed') {
            const r = await supaGet('/rest/v1/campaign_capacity?select=campaign_id,spots_left,campaigns!inner(status)&campaigns.status=eq.live&spots_left=gt.0');
            if (r.ok) return r.rows;
            if (r.status === 400 || r.status === 404 || r.status === 406) liveOnlyMode = 'intersect';
            return null;
        }
        const [cap, live] = await Promise.all([
            supaGet('/rest/v1/campaign_capacity?select=campaign_id,spots_left&spots_left=gt.0'),
            supabaseGet('/rest/v1/campaigns?select=id&status=eq.live')
        ]);
        // campaigns is closed to the public key, so it is read with the signed-in session
        if (!cap.ok || !live) return null;
        const ids = new Set(live.map(x => x && x.id));
        return cap.rows.filter(x => x && ids.has(x.campaign_id));
    }

    async function pollCapacity() {
        if (capacityRunning || isLoginPage()) return;
        capacityRunning = true;
        const startedAt = Date.now();
        try {
            const rows = await fetchOpenSpots();
            if (!rows) {
                if (feedUp && Date.now() - capacityOkAt > CONFIG.alertFreshMs) {
                    feedUp = false;
                    setHud('FEED DOWN');
                }
                return;
            }
            capacityOkAt = Date.now();
            lastPollMs = capacityOkAt - startedAt;
            spotCounts.clear();
            rows.forEach(row => {
                const n = Number(row && row.spots_left);
                if (row && row.campaign_id && n > 0) spotCounts.set(row.campaign_id, n);
            });
            if (!feedUp) {
                feedUp = true;
                setHud('WATCHING');
            }
        } catch (e) {
        } finally {
            capacityRunning = false;
        }
    }

    async function liveStatus(campaignId) {
        const now = Date.now();
        const rows = await supabaseGet(`/rest/v1/campaigns?select=live_at,priority_access_window_seconds&id=eq.${campaignId}&limit=1`);
        if (rows && rows[0]) {
            const liveAt = Date.parse(rows[0].live_at);
            const seconds = Number(rows[0].priority_access_window_seconds) || 0;
            if (Number.isFinite(liveAt)) {
                if (liveAt > now) return { ok: false, retryAt: liveAt };
                const publicAt = liveAt + seconds * 1000;
                if (seconds > 0 && publicAt > now && !userHasPriority) return { ok: false, retryAt: publicAt };
                return { ok: true, known: true };
            }
        }
        return { ok: true, known: false };
    }

    async function enteredStatus(campaignId) {
        if (Date.now() < vercelPauseUntil) return null;
        let html = null;
        try { html = await fetchHtml(`${location.origin}/campaigns/${campaignId}`); } catch (e) {}
        if (html == null) return null;
        vercelBackoffMs = CONFIG.vercelWaitMs;
        return ENTERED_RE.test(html);
    }

    async function verifyAndAlert(campaignId) {
        alertChecking.add(campaignId);
        try {
            const left = await spotsLeft(campaignId);
            if (!(left > 0)) {
                alertNextCheck.set(campaignId, Date.now() + CONFIG.alertRecheckMs);
                return;
            }
            const live = await liveStatus(campaignId);
            if (!live.ok) {
                const t = Date.now();
                alertNextCheck.set(campaignId, Math.max(t + 500, Math.min(live.retryAt + 100, t + 30000)));
                return;
            }
            const isEntered = await enteredStatus(campaignId);
            if (isEntered) {
                markEntered(campaignId);
                return;
            }
            if (alertSentThisOpen.has(campaignId) || !spotCounts.has(campaignId) || alreadyHandled(campaignId)) return;

            alertSentThisOpen.add(campaignId);
            alertLastSent.set(campaignId, Date.now());
            alertReopened.delete(campaignId);
            saveAlertTimes();
            const lines = [`${location.origin}/campaigns/${campaignId}`];
            if (!live.known) lines.push('Could not confirm it has opened to you.');
            if (isEntered == null) lines.push('Could not confirm you have not already entered it.');
            if (!live.known && !alertLiveUnknownLogged) {
                alertLiveUnknownLogged = true;
                console.log('[sg] live_at lookup unavailable, alerting on capacity only');
            }
            console.log(`[sg] spot alert ${campaignId} spots=${left} live=${live.known ? 'checked' : 'unverified'} entered=${isEntered == null ? 'unverified' : 'no'}`);
            desktopNotice(`Spots available: ${left}`, lines.join('\n'));
            if (AUTO_CLAIM && isEntered === false && !directHandles(campaignId)) claimSpot(campaignId);
        } catch (e) {
        } finally {
            alertChecking.delete(campaignId);
        }
    }

    // alert times survive page reloads so a reload does not re-alert every open campaign
    const ALERT_KEY = 'sg_alert_last';
    const alertReopened = new Set();
    function saveAlertTimes() {
        try {
            const cut = Date.now() - 60 * 60 * 1000;
            const o = {};
            alertLastSent.forEach((t, id) => { if (t > cut) o[id] = t; });
            gmSet(ALERT_KEY, JSON.stringify(o));
        } catch (e) {}
    }
    function loadAlertTimes() {
        try {
            const o = JSON.parse(gmGet(ALERT_KEY, '{}') || '{}');
            Object.keys(o).forEach(id => { if (isCampaignId(id)) alertLastSent.set(id, Number(o[id]) || 0); });
        } catch (e) {}
    }

    // ---- opt-in auto-claim (AUTO_CLAIM=1) ----
    const AUTO_CLAIM = !!gmGet('sg_autoclaim', false);
    const CLAIM_KEY = 'sg_claim_pending';
    const TRIES_KEY = 'sg_claim_tries';
    const MAX_CLAIM_TRIES = 5;
    const CLAIM_WINDOW_MS = 10 * 60 * 1000;

    function getTries(id) {
        try {
            const t = JSON.parse(gmGet(TRIES_KEY, 'null') || 'null');
            if (t && t.id === id && Date.now() - t.at < CLAIM_WINDOW_MS) return t.n;
        } catch (e) {}
        return 0;
    }
    function recentTry(id) {
        try {
            const t = JSON.parse(gmGet(TRIES_KEY, 'null') || 'null');
            return !!(t && t.id === id && Date.now() - t.at < 8000);
        } catch (e) { return false; }
    }
    function setTries(id, n) { gmSet(TRIES_KEY, JSON.stringify({ id: id, n: n, at: Date.now() })); }
    function clearTries() { gmSet(TRIES_KEY, 'null'); }

    function findSaveButton(campaignId) {
        const clickable = n => n && !n.disabled && n.getAttribute('aria-disabled') !== 'true';
        const isSave = n => /save a spot/i.test(n.textContent || '');
        if (location.pathname.indexOf(campaignId) !== -1) {
            return [...document.querySelectorAll('button')].find(n => isSave(n) && clickable(n)) || null;
        }
        const link = document.querySelector(`a[href*="${campaignId}"]`);
        let node = link;
        for (let i = 0; node && i < 8; i++, node = node.parentElement) {
            const btn = [...node.querySelectorAll('button')].find(n => isSave(n) && clickable(n));
            if (btn) return btn;
        }
        return null;
    }

    function reloadForClaim(campaignId) {
        gmSet(CLAIM_KEY, JSON.stringify({ id: campaignId, at: Date.now() }));
        const target = `${location.origin}/campaigns/${campaignId}`;
        if (location.pathname.indexOf(campaignId) !== -1) location.reload();
        else location.href = target;
    }

    // After a click: wait, check for a hold. If none and the spot is still open, reload and try again.
    async function confirmClaim(campaignId) {
        await new Promise(r => setTimeout(r, 3000));
        await syncReservations();
        const ok = held.has(campaignId) || entered.has(campaignId);
        if (ok) {
            clearTries();
            desktopNotice('Spot claim: secured',
                `${location.origin}/campaigns/${campaignId}\nSubmit your entry before the hold runs out.`);
            return;
        }
        const n = getTries(campaignId);
        const stillOpen = spotCounts.has(campaignId);
        if (stillOpen && n < MAX_CLAIM_TRIES) {
            console.log(`[sg] auto-claim no hold yet, reloading (try ${n}/${MAX_CLAIM_TRIES}) ${campaignId}`);
            reloadForClaim(campaignId);
            return;
        }
        clearTries();
        desktopNotice('Spot claim: unconfirmed',
            `${location.origin}/campaigns/${campaignId}\n` + (stillOpen
                ? `No hold after ${n} tries. Check manually.`
                : 'The spot closed before a hold showed. Someone else likely took it.'));
    }

    function clickAndConfirm(campaignId, btn) {
        const n = getTries(campaignId) + 1;
        setTries(campaignId, n);
        console.log(`[sg] auto-claim click try ${n} ${campaignId}`);
        btn.click();
        confirmClaim(campaignId);
    }

    async function claimSpot(campaignId) {
        if (alreadyHandled(campaignId) || Date.now() < vercelPauseUntil) return;
        if (getTries(campaignId) >= MAX_CLAIM_TRIES || recentTry(campaignId)) return;
        const btn = findSaveButton(campaignId);
        if (btn) { clickAndConfirm(campaignId, btn); return; }
        if (location.pathname.indexOf(campaignId) === -1) {
            console.log(`[sg] auto-claim opening campaign page ${campaignId}`);
            reloadForClaim(campaignId);
        }
    }

    // ---- direct save: send the site's own "Save a spot" request without opening the page ----
    const ACTION_KEY = 'sg_reserve_action';
    const DIRECT_RETRY_MS = 2000;
    const ACTION_RE = /createServerReference\)\("([0-9a-f]{30,})",[^)]*?"reserveCampaignSpot"\)/;
    const directState = new Map();
    let reserveAction = String(gmGet(ACTION_KEY, '') || '');
    let actionLoading = null;

    // The request id changes when the site is redeployed, so it is read from the site's own code
    function loadReserveAction() {
        if (actionLoading) return actionLoading;
        actionLoading = (async () => {
            // a refused background read must not stop spots being saved
            const html = await fetchHtml(`${location.origin}/campaigns`, { pauseOnLimit: false });
            if (html == null) return false;
            const chunks = [...new Set(html.match(/\/_next\/static\/chunks\/[A-Za-z0-9_~.\-/]+?\.js/g) || [])];
            const found = await Promise.all(chunks.map(async path => {
                const response = await fetch(path);
                const match = response.ok && (await response.text()).match(ACTION_RE);
                return match ? match[1] : '';
            }));
            const id = found.find(Boolean) || '';
            if (!id) {
                console.log('[sg] direct save unavailable, using the campaign page');
            } else if (id !== reserveAction) {
                console.log('[sg] direct save ready');
            }
            reserveAction = id;
            gmSet(ACTION_KEY, id);
            return !!id;
        })().catch(() => false).finally(() => { actionLoading = null; });
        return actionLoading;
    }

    function reserveResult(line) {
        const match = line.match(/^[0-9a-f]+:(\{.*\})$/);
        if (!match) return null;
        let data = null;
        try { data = JSON.parse(match[1]); } catch (e) { return null; }
        if (typeof data.success === 'string' && data.success) return { kind: 'success', message: data.success };
        if (typeof data.error === 'string' && data.error) return { kind: 'refused', message: data.error };
        return null;
    }

    // Returns as soon as the line with the outcome arrives; the site may still be sending the redrawn page.
    async function readReserve(response) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let rest = '';
        for (;;) {
            const { done, value } = await reader.read();
            rest += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
            const lines = rest.split('\n');
            rest = lines.pop();
            for (const line of lines) {
                const result = reserveResult(line);
                if (!result) continue;
                reader.cancel().catch(() => {});
                return result;
            }
            if (done) return { kind: 'unknown' };
        }
    }

    async function postReserve(campaignId) {
        // same body React sends for the Save a spot form
        const body = new FormData();
        body.append('_1_campaignId', campaignId);
        body.append('0', '[{},"$K1"]');
        const sentAt = Date.now();
        let status = 'no answer';
        let firstByte = null;
        let result = { kind: 'unknown' };
        try {
            const response = await fetch(`${location.origin}/campaigns/${campaignId}`, {
                method: 'POST',
                credentials: 'include',
                cache: 'no-store',
                redirect: 'manual',
                priority: 'high',
                headers: { 'Next-Action': reserveAction, Accept: 'text/x-component' },
                body
            });
            firstByte = Date.now() - sentAt;
            status = response.status;
            if (response.status === 429) noteVercelLimit();
            else if (response.status >= 500) result = { kind: 'down' };
            else if (response.status === 404) result = { kind: 'stale' };
            else if (response.ok) result = await readReserve(response);
        } catch (e) {}
        console.log(`[sg] save request: status=${status} site-replied=${firstByte == null ? '-' : firstByte + 'ms'} outcome-read=${Date.now() - sentAt}ms result=${result.kind} last-spot-check=${lastPollMs}ms ${campaignId}`);
        return result;
    }

    function directHandles(campaignId) {
        const state = directState.get(campaignId);
        return !!(reserveAction && state && !state.fallback);
    }

    function secured(campaignId, ms) {
        held.add(campaignId);
        clearTries();
        console.log(`[sg] direct save secured in ${ms}ms ${campaignId}`);
        desktopNotice('Spot claim: secured',
            `${location.origin}/campaigns/${campaignId}\nSaved ${(ms / 1000).toFixed(1)}s after the bot saw the spot.\nSubmit your entry before the hold runs out.`);
    }

    const NOTE_GAP_MS = 10 * 60 * 1000;
    const notedAt = new Map();

    // one Telegram note per campaign and reason, so retries don't flood the chat
    function noteNotSaved(campaignId, reason) {
        const key = `${campaignId} ${reason}`;
        if (Date.now() - (notedAt.get(key) || 0) < NOTE_GAP_MS) return;
        notedAt.set(key, Date.now());
        desktopNotice('Spot claim: not saved', `${location.origin}/campaigns/${campaignId}\n${reason}`);
    }

    function retryIn(campaignId, state, ms) {
        state.nextAt = Date.now() + ms;
        setTimeout(() => directClaim(campaignId), ms + 5);
    }

    async function directClaim(campaignId) {
        if (!reserveAction || alreadyHandled(campaignId) || Date.now() < vercelPauseUntil) return;
        let state = directState.get(campaignId);
        if (!state) {
            state = { seenAt: Date.now(), tries: 0, downs: 0, openAt: 0, nextAt: 0, running: false, done: false, fallback: false };
            directState.set(campaignId, state);
        }
        if (state.running || state.done || state.fallback || Date.now() < state.nextAt) return;
        state.running = true;
        try {
            let result = await postReserve(campaignId);
            if (result.kind === 'stale' && await loadReserveAction()) result = await postReserve(campaignId);

            if (result.kind === 'success') {
                state.done = true;
                secured(campaignId, Date.now() - state.seenAt);
                return;
            }
            // the answer may be a refusal or unreadable while a hold exists, so check the account
            await syncReservations();
            if (held.has(campaignId)) {
                state.done = true;
                secured(campaignId, Date.now() - state.seenAt);
                return;
            }
            if (result.kind === 'down' && state.downs < 2) {
                state.downs += 1;
                console.log(`[sg] site is down, trying again (${state.downs}/2) ${campaignId}`);
                retryIn(campaignId, state, 700);
                return;
            }
            if (result.kind === 'refused') {
                state.downs = 0;
                console.log(`[sg] direct save refused: ${result.message} ${campaignId}`);
                if (/already (entered|in\b|applied|pending|submitted)|entry.{0,20}pending/i.test(result.message)) {
                    markEntered(campaignId);
                    noteNotSaved(campaignId, `You are already in: ${result.message}`);
                    return;
                }
                const live = await liveStatus(campaignId);
                if (!live.ok) {
                    noteNotSaved(campaignId, `Not open to you yet. Will try at ${new Date(live.retryAt).toISOString().slice(11, 19)} UTC.`);
                    scheduleClaim(campaignId, live.retryAt);
                    state.nextAt = live.retryAt;
                    return;
                }
                // a hair early at the opening time: try again almost at once
                if (state.openAt && Date.now() - state.openAt < 3000) {
                    retryIn(campaignId, state, 250);
                    return;
                }
                noteNotSaved(campaignId, result.message);
                state.tries += 1;
                const giveUp = state.tries >= MAX_CLAIM_TRIES;
                const rest = manual.has(campaignId) ? MANUAL_REST_MS : CONFIG.alertCooldownMs;
                state.nextAt = Date.now() + (giveUp ? rest : DIRECT_RETRY_MS);
                if (giveUp) state.tries = 0;
                return;
            }
            if (Date.now() < vercelPauseUntil) return;
            console.log(`[sg] direct save got no readable answer, using the campaign page ${campaignId}`);
            state.fallback = true;
            loadReserveAction(); // the request id may be out of date
            claimSpot(campaignId);
        } finally {
            state.running = false;
        }
    }

    // ---- campaigns picked from Telegram (/retry, /watchall): tried until saved, entered or no longer live ----
    const MANUAL_KEY = 'sg_manual';
    const MANUAL_REST_MS = 30 * 1000; // pause after MAX_CLAIM_TRIES refusals, so a stuck campaign does not flood the site
    const MANUAL_CHECK_MS = 10 * 1000;
    const manual = new Map();

    // not live yet, as opposed to over: the start time is ahead (or has only just passed)
    function upcoming(row) {
        return !!row && Date.parse(row.live_at) > Date.now() - 5 * 60 * 1000;
    }

    function loadManual() {
        try {
            const list = JSON.parse(gmGet(MANUAL_KEY, '[]') || '[]');
            list.forEach(e => { if (e && isCampaignId(e.id)) manual.set(e.id, { seenLive: !!e.seenLive, gone: 0 }); });
        } catch (e) {}
    }

    function saveManual() {
        gmSet(MANUAL_KEY, JSON.stringify([...manual].map(([id, e]) => ({ id, seenLive: e.seenLive }))));
    }

    function addManual(campaignId, live) {
        manual.set(campaignId, { seenLive: live, gone: 0 });
        // forget an earlier cooldown so the next try is immediate
        const state = directState.get(campaignId);
        if (state && !state.running) directState.delete(campaignId);
    }

    function dropHandled() {
        let dropped = false;
        manual.forEach((e, id) => { if (alreadyHandled(id)) dropped = manual.delete(id); });
        if (dropped) saveManual();
    }

    async function checkManual() {
        if (!manual.size) return;
        if (!reserveAction) loadReserveAction();
        const ids = [...manual.keys()];
        const rows = await supabaseGet(`/rest/v1/campaigns?select=id,status,live_at&id=in.(${ids.join(',')})`);
        if (!rows) return;
        const found = new Map(rows.map(row => [row.id, row]));
        const ended = [];
        ids.forEach(id => {
            const e = manual.get(id);
            if (!e) return;
            const row = found.get(id);
            if (row && row.status === 'live') {
                e.seenLive = true;
                e.gone = 0;
            } else if ((e.seenLive || !upcoming(row)) && ++e.gone >= 2) {
                manual.delete(id);
                ended.push(`${location.origin}/campaigns/${id}`);
            }
        });
        saveManual();
        if (ended.length) desktopNotice('Spot claim: stopped trying', `No longer live:\n${ended.join('\n')}`);
    }

    async function retryCommand(arg) {
        const match = String(arg).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (!match) return 'Send /retry followed by the campaign link.';
        const id = match[0].toLowerCase();
        await syncReservations();
        if (alreadyHandled(id)) return 'That campaign is already yours (saved or entered).';
        const rows = await supabaseGet(`/rest/v1/campaigns?select=id,status,live_at&id=eq.${id}`);
        if (!rows) return 'Could not read the campaign (signing in again?). Send it again in a minute.';
        if (!rows.length) return 'I could not find that campaign.';
        const live = rows[0].status === 'live';
        if (!live && !upcoming(rows[0])) return 'That campaign is not live anymore, so I am not retrying it.';
        addManual(id, live);
        saveManual();
        loadReserveAction();
        const now = !live ? 'It is not live yet; I will try when it is.'
            : spotCounts.has(id) ? 'It has a spot open, trying now.'
            : 'It is full; I will try the moment a spot opens.';
        return `Retrying ${location.origin}/campaigns/${id}\n${now}`;
    }

    async function watchAllCommand() {
        await syncReservations();
        const rows = await supabaseGet('/rest/v1/campaigns?select=id&status=eq.live');
        if (!rows) return 'Could not read the campaigns (signing in again?). Send /watchall again in a minute.';
        const ids = rows.map(row => row.id).filter(isCampaignId);
        const wanted = ids.filter(id => !alreadyHandled(id));
        wanted.forEach(id => addManual(id, true));
        saveManual();
        loadReserveAction();
        const open = wanted.filter(id => spotCounts.has(id)).length;
        return [
            `Live campaigns: ${ids.length}`,
            `Already yours: ${ids.length - wanted.length}`,
            `Spot open, trying now: ${open}`,
            `Full, watching for a spot: ${wanted.length - open}`
        ].join('\n');
    }

    function listCommand() {
        if (!manual.size) return 'Not retrying any campaigns.';
        const lines = [...manual.keys()].slice(0, 20).map(id =>
            `${spotCounts.has(id) ? 'open' : 'waiting'}: ${location.origin}/campaigns/${id}`);
        if (manual.size > 20) lines.push(`and ${manual.size - 20} more`);
        return [`Retrying ${manual.size}:`, ...lines].join('\n');
    }

    function stopCommand(arg) {
        const count = manual.size;
        if (/^all$/i.test(String(arg).trim())) {
            manual.clear();
            saveManual();
            return `Stopped retrying ${count} campaign(s).`;
        }
        const match = String(arg).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        if (!match) return 'Send /stop followed by the campaign link, or /stop all.';
        if (!manual.delete(match[0].toLowerCase())) return 'I was not retrying that campaign.';
        saveManual();
        return 'Stopped retrying it.';
    }

    function runCommand(name, arg) {
        if (name === 'retry') return retryCommand(arg);
        if (name === 'watchall') return watchAllCommand();
        if (name === 'list') return listCommand();
        if (name === 'stop') return stopCommand(arg);
        return null;
    }

    // ---- timed claims: fire at the start time, or when priority access ends ----
    const scheduled = new Map();

    function scheduleClaim(campaignId, openAt) {
        const planned = scheduled.get(campaignId);
        if (planned && planned.at === openAt) return;
        if (planned) clearTimeout(planned.timer);
        const wait = openAt - Date.now();
        if (wait <= 0 || wait > 60 * 60 * 1000) return;
        const timer = setTimeout(() => {
            if (alreadyHandled(campaignId)) return;
            const old = directState.get(campaignId);
            if (old && (old.done || old.running)) return;
            directState.delete(campaignId);
            directClaim(campaignId);
            const state = directState.get(campaignId);
            if (state) state.openAt = openAt;
        }, wait);
        scheduled.set(campaignId, { at: openAt, timer });
        console.log(`[sg] claim planned in ${Math.round(wait / 1000)}s ${campaignId}`);
    }

    async function syncUpcoming() {
        const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        const rows = await supabaseGet(`/rest/v1/campaigns?select=id,live_at,priority_access_window_seconds&live_at=gt.${since}&order=live_at.asc&limit=20`);
        (rows || []).forEach(row => {
            if (!row || !isCampaignId(row.id) || alreadyHandled(row.id)) return;
            const window = userHasPriority ? 0 : Number(row.priority_access_window_seconds) || 0;
            const openAt = Date.parse(row.live_at) + window * 1000;
            if (Number.isFinite(openAt)) scheduleClaim(row.id, openAt);
        });
    }

    // ---- live push: the site's database says when a campaign goes live, without waiting for a poll ----
    const pushed = new Set();
    let pushWait = 1000;

    function startPush() {
        const session = readSession();
        const token = session && session.access_token;
        if (!token) {
            setTimeout(startPush, 5000);
            return;
        }
        const topic = 'realtime:public:campaigns';
        const socket = new WebSocket(`${CONFIG.supabaseUrl.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${CONFIG.supabaseKey}&vsn=1.0.0`);
        let ref = 1;
        let beat = 0;
        let sentToken = token;
        const send = (to, event, payload) => socket.send(JSON.stringify({ topic: to, event, payload, ref: String(ref++) }));

        socket.onopen = () => {
            send(topic, 'phx_join', {
                config: { postgres_changes: [{ event: '*', schema: 'public', table: 'campaigns' }] },
                access_token: token
            });
            beat = setInterval(() => {
                send('phoenix', 'heartbeat', {});
                const now = (readSession() || {}).access_token;
                if (now && now !== sentToken) {
                    sentToken = now;
                    send(topic, 'access_token', { access_token: now });
                }
            }, 25000);
        };
        socket.onmessage = event => {
            let message = null;
            try { message = JSON.parse(event.data); } catch (e) { return; }
            const payload = message.payload || {};
            if (message.event === 'phx_reply' && message.topic === topic) {
                if (payload.status === 'ok') {
                    pushWait = 1000;
                    console.log('[sg] live push connected');
                } else {
                    console.log('[sg] live push refused, polling carries on');
                    socket.close();
                }
            } else if (message.event === 'system' && payload.status === 'error') {
                console.log(`[sg] live push unavailable, polling carries on: ${String(payload.message).slice(0, 120)}`);
            } else if (message.event === 'postgres_changes') {
                const record = (payload.data || {}).record || {};
                if (record.status !== 'live' || !isCampaignId(record.id)) return;
                pollCapacity().then(alertTick);
                if (!AUTO_CLAIM || !reservationsReady || pushed.has(record.id) || spotCounts.has(record.id)) return;
                if (Date.parse(record.live_at) > Date.now()) return; // syncUpcoming times this one
                pushed.add(record.id);
                console.log(`[sg] live push: campaign is live ${record.id}`);
                directClaim(record.id);
            } else if ((message.event === 'phx_error' || message.event === 'phx_close') && message.topic === topic) {
                socket.close();
            }
        };
        socket.onclose = () => {
            clearInterval(beat);
            setTimeout(startPush, pushWait);
            pushWait = Math.min(pushWait * 2, 60000);
        };
    }

    async function resumeClaim() {
        let pending = null;
        try { pending = JSON.parse(gmGet(CLAIM_KEY, 'null') || 'null'); } catch (e) {}
        if (!pending) return;
        gmSet(CLAIM_KEY, 'null');
        if (!AUTO_CLAIM || !isCampaignId(pending.id) || Date.now() - pending.at > 30000) return;
        if (location.pathname.indexOf(pending.id) === -1) return;
        if (getTries(pending.id) >= MAX_CLAIM_TRIES) return;
        for (let i = 0; i < 60; i++) {
            if (alreadyHandled(pending.id)) {
                clearTries();
                if (held.has(pending.id)) {
                    desktopNotice('Spot claim: secured',
                        `${location.origin}/campaigns/${pending.id}\nSubmit your entry before the hold runs out.`);
                }
                return;
            }
            const btn = findSaveButton(pending.id);
            if (btn) { clickAndConfirm(pending.id, btn); return; }
            await new Promise(r => setTimeout(r, 200));
        }
        clearTries();
        const seen = [...document.querySelectorAll('button')].slice(0, 8)
            .map(n => `"${(n.textContent || '').trim().slice(0, 30)}"${n.disabled ? '[disabled]' : ''}`).join(', ');
        const heading = ((document.querySelector('h1') || {}).textContent || '').trim().slice(0, 60);
        desktopNotice('Spot claim: unconfirmed', `${location.origin}/campaigns/${pending.id}\nCould not find a Save a spot button.\nPage: ${heading || 'no heading'}\nButtons: ${seen || 'none'}`);
    }

    function alertTick() {
        try {
            const now = Date.now();
            if (vercelPauseUntil && now >= vercelPauseUntil) {
                vercelPauseUntil = 0;
                if (hudMode.startsWith('PAUSED')) setHud('WATCHING');
            }
            if (!reservationsReady) return;
            dropHandled();
            if (now - capacityOkAt > CONFIG.alertFreshMs) return;

            spotCounts.forEach((n, id) => {
                alertGoneSince.delete(id);
                if (!alertOpenSince.has(id)) alertOpenSince.set(id, now);
            });
            [...alertOpenSince.keys()].forEach(id => {
                if (spotCounts.has(id)) return;
                const since = alertGoneSince.get(id);
                if (since == null) {
                    alertGoneSince.set(id, now);
                    return;
                }
                if (now - since >= CONFIG.absentMs) {
                    alertOpenSince.delete(id);
                    alertGoneSince.delete(id);
                    alertSentThisOpen.delete(id);
                    alertReopened.add(id);
                    alertNextCheck.delete(id);
                    directState.delete(id);
                }
            });

            spotCounts.forEach((n, id) => {
                if (AUTO_CLAIM || manual.has(id)) directClaim(id);
                if (alertChecking.has(id) || alertSentThisOpen.has(id) || alreadyHandled(id)) return;
                if (!(AUTO_CLAIM && alertReopened.has(id)) && now - (alertLastSent.get(id) || 0) < CONFIG.alertCooldownMs) return;
                if (now < (alertNextCheck.get(id) || 0)) return;
                verifyAndAlert(id);
            });
        } catch (e) {}
    }

    function maintenance() {
        try {
            if (alertLastSent.size > 1000) alertLastSent.clear();
            if (alertNextCheck.size > 1000) alertNextCheck.clear();
        } catch (e) {}
    }

    function formatLeft(ms) {
        if (ms == null) return 'no session cookie';
        const sign = ms < 0 ? '-' : '';
        const abs = Math.abs(ms);
        const min = Math.floor(abs / 60000);
        const sec = Math.floor((abs % 60000) / 1000);
        return `${sign}${min}m ${sec}s`;
    }

    function snagPlan() {
        const session = readSession();
        const left = expiryLeft(session);
        if (session && left > CONFIG.dangerBelowMs) return 'Click Try again once. Stay logged in.';
        if (!gmGet('sg_auto', 1)) return 'Auto login is paused.';
        const creds = storedLogin();
        if (!creds.username || !creds.password) return 'Ask you to set a login.';
        if (Number(gmGet('sg_login_fails', 0)) >= 3) return 'Stop. The stored login already failed 3 times.';
        if (session && session.refresh_token && Number(gmGet('sg_rotate_fails', 0)) < 2) {
            return 'Renew the token once. Open the login page only if that fails.';
        }
        return `Open /login and submit @${creds.username}.`;
    }

    function runSafeTests() {
        const session = readSession();
        const left = expiryLeft(session);
        const creds = storedLogin();

        try {
            if (typeof GM_notification === 'function') {
                GM_notification({
                    title: 'SubsGigs test',
                    text: 'Desktop notification works.',
                    timeout: 3000
                });
            }
        } catch (e) {}

        const lines = [
            'Safe test. The login was not changed.',
            '',
            `Session: ${formatLeft(left)}`,
            `Stored username: ${creds.username ? '@' + creds.username : 'not stored'}`,
            `Password stored: ${creds.password ? 'yes' : 'no'}`,
            `Auto login: ${gmGet('sg_auto', 1) ? 'on' : 'paused'}`,
            `Campaigns marked as already entered: ${entered.size}`,
            `If the snag screen showed up: ${snagPlan()}`
        ];

        setHud('SAFE TEST');
        fetchOpenSpots().then(rows => {
            const ids = (Array.isArray(rows) ? rows : []).map(row => row.campaign_id).filter(Boolean);
            lines.push(`Open spots from API: ${ids.length}`);
            if (ids.length) lines.push(ids.slice(0, 5).join('\n'));
            alert(lines.join('\n'));
        });
    }

    try {
        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('Run safe tests', () => runSafeTests());

            GM_registerMenuCommand('Set SubsGigs login', () => {
                const username = prompt('X username', gmGet('sg_user', ''));
                if (!username) return;
                const password = prompt('SubsGigs password. Stored in Tampermonkey only.');
                if (!password) return;
                gmSet('sg_user', username.trim().replace(/^@/, ''));
                gmSet('sg_pass', password);
                gmSet('sg_login_fails', 0);
                gmSet('sg_auto', 1);
                alert('Stored. Auto login is on.');
            });

            GM_registerMenuCommand('Forget stored login', () => {
                gmSet('sg_user', '');
                gmSet('sg_pass', '');
                gmSet('sg_login_fails', 0);
                alert('Stored login removed.');
            });

            GM_registerMenuCommand('Pause or resume auto login', () => {
                const next = gmGet('sg_auto', 1) ? 0 : 1;
                gmSet('sg_auto', next);
                alert(next ? 'Auto login is on.' : 'Auto login is paused. The script will not sign you back in.');
            });

            GM_registerMenuCommand('Forget entered campaigns', () => {
                entered.clear();
                gmSet(ENTERED_KEY, '[]');
                alert('Entered list cleared.');
            });

            GM_registerMenuCommand('Clear script memory', () => {
                alertSentThisOpen.clear();
                alertLastSent.clear();
                alertNextCheck.clear();
                alert('Memory cleared. Alerts can fire again for campaigns that are open now.');
            });
        }
    } catch (e) {}

    function preconnect(href) {
        try {
            if (!document.head) return;
            const link = document.createElement('link');
            link.rel = 'preconnect';
            link.href = href;
            link.crossOrigin = 'anonymous';
            document.head.appendChild(link);
        } catch (e) {}
    }

    async function capacityLoop() {
        while (true) {
            const started = Date.now();
            await pollCapacity();
            alertTick(); // act on a new spot right away
            await sleep(Math.max(0, CONFIG.capacityPollMs - (Date.now() - started)));
        }
    }

    async function boot() {
        loadEntered();
        loadAlertTimes();
        createHUD();
        preconnect(CONFIG.supabaseUrl);
        evaluateSession();
        await syncProfile();
        await syncReservations();
        if (AUTO_CLAIM) {
            loadReserveAction();
            // only until there is an id; after that it is re-read when a save shows it is out of date
            setInterval(() => { if (!reserveAction) loadReserveAction(); }, CONFIG.maintenanceInterval);
        }
        loadManual();
        capacityLoop();
        resumeClaim();
        unsafeWindow.__sgCommand = runCommand;
        setInterval(checkManual, MANUAL_CHECK_MS);
        if (!isLoginPage()) {
            startPush();
            if (AUTO_CLAIM) {
                syncUpcoming();
                setInterval(syncUpcoming, 5000);
            }
        }

        setInterval(syncReservations, 2000);
        setInterval(maintenance, CONFIG.maintenanceInterval);
        setInterval(evaluateSession, 20000);
        setInterval(watchPage, 500);
        setInterval(alertTick, CONFIG.alertTickMs);
    }

    evaluateSession();

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();