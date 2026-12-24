const fs = require('fs');
const crypto = require('crypto');
const dns = require('dns');
const { Resolver } = require('dns').promises;

// Ưu tiên IPv4 cho toàn bộ Node.js
dns.setDefaultResultOrder('ipv4first');

// ============================================================================
// Pure Configuration & Validation Helpers (Exported for Unit Tests)
// ============================================================================

function clampInt(raw, fallback, min, max) {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function clampFloat(raw, fallback, min, max) {
    const n = parseFloat(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

const ALLOWED_WAIT_UNTIL = new Set(['load', 'domcontentloaded', 'networkidle0', 'networkidle2']);

const CONFIG = {
    PORT: clampInt(process.env.PORT, 3000, 1, 65535),
    MAX_CONCURRENCY: clampInt(process.env.MAX_CONCURRENCY, 4, 1, 8),
    MAX_QUEUE_SIZE: clampInt(process.env.MAX_QUEUE_SIZE, 45, 1, 150),
    MAX_QUEUE_WAIT_MS: clampInt(process.env.MAX_QUEUE_WAIT_MS, 55000, 5000, 180000),
    MAX_TASKS_PER_BROWSER: clampInt(process.env.MAX_TASKS_PER_BROWSER, 150, 10, 5000),
    MAX_CHROME_RSS_MB: clampInt(process.env.MAX_CHROME_RSS_MB, 1400, 300, 8192),
    MAX_TOTAL_RSS_MB: clampInt(process.env.MAX_TOTAL_RSS_MB, 1850, 400, 10240),
    WATCHDOG_INTERVAL_MS: clampInt(process.env.WATCHDOG_INTERVAL_MS, 30000, 5000, 300000),
    TASK_TIMEOUT_MS: clampInt(process.env.TASK_TIMEOUT_MS, 45000, 10000, 120000),
    CONVERT_NAV_TIMEOUT_MS: clampInt(process.env.CONVERT_NAV_TIMEOUT_MS, 15000, 3000, 45000),
    SCREENSHOT_NAV_TIMEOUT_MS: clampInt(process.env.SCREENSHOT_NAV_TIMEOUT_MS, 25000, 5000, 45000),
    FONT_READY_TIMEOUT_MS: clampInt(process.env.FONT_READY_TIMEOUT_MS, 1500, 200, 5000),
    IMG_READY_TIMEOUT_MS: clampInt(process.env.IMG_READY_TIMEOUT_MS, 3000, 500, 10000),
    WAIT_SELECTOR_TIMEOUT_MS: clampInt(process.env.WAIT_SELECTOR_TIMEOUT_MS, 10000, 1000, 25000),
    STATIC_CACHE_MAX_BYTES: clampInt(process.env.STATIC_CACHE_MAX_BYTES, 48 * 1024 * 1024, 4 * 1024 * 1024, 128 * 1024 * 1024),
    STATIC_CACHE_MAX_ENTRIES: clampInt(process.env.STATIC_CACHE_MAX_ENTRIES, 200, 20, 1000),
    STATIC_CACHE_TTL_MS: clampInt(process.env.STATIC_CACHE_TTL_MS, 24 * 60 * 60 * 1000, 60000, 7 * 24 * 60 * 60 * 1000),
    RENDER_API_KEY: String(process.env.RENDER_API_KEY || '').trim(),
    DEFAULT_LARGE_SCALE: clampFloat(process.env.DEFAULT_LARGE_SCALE, 1.5, 1, 2),
    DEFAULT_SMALL_SCALE: clampFloat(process.env.DEFAULT_SMALL_SCALE, 2, 1, 2),
    LARGE_VIEWPORT_AREA: clampInt(process.env.LARGE_VIEWPORT_AREA, 1500000, 100000, 20000000),
    DEFAULT_JPEG_QUALITY: clampInt(process.env.DEFAULT_JPEG_QUALITY, 88, 50, 95),
    MAX_WAIT_SECONDS: clampFloat(process.env.MAX_WAIT_SECONDS, 15, 0, 30),
    CONVERT_BODY_LIMIT: process.env.CONVERT_BODY_LIMIT || '15mb',
    SCREENSHOT_BODY_LIMIT: process.env.SCREENSHOT_BODY_LIMIT || '1mb',
    HUB_HOSTNAME: process.env.HUB_HOSTNAME || 'hub.thanhnguyen.group',
    HUB_FALLBACK_IP: process.env.HUB_FALLBACK_IP || '104.21.8.192',
    DB_HOSTNAME: process.env.DB_HOSTNAME || 'db.thanhnguyen.group',
    DB_DIRECT_IP: process.env.DB_DIRECT_IP || '82.22.63.33',
    CHROME_USE_ZYGOTE: String(process.env.CHROME_USE_ZYGOTE || '').toLowerCase() === 'true',
};

const MAX_ADMITTED = CONFIG.MAX_CONCURRENCY + CONFIG.MAX_QUEUE_SIZE;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortableSleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

function timeoutExecute(ms, promise, label = 'operation') {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function resolveRenderParams(body = {}, cfg = CONFIG, defaultWaitUntil = 'networkidle2') {
    const width = clampInt(body.width, 1080, 200, 2560);
    const height = clampInt(body.height, 1920, 200, 4096);
    const area = width * height;

    const rawScale = body.scale !== undefined ? body.scale : body.deviceScaleFactor;
    const hasExplicitScale = rawScale !== undefined && rawScale !== null && rawScale !== '';
    const scale = hasExplicitScale
        ? clampFloat(rawScale, cfg.DEFAULT_LARGE_SCALE, 1, 2)
        : (area >= cfg.LARGE_VIEWPORT_AREA ? cfg.DEFAULT_LARGE_SCALE : cfg.DEFAULT_SMALL_SCALE);

    const quality = clampInt(body.quality, cfg.DEFAULT_JPEG_QUALITY, 50, 95);

    const rawWait = body.wait_seconds;
    let waitSeconds = 3;
    if (rawWait !== undefined && rawWait !== null && rawWait !== '') {
        const parsedWait = Number(rawWait);
        if (Number.isFinite(parsedWait)) {
            waitSeconds = Math.min(cfg.MAX_WAIT_SECONDS, Math.max(0, parsedWait));
        }
    }

    const rawWaitUntil = String(body.wait_until || '').trim().toLowerCase();
    const waitUntil = ALLOWED_WAIT_UNTIL.has(rawWaitUntil) ? rawWaitUntil : defaultWaitUntil;

    const waitSelector = typeof body.wait_selector === 'string' && body.wait_selector.trim().length > 0
        ? body.wait_selector.trim().slice(0, 200)
        : null;

    return { width, height, scale, quality, waitSeconds, waitUntil, waitSelector };
}

// ============================================================================
// Optional API Key Auth & Shared In-Memory Static CDN Cache
// ============================================================================

const CHROME_FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const CACHEABLE_CDN_HOSTS = new Set([
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'cdnjs.cloudflare.com',
    'cdn.tailwindcss.com',
]);

function timingSafeEqualStr(a, b) {
    const ab = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ab.length !== bb.length || ab.length === 0) return false;
    return crypto.timingSafeEqual(ab, bb);
}

function verifyRenderApiKey(headers = {}, expectedKey = CONFIG.RENDER_API_KEY) {
    const cleanExpected = String(expectedKey || '').trim();
    if (!cleanExpected) return true;
    const rawKeyHdr = String(headers['x-api-key'] || headers['X-API-Key'] || '').trim();
    if (rawKeyHdr && timingSafeEqualStr(rawKeyHdr, cleanExpected)) return true;
    const rawAuth = String(headers.authorization || headers.Authorization || '').trim();
    if (rawAuth.toLowerCase().startsWith('bearer ')) {
        const token = rawAuth.slice(7).trim();
        if (token && timingSafeEqualStr(token, cleanExpected)) return true;
    }
    return false;
}

function isCacheableStaticAssetUrl(rawUrl, hubHostname = CONFIG.HUB_HOSTNAME) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (CACHEABLE_CDN_HOSTS.has(host)) return true;
    if (host === String(hubHostname || '').toLowerCase() && parsed.pathname === '/brand-logo.png') {
        return true;
    }
    return false;
}

class StaticAssetCache {
    constructor({
        maxBytes = CONFIG.STATIC_CACHE_MAX_BYTES,
        maxEntries = CONFIG.STATIC_CACHE_MAX_ENTRIES,
        ttlMs = CONFIG.STATIC_CACHE_TTL_MS,
        fetchImpl = null,
    } = {}) {
        this.maxBytes = maxBytes;
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        this.fetchImpl = fetchImpl;
        this.entries = new Map();
        this.inFlight = new Map();
        this.totalBytes = 0;
        this.stats = { hits: 0, misses: 0, errors: 0, evictions: 0 };
    }

    get(url) {
        const entry = this.entries.get(url);
        if (!entry) return null;
        if (Date.now() - entry.cachedAt > this.ttlMs) {
            this.entries.delete(url);
            this.totalBytes = Math.max(0, this.totalBytes - entry.size);
            return null;
        }
        // Refresh LRU order
        this.entries.delete(url);
        this.entries.set(url, entry);
        this.stats.hits++;
        return entry;
    }

    set(url, { status = 200, contentType = 'application/octet-stream', body }) {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
        if (buf.length === 0 || buf.length > Math.floor(this.maxBytes * 0.4)) return null;
        if (this.entries.has(url)) {
            const prev = this.entries.get(url);
            this.totalBytes = Math.max(0, this.totalBytes - prev.size);
            this.entries.delete(url);
        }
        while (
            (this.totalBytes + buf.length > this.maxBytes || this.entries.size >= this.maxEntries)
            && this.entries.size > 0
        ) {
            const oldestKey = this.entries.keys().next().value;
            const oldest = this.entries.get(oldestKey);
            this.entries.delete(oldestKey);
            this.totalBytes = Math.max(0, this.totalBytes - (oldest?.size || 0));
            this.stats.evictions++;
        }
        const record = {
            status,
            contentType,
            body: buf,
            size: buf.length,
            cachedAt: Date.now(),
        };
        this.entries.set(url, record);
        this.totalBytes += buf.length;
        return record;
    }

    async fetchOrGet(url) {
        const cached = this.get(url);
        if (cached) return cached;
        if (this.inFlight.has(url)) {
            return this.inFlight.get(url);
        }
        this.stats.misses++;
        const fn = this.fetchImpl || globalThis.fetch;
        const promise = (async () => {
            try {
                const res = await fn(url, {
                    method: 'GET',
                    headers: { 'User-Agent': CHROME_FETCH_UA },
                    signal: AbortSignal.timeout(8000),
                });
                if (!res || !res.ok) {
                    this.stats.errors++;
                    return null;
                }
                const arr = await res.arrayBuffer();
                const contentType = res.headers?.get?.('content-type') || 'application/octet-stream';
                const record = {
                    status: res.status,
                    contentType,
                    body: Buffer.from(arr),
                };
                this.set(url, record);
                return record;
            } catch {
                this.stats.errors++;
                return null;
            } finally {
                this.inFlight.delete(url);
            }
        })();
        this.inFlight.set(url, promise);
        return promise;
    }

    getStats() {
        return {
            entries: this.entries.size,
            sizeMB: Number((this.totalBytes / (1024 * 1024)).toFixed(2)),
            maxMB: Math.round(this.maxBytes / (1024 * 1024)),
            ...this.stats,
        };
    }
}

const staticAssetCache = new StaticAssetCache();

async function attachStaticAssetInterception(page, cache = staticAssetCache) {
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
        try {
            if (req.method() === 'GET' && isCacheableStaticAssetUrl(req.url())) {
                const asset = await cache.fetchOrGet(req.url());
                if (asset) {
                    await req.respond({
                        status: asset.status,
                        contentType: asset.contentType,
                        headers: {
                            'Access-Control-Allow-Origin': '*',
                            'Cache-Control': 'public, max-age=86400',
                        },
                        body: asset.body,
                    });
                    return;
                }
            }
            await req.continue();
        } catch {
            try { await req.continue(); } catch {}
        }
    });
}

function validateScreenshotUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return { valid: false, error: 'Thiếu url' };
    }
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        return { valid: false, error: 'URL không hợp lệ' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { valid: false, error: 'Chỉ hỗ trợ URL http:// hoặc https://' };
    }
    return { valid: true, url: parsed.toString() };
}

function composeHostResolverRules(
    hubIp,
    customRules = '',
    hubHostname = CONFIG.HUB_HOSTNAME,
    dbHostname = CONFIG.DB_HOSTNAME,
    dbDirectIp = CONFIG.DB_DIRECT_IP
) {
    const trimmedCustom = String(customRules || '').trim();
    const parts = [];
    if (dbHostname && dbDirectIp && (!trimmedCustom || !trimmedCustom.includes(dbHostname))) {
        parts.push(`MAP ${dbHostname} ${dbDirectIp}`);
    }
    if (!trimmedCustom || !trimmedCustom.includes(hubHostname)) {
        parts.push(`MAP ${hubHostname} ${hubIp}`);
        parts.push(`MAP *.thanhnguyen.group ${hubIp}`);
    }
    if (trimmedCustom) {
        parts.push(trimmedCustom);
    }
    return `--host-resolver-rules=${parts.join(', ')}`;
}

// ============================================================================
// Managed FIFO Queue with Backpressure & Abort Eviction
// ============================================================================

class ManagedRenderQueue {
    constructor({ maxConcurrency = 3, maxQueueSize = 25, maxQueueWaitMs = 55000 } = {}) {
        this.maxConcurrency = maxConcurrency;
        this.maxQueueSize = maxQueueSize;
        this.maxQueueWaitMs = maxQueueWaitMs;
        this.active = 0;
        this.pending = [];
        this.stats = {
            completed: 0,
            failed: 0,
            rejected: 0,
            aborted: 0,
        };
    }

    get queued() {
        return this.pending.length;
    }

    enqueue(taskFn, { signal = null, cleanup = null } = {}) {
        if (signal?.aborted) {
            this.stats.aborted++;
            if (typeof cleanup === 'function') cleanup();
            return Promise.resolve({ aborted: true });
        }

        if (this.pending.length >= this.maxQueueSize && this.active >= this.maxConcurrency) {
            this.stats.rejected++;
            const err = new Error('Queue full');
            err.code = 'QUEUE_FULL';
            err.status = 429;
            return Promise.reject(err);
        }

        return new Promise((resolve, reject) => {
            const entry = {
                taskFn,
                signal,
                cleanup,
                enqueuedAt: Date.now(),
                resolve,
                reject,
                removed: false,
                onAbort: null,
            };

            if (signal) {
                entry.onAbort = () => {
                    if (entry.removed) return;
                    const idx = this.pending.indexOf(entry);
                    if (idx !== -1) {
                        this.pending.splice(idx, 1);
                        entry.removed = true;
                        this.stats.aborted++;
                        if (typeof entry.cleanup === 'function') entry.cleanup();
                        entry.resolve({ aborted: true });
                    }
                };
                signal.addEventListener('abort', entry.onAbort, { once: true });
            }

            this.pending.push(entry);
            this._drain();
        });
    }

    _drain() {
        while (this.active < this.maxConcurrency && this.pending.length > 0) {
            const entry = this.pending.shift();
            entry.removed = true;
            if (entry.signal && entry.onAbort) {
                entry.signal.removeEventListener('abort', entry.onAbort);
            }

            if (entry.signal?.aborted) {
                this.stats.aborted++;
                if (typeof entry.cleanup === 'function') entry.cleanup();
                entry.resolve({ aborted: true });
                continue;
            }

            if (Date.now() - entry.enqueuedAt > this.maxQueueWaitMs) {
                this.stats.failed++;
                if (typeof entry.cleanup === 'function') entry.cleanup();
                const err = new Error('Quá thời gian chờ trong hàng đợi render');
                err.code = 'QUEUE_TIMEOUT';
                err.status = 504;
                entry.reject(err);
                continue;
            }

            this.active++;
            Promise.resolve()
                .then(() => entry.taskFn(entry.signal))
                .then((result) => {
                    if (entry.signal?.aborted) {
                        this.stats.aborted++;
                        entry.resolve({ aborted: true });
                    } else {
                        this.stats.completed++;
                        entry.resolve({ aborted: false, value: result });
                    }
                })
                .catch((err) => {
                    if (entry.signal?.aborted) {
                        this.stats.aborted++;
                        entry.resolve({ aborted: true });
                    } else {
                        this.stats.failed++;
                        entry.reject(err);
                    }
                })
                .finally(() => {
                    this.active = Math.max(0, this.active - 1);
                    this._drain();
                });
        }
    }
}

// ============================================================================
// Linux /proc Chrome RSS Monitor & Orphan Process Cleanup
// ============================================================================

function getDescendantPids(rootPid) {
    if (process.platform !== 'linux' || !rootPid) return [];
    try {
        const childrenMap = new Map();
        const entries = fs.readdirSync('/proc');
        for (const name of entries) {
            if (!/^\d+$/.test(name)) continue;
            const pid = Number(name);
            try {
                const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
                const rparen = stat.lastIndexOf(')');
                if (rparen === -1) continue;
                const fields = stat.slice(rparen + 2).split(' ');
                const ppid = Number(fields[1]);
                if (!Number.isFinite(ppid)) continue;
                if (!childrenMap.has(ppid)) childrenMap.set(ppid, []);
                childrenMap.get(ppid).push(pid);
            } catch {
                // process exited during scan
            }
        }
        const out = [];
        const stack = [Number(rootPid)];
        const seen = new Set();
        while (stack.length > 0) {
            const cur = stack.pop();
            if (seen.has(cur)) continue;
            seen.add(cur);
            out.push(cur);
            const kids = childrenMap.get(cur) || [];
            for (const k of kids) stack.push(k);
        }
        return out;
    } catch {
        return [Number(rootPid)];
    }
}

function getProcessTreeRssMB(rootPid) {
    if (process.platform !== 'linux' || !rootPid) return null;
    try {
        const pids = getDescendantPids(rootPid);
        let totalKb = 0;
        for (const pid of pids) {
            try {
                const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
                const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
                if (m) totalKb += Number(m[1]);
            } catch {
                // process exited
            }
        }
        return Math.round(totalKb / 1024);
    } catch {
        return null;
    }
}

function forceKillProcessTree(rootPid) {
    if (!rootPid) return;
    const pids = process.platform === 'linux' ? getDescendantPids(rootPid).reverse() : [Number(rootPid)];
    for (const pid of pids) {
        if (!pid || pid === process.pid) continue;
        try {
            process.kill(pid, 'SIGKILL');
        } catch {
            // ESRCH or already dead
        }
    }
}

// ============================================================================
// Dynamic Public DNS Resolution (2s timeout, cached fallback)
// ============================================================================

const dnsState = {
    hubIp: CONFIG.HUB_FALLBACK_IP,
    lastResolvedAt: null,
};

async function resolveHubIp(hostname = CONFIG.HUB_HOSTNAME) {
    try {
        const resolver = new Resolver({ timeout: 2000, tries: 1 });
        resolver.setServers(['1.1.1.1', '8.8.8.8']);
        const ips = await timeoutExecute(2500, resolver.resolve4(hostname), 'dns_resolve4');
        if (Array.isArray(ips) && ips.length > 0) {
            dnsState.hubIp = ips[0];
            dnsState.lastResolvedAt = new Date().toISOString();
            return dnsState.hubIp;
        }
    } catch (e) {
        console.warn(`⚠️ Không thể resolve ${hostname} qua 1.1.1.1 (dùng ${dnsState.hubIp}):`, e.message);
    }
    return dnsState.hubIp;
}

function buildChromeArgs(hubIp) {
    const args = [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--ignore-certificate-errors',
        '--disable-features=IsolateOrigins,site-per-process,AsyncDns',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-default-apps',
        '--disable-sync',
        '--disable-translate',
        '--disable-component-update',
        '--metrics-recording-only',
        '--mute-audio',
        '--no-first-run',
        '--disk-cache-size=67108864',
        '--media-cache-size=16777216',
        '--js-flags=--max-old-space-size=512',
        composeHostResolverRules(hubIp, process.env.HOST_RESOLVER_RULES, CONFIG.HUB_HOSTNAME),
    ];
    if (!CONFIG.CHROME_USE_ZYGOTE) {
        args.push('--no-zygote');
    }
    return args;
}

// ============================================================================
// Safe Recycling Isolated BrowserContext Concurrency Class
// Fixes all 4 puppeteer-cluster SingleBrowserImplementation bugs:
//   1. 5s timeout on browser.close() (prevents deadlock on hung Chrome)
//   2. SIGKILL full Chrome process tree (prevents zombie/orphan RAM leaks)
//   3. try/finally around puppeteer.launch() (prevents permanent repair freeze)
//   4. Decrement openInstances AFTER context.close() (fixes drain race)
// ============================================================================

const recycleState = {
    activeInstance: null,
    browserRecycles: 0,
    tasksSinceRecycle: 0,
    browserPid: null,
    lastRecycleAt: null,
    lastRecycleReason: null,
};

class SafeRecyclingContextConcurrency {
    constructor(options, puppeteerLib) {
        this.options = options || {};
        this.puppeteer = puppeteerLib;
        this.browser = null;
        this.repairing = false;
        this.repairRequested = false;
        this.openInstances = 0;
        this.waitingForRepairResolvers = [];
        this.closed = false;
        recycleState.activeInstance = this;
    }

    async _launchBrowser() {
        const freshIp = await resolveHubIp();
        const launchOptions = {
            ...(this.options || {}),
            headless: true,
            args: buildChromeArgs(freshIp),
        };
        const browser = await this.puppeteer.launch(launchOptions);
        this.browser = browser;
        const pid = browser.process?.()?.pid || null;
        recycleState.browserPid = pid;
        recycleState.tasksSinceRecycle = 0;
        browser.once('disconnected', () => {
            if (!this.closed && this.browser === browser) {
                console.warn('⚠️ Chromium disconnected — lên lịch khởi động lại an toàn');
                this.requestRecycle('disconnected');
            }
        });
        console.log(`🌐 [Browser Ready] pid=${pid} hubIp=${freshIp}`);
        return browser;
    }

    async init() {
        await this._launchBrowser();
    }

    requestRecycle(reason = 'manual') {
        if (this.closed) return;
        if (!this.repairRequested) {
            recycleState.lastRecycleReason = reason;
            console.log(`♻️ [Recycle Scheduled] reason=${reason} openInstances=${this.openInstances} tasks=${recycleState.tasksSinceRecycle}`);
        }
        this.repairRequested = true;
        if (this.openInstances === 0 && !this.repairing) {
            this._doRepair().catch((err) => {
                console.error('❌ Background recycle failed:', err.message);
            });
        }
    }

    async _waitForRepairIfNeeded() {
        if (!this.repairRequested && !this.repairing && this.browser?.connected !== false) {
            return;
        }
        await new Promise((resolve, reject) => {
            this.waitingForRepairResolvers.push({ resolve, reject });
            if (this.openInstances === 0 && !this.repairing) {
                this._doRepair().catch(() => {});
            }
        });
    }

    async _doRepair() {
        if (this.repairing || this.closed) return;
        if (this.openInstances > 0) return;

        this.repairing = true;
        const oldBrowser = this.browser;
        const oldPid = oldBrowser?.process?.()?.pid || recycleState.browserPid;
        this.browser = null;
        recycleState.browserPid = null;

        let launchErr = null;
        try {
            if (oldBrowser) {
                try {
                    await timeoutExecute(5000, oldBrowser.close(), 'browser_close');
                } catch (e) {
                    console.warn('⚠️ browser.close() warning:', e.message);
                }
            }
            if (oldPid) {
                forceKillProcessTree(oldPid);
            }
            await this._launchBrowser();
            this.repairRequested = false;
            recycleState.browserRecycles++;
            recycleState.lastRecycleAt = new Date().toISOString();
        } catch (err) {
            launchErr = err;
            this.repairRequested = true;
            console.error('❌ Lỗi relaunch Chromium:', err.message);
        } finally {
            this.repairing = false;
            const waiters = this.waitingForRepairResolvers.splice(0);
            for (const w of waiters) {
                if (launchErr) w.reject(launchErr);
                else w.resolve();
            }
        }
    }

    async close() {
        this.closed = true;
        const oldBrowser = this.browser;
        const oldPid = oldBrowser?.process?.()?.pid || recycleState.browserPid;
        this.browser = null;
        recycleState.browserPid = null;
        if (oldBrowser) {
            try {
                await timeoutExecute(5000, oldBrowser.close(), 'shutdown_browser_close');
            } catch {}
        }
        if (oldPid) {
            forceKillProcessTree(oldPid);
        }
        const waiters = this.waitingForRepairResolvers.splice(0);
        for (const w of waiters) {
            w.reject(new Error('Concurrency closed'));
        }
    }

    async workerInstance() {
        return {
            jobInstance: async () => {
                await this._waitForRepairIfNeeded();
                if (!this.browser) {
                    await this._doRepair();
                }
                if (!this.browser) {
                    throw new Error('Chromium browser is unavailable');
                }

                this.openInstances++;
                let context = null;
                let page = null;
                try {
                    context = typeof this.browser.createBrowserContext === 'function'
                        ? await this.browser.createBrowserContext()
                        : await this.browser.createIncognitoBrowserContext();
                    page = await context.newPage();
                    recycleState.tasksSinceRecycle++;
                    if (recycleState.tasksSinceRecycle >= CONFIG.MAX_TASKS_PER_BROWSER) {
                        this.repairRequested = true;
                        recycleState.lastRecycleReason = 'max_tasks';
                    }
                } catch (err) {
                    if (context) {
                        try { await timeoutExecute(3000, context.close(), 'ctx_err_close'); } catch {}
                    }
                    this.openInstances = Math.max(0, this.openInstances - 1);
                    if (this.openInstances === 0 && this.repairRequested && !this.repairing) {
                        this._doRepair().catch(() => {});
                    }
                    throw err;
                }

                return {
                    resources: { context, page },
                    close: async () => {
                        try {
                            if (context) {
                                await timeoutExecute(5000, context.close(), 'ctx_close');
                            }
                        } catch (e) {
                            console.warn('⚠️ context.close() warning:', e.message);
                        } finally {
                            this.openInstances = Math.max(0, this.openInstances - 1);
                            if (this.openInstances === 0 && this.repairRequested && !this.repairing && !this.closed) {
                                await this._doRepair().catch(() => {});
                            }
                        }
                    },
                };
            },
            close: async () => {},
            repair: async () => {
                this.requestRecycle('worker_repair');
            },
        };
    }
}

// ============================================================================
// Express App, Admission Control & Render Endpoints
// ============================================================================

const renderQueue = new ManagedRenderQueue({
    maxConcurrency: CONFIG.MAX_CONCURRENCY,
    maxQueueSize: CONFIG.MAX_QUEUE_SIZE,
    maxQueueWaitMs: CONFIG.MAX_QUEUE_WAIT_MS,
});

let cluster = null;
let isShuttingDown = false;
let admittedCount = 0;
let watchdogTimer = null;

function apiKeyGuard(req, res, next) {
    if (!verifyRenderApiKey(req.headers, CONFIG.RENDER_API_KEY)) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: 'Thiếu hoặc sai RENDER_API_KEY.',
        });
    }
    return next();
}

function admissionGuard(req, res, next) {
    if (!cluster || isShuttingDown) {
        res.set('Retry-After', '3');
        res.set('Connection', 'close');
        return res.status(503).json({
            error: 'Service Unavailable',
            message: isShuttingDown ? 'Server đang khởi động lại...' : 'Server đang khởi động trình duyệt...',
        });
    }

    if (admittedCount >= MAX_ADMITTED) {
        renderQueue.stats.rejected++;
        res.set('Retry-After', '5');
        res.set('Connection', 'close');
        return res.status(429).json({
            error: 'Too Many Requests',
            message: 'Hàng đợi render đang đầy, vui lòng thử lại sau ít giây',
            active: renderQueue.active,
            queued: renderQueue.queued,
            maxConcurrency: CONFIG.MAX_CONCURRENCY,
            maxQueueSize: CONFIG.MAX_QUEUE_SIZE,
        });
    }

    admittedCount++;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        admittedCount = Math.max(0, admittedCount - 1);
    };
    res.once('finish', release);
    res.once('close', release);
    return next();
}

function attachAbortController(res) {
    const controller = new AbortController();
    const onClose = () => {
        if (!res.writableEnded) {
            controller.abort(new Error('Client disconnected'));
        }
    };
    res.once('close', onClose);
    res.once('finish', () => res.removeListener('close', onClose));
    return controller;
}

function createApp(express) {
    const app = express();

    // Healthcheck (backward-compatible + enriched telemetry, available on / and /health)
    const healthHandler = (req, res) => {
    const nodeMem = process.memoryUsage();
    const nodeRssMB = Math.round(nodeMem.rss / 1024 / 1024);
    const heapUsedMB = Math.round(nodeMem.heapUsed / 1024 / 1024);
    const chromeRssMB = getProcessTreeRssMB(recycleState.browserPid);
    const totalRssMB = chromeRssMB !== null ? nodeRssMB + chromeRssMB : nodeRssMB;

    res.status(200).json({
        status: isShuttingDown ? 'SHUTTING_DOWN' : (cluster ? 'OK' : 'STARTING'),
        service: 'puppeteer-cluster-api',
        uptime: process.uptime(),
        authEnabled: Boolean(CONFIG.RENDER_API_KEY),
        concurrency: {
            mode: 'SAFE_RECYCLING_CONTEXT',
            max: CONFIG.MAX_CONCURRENCY,
            active: renderQueue.active,
            queued: renderQueue.queued,
            admitted: admittedCount,
            maxQueue: CONFIG.MAX_QUEUE_SIZE,
        },
        stats: {
            ...renderQueue.stats,
            browserRecycles: recycleState.browserRecycles,
            tasksSinceRecycle: recycleState.tasksSinceRecycle,
            maxTasksBeforeRecycle: CONFIG.MAX_TASKS_PER_BROWSER,
        },
        staticCache: staticAssetCache.getStats(),
        memoryMB: {
            nodeRss: nodeRssMB,
            heapUsed: heapUsedMB,
            chromeRss: chromeRssMB,
            totalRss: totalRssMB,
        },
        browserPid: recycleState.browserPid,
        dns: { ...dnsState },
    });
    };
    app.get('/', healthHandler);
    app.get('/health', healthHandler);

app.get('/api/screenshot', (req, res) => {
    res.status(405).json({
        error: 'Method Not Allowed',
        message: 'Endpoint này chỉ hỗ trợ method POST. Vui lòng gửi POST request với JSON body: { "url": "https://...", "width": 1080, "height": 1920, "wait_seconds": 3 }',
    });
});

app.get('/api/convert', (req, res) => {
    res.status(405).json({
        error: 'Method Not Allowed',
        message: 'Endpoint này chỉ hỗ trợ method POST. Vui lòng gửi POST request với JSON body: { "html_base64": "...", "width": 1080, "height": 1920 }',
    });
});

// API: Render HTML Base64 -> JPEG Base64
app.post(
    '/api/convert',
    apiKeyGuard,
    admissionGuard,
    express.json({ limit: CONFIG.CONVERT_BODY_LIMIT }),
    async (req, res) => {
        const abortCtrl = attachAbortController(res);
        try {
            const payload = req.body || {};
            if (!payload.html_base64 || typeof payload.html_base64 !== 'string') {
                return res.status(400).json({ error: 'Thiếu html_base64' });
            }

            const params = resolveRenderParams(payload, CONFIG, 'load');
            const taskData = {
                html_base64: payload.html_base64,
                ...params,
            };
            // Drop reference from req.body so GC can collect early
            payload.html_base64 = null;

            const outcome = await renderQueue.enqueue(
                (signal) => cluster.execute(taskData, async ({ page, data }) => {
                    if (signal?.aborted) return null;

                    let htmlContent = Buffer.from(data.html_base64, 'base64').toString('utf-8');
                    data.html_base64 = null;

                    await attachStaticAssetInterception(page);
                    await page.setViewport({
                        width: data.width,
                        height: data.height,
                        deviceScaleFactor: data.scale,
                    });

                    if (signal?.aborted) return null;

                    try {
                        await page.setContent(htmlContent, {
                            waitUntil: data.waitUntil,
                            timeout: CONFIG.CONVERT_NAV_TIMEOUT_MS,
                        });
                    } catch (navErr) {
                        if (String(navErr?.name || '').includes('Timeout') || String(navErr?.message || '').toLowerCase().includes('timeout')) {
                            console.warn(`⚠️ [Convert] setContent timeout (${CONFIG.CONVERT_NAV_TIMEOUT_MS}ms), tiếp tục chụp ảnh với DOM hiện có`);
                        } else {
                            throw navErr;
                        }
                    } finally {
                        htmlContent = null;
                    }

                    if (signal?.aborted) return null;

                    await Promise.all([
                        Promise.race([
                            page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve())).catch(() => {}),
                            abortableSleep(CONFIG.FONT_READY_TIMEOUT_MS, signal),
                        ]),
                        Promise.race([
                            page.evaluate(() => Promise.all(
                                Array.from(document.images || [])
                                    .filter((img) => !img.complete)
                                    .map((img) => new Promise((r) => {
                                        img.addEventListener('load', r, { once: true });
                                        img.addEventListener('error', r, { once: true });
                                    }))
                            )).catch(() => {}),
                            abortableSleep(CONFIG.IMG_READY_TIMEOUT_MS, signal),
                        ]),
                    ]);

                    if (signal?.aborted) return null;

                    const imageBuffer = await page.screenshot({ type: 'jpeg', quality: data.quality });
                    return imageBuffer.toString('base64');
                }),
                {
                    signal: abortCtrl.signal,
                    cleanup: () => {
                        taskData.html_base64 = null;
                    },
                }
            );

            if (outcome.aborted || abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return;
            return res.status(200).json({ success: true, image_base64: outcome.value });
        } catch (error) {
            if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return;
            const status = error?.status || 500;
            if (status >= 500) console.error('Lỗi Render:', error);
            return res.status(status).json({ error: error?.message || 'Lỗi render ảnh' });
        }
    }
);

// API: Chụp ảnh từ URL -> JPEG Base64
app.post(
    '/api/screenshot',
    apiKeyGuard,
    admissionGuard,
    express.json({ limit: CONFIG.SCREENSHOT_BODY_LIMIT }),
    async (req, res) => {
        const abortCtrl = attachAbortController(res);
        try {
            const payload = req.body || {};
            const check = validateScreenshotUrl(payload.url);
            if (!check.valid) {
                return res.status(400).json({ error: check.error });
            }

            const params = resolveRenderParams(payload, CONFIG, 'networkidle2');
            const taskData = {
                url: check.url,
                ...params,
            };

            console.log(`📸 [Screenshot Request] ${check.url} (${params.width}x${params.height} @${params.scale}x)`);

            const outcome = await renderQueue.enqueue(
                (signal) => cluster.execute(taskData, async ({ page, data }) => {
                    if (signal?.aborted) return null;

                    await attachStaticAssetInterception(page);
                    await page.setUserAgent(CHROME_FETCH_UA);
                    await page.setViewport({
                        width: data.width,
                        height: data.height,
                        deviceScaleFactor: data.scale,
                    });

                    if (signal?.aborted) return null;

                    await page.goto(data.url, {
                        waitUntil: data.waitUntil,
                        timeout: CONFIG.SCREENSHOT_NAV_TIMEOUT_MS,
                    });

                    if (signal?.aborted) return null;

                    if (data.waitSelector) {
                        await page.waitForSelector(data.waitSelector, { timeout: CONFIG.WAIT_SELECTOR_TIMEOUT_MS }).catch(() => {});
                    }

                    if (data.waitSeconds > 0) {
                        await abortableSleep(Math.round(data.waitSeconds * 1000), signal);
                    }

                    if (signal?.aborted) return null;

                    await Promise.race([
                        page.evaluate(() => (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve())).catch(() => {}),
                        abortableSleep(CONFIG.FONT_READY_TIMEOUT_MS, signal),
                    ]);

                    if (signal?.aborted) return null;

                    const imageBuffer = await page.screenshot({ type: 'jpeg', quality: data.quality });
                    return imageBuffer.toString('base64');
                }),
                { signal: abortCtrl.signal }
            );

            if (outcome.aborted || abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return;
            return res.status(200).json({ success: true, image_base64: outcome.value });
        } catch (error) {
            if (abortCtrl.signal.aborted || res.writableEnded || res.destroyed) return;
            const status = error?.status || 500;
            if (status >= 500) console.error('Lỗi Screenshot:', error);
            return res.status(status).json({ error: error?.message || 'Lỗi chụp ảnh URL' });
        }
    }
);

// Clean JSON errors for oversized or malformed payloads
app.use((err, req, res, next) => {
    if (!err) return next();
    if (err.type === 'entity.too.large' || err.status === 413) {
        return res.status(413).json({ error: 'Payload Too Large', message: 'Dữ liệu gửi lên vượt giới hạn dung lượng cho phép.' });
    }
    if (err.type === 'entity.parse.failed' || err.status === 400) {
        return res.status(400).json({ error: 'Bad Request', message: 'JSON không hợp lệ.' });
    }
    return next(err);
});
    return app;
}

async function startServer() {
    const express = require('express');
    const { Cluster } = require('puppeteer-cluster');
    const puppeteer = require('puppeteer');

    // Polyfill tương thích ngược cho Puppeteer v22+
    if (puppeteer.Browser && !puppeteer.Browser.prototype.createIncognitoBrowserContext) {
        puppeteer.Browser.prototype.createIncognitoBrowserContext = function () {
            return this.createBrowserContext();
        };
    }

    const app = createApp(express);

    process.on('uncaughtException', (err) => {
        console.error('❌ Uncaught Exception:', err);
    });
    process.on('unhandledRejection', (reason) => {
        console.error('❌ Unhandled Rejection:', reason);
    });

    const server = app.listen(CONFIG.PORT, () => {
        console.log(`🚀 API chạy tại port ${CONFIG.PORT} (maxConcurrency=${CONFIG.MAX_CONCURRENCY}, maxQueue=${CONFIG.MAX_QUEUE_SIZE}, largeScale=${CONFIG.DEFAULT_LARGE_SCALE}x)`);
    });
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;

    // Graceful shutdown with 10s deadline
    const handleShutdown = async (signal) => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log(`\nNhận ${signal}, đang đóng kết nối an toàn...`);
        if (watchdogTimer) clearInterval(watchdogTimer);

        const hardTimer = setTimeout(() => {
            console.warn('⚠️ Shutdown deadline 10s reached — force killing Chrome');
            forceKillProcessTree(recycleState.browserPid);
            process.exit(0);
        }, 10000);
        hardTimer.unref?.();

        server.closeIdleConnections?.();
        server.close(() => {});

        if (cluster) {
            try {
                await timeoutExecute(6000, cluster.idle(), 'shutdown_cluster_idle').catch(() => {});
                await timeoutExecute(4000, cluster.close(), 'shutdown_cluster_close').catch(() => {});
            } catch (err) {
                console.error('Lỗi khi đóng cluster:', err);
            }
        }
        forceKillProcessTree(recycleState.browserPid);
        clearTimeout(hardTimer);
        process.exit(0);
    };

    process.on('SIGTERM', () => handleShutdown('SIGTERM'));
    process.on('SIGINT', () => handleShutdown('SIGINT'));

    // Launch Puppeteer Cluster
    try {
        cluster = await Cluster.launch({
            concurrency: SafeRecyclingContextConcurrency,
            maxConcurrency: CONFIG.MAX_CONCURRENCY,
            puppeteer,
            timeout: CONFIG.TASK_TIMEOUT_MS,
            puppeteerOptions: {
                headless: true,
            },
        });
        console.log('✅ Hàng đợi SafeRecyclingContextConcurrency đã sẵn sàng!');

        // Memory RSS Watchdog
        watchdogTimer = setInterval(() => {
            const inst = recycleState.activeInstance;
            if (!inst || isShuttingDown) return;
            const nodeRssMB = Math.round(process.memoryUsage().rss / 1024 / 1024);
            const chromeRssMB = getProcessTreeRssMB(recycleState.browserPid);
            const totalRssMB = chromeRssMB !== null ? nodeRssMB + chromeRssMB : nodeRssMB;
            if (chromeRssMB !== null && chromeRssMB > CONFIG.MAX_CHROME_RSS_MB) {
                inst.requestRecycle(`chrome_rss_${chromeRssMB}MB`);
            } else if (totalRssMB > CONFIG.MAX_TOTAL_RSS_MB) {
                inst.requestRecycle(`total_rss_${totalRssMB}MB`);
            }
        }, CONFIG.WATCHDOG_INTERVAL_MS);
        watchdogTimer.unref?.();
    } catch (err) {
        console.error('❌ Lỗi khởi tạo Puppeteer Cluster:', err);
    }
}

if (require.main === module) {
    startServer();
}

module.exports = {
    CONFIG,
    resolveRenderParams,
    validateScreenshotUrl,
    composeHostResolverRules,
    isCacheableStaticAssetUrl,
    StaticAssetCache,
    verifyRenderApiKey,
    ManagedRenderQueue,
    SafeRecyclingContextConcurrency,
    buildChromeArgs,
    createApp,
};
