const test = require('node:test');
const assert = require('node:assert/strict');
const {
    resolveRenderParams,
    validateScreenshotUrl,
    composeHostResolverRules,
    ManagedRenderQueue,
} = require('../server');

test('resolveRenderParams uses 1.5x for large viewports and 2x for small cards', () => {
    const meal = resolveRenderParams({ width: 1080, height: 1920 });
    assert.equal(meal.width, 1080);
    assert.equal(meal.height, 1920);
    assert.equal(meal.scale, 1.5);
    assert.equal(meal.quality, 88);
    assert.equal(meal.waitSeconds, 3);
    assert.equal(meal.waitUntil, 'networkidle2');

    const a4 = resolveRenderParams({ width: 1240, height: 1754, wait_seconds: 4 });
    assert.equal(a4.scale, 1.5);
    assert.equal(a4.waitSeconds, 4);

    const small = resolveRenderParams({ width: 800, height: 600 });
    assert.equal(small.scale, 2);

    const explicitScale = resolveRenderParams({ width: 1080, height: 1920, scale: 2 });
    assert.equal(explicitScale.scale, 2);

    const clamped = resolveRenderParams({ width: 99999, height: 50, scale: 9, quality: 10, wait_seconds: 999 });
    assert.equal(clamped.width, 2560);
    assert.equal(clamped.height, 200);
    assert.equal(clamped.scale, 2);
    assert.equal(clamped.quality, 95 - 45); // clamped to 50
    assert.equal(clamped.waitSeconds, 15);
});

test('resolveRenderParams preserves wait_seconds: 0 instead of defaulting to 3', () => {
    const zero = resolveRenderParams({ width: 1080, height: 1920, wait_seconds: 0 });
    assert.equal(zero.waitSeconds, 0);

    const zeroStr = resolveRenderParams({ width: 1080, height: 1920, wait_seconds: '0' });
    assert.equal(zeroStr.waitSeconds, 0);
});

test('validateScreenshotUrl allows http/https and rejects file/javascript schemes', () => {
    assert.equal(validateScreenshotUrl('https://hub.thanhnguyen.group/#render-report/179').valid, true);
    assert.equal(validateScreenshotUrl('http://127.0.0.1:3000/test').valid, true);
    assert.equal(validateScreenshotUrl('file:///etc/passwd').valid, false);
    assert.equal(validateScreenshotUrl('javascript:alert(1)').valid, false);
    assert.equal(validateScreenshotUrl('').valid, false);
});

test('composeHostResolverRules produces a single flag with direct db IP before wildcard rule', () => {
    const def = composeHostResolverRules('104.21.8.192', '');
    assert.equal(def, '--host-resolver-rules=MAP db.thanhnguyen.group 82.22.63.33, MAP hub.thanhnguyen.group 104.21.8.192, MAP *.thanhnguyen.group 104.21.8.192');
    assert.ok(def.indexOf('MAP db.thanhnguyen.group 82.22.63.33') < def.indexOf('MAP *.thanhnguyen.group 104.21.8.192'));

    const merged = composeHostResolverRules('104.21.8.192', 'MAP api.example.com 1.2.3.4');
    assert.equal(merged.match(/--host-resolver-rules=/g).length, 1);
    assert.ok(merged.includes('MAP db.thanhnguyen.group 82.22.63.33'));
    assert.ok(merged.includes('MAP hub.thanhnguyen.group 104.21.8.192'));
    assert.ok(merged.includes('MAP api.example.com 1.2.3.4'));

    const customHub = composeHostResolverRules('104.21.8.192', 'MAP hub.thanhnguyen.group 10.0.0.2');
    assert.equal(customHub, '--host-resolver-rules=MAP db.thanhnguyen.group 82.22.63.33, MAP hub.thanhnguyen.group 10.0.0.2');

    const customDb = composeHostResolverRules('104.21.8.192', 'MAP db.thanhnguyen.group 10.0.0.3, MAP hub.thanhnguyen.group 10.0.0.2');
    assert.equal(customDb, '--host-resolver-rules=MAP db.thanhnguyen.group 10.0.0.3, MAP hub.thanhnguyen.group 10.0.0.2');
});

test('ManagedRenderQueue enforces maxConcurrency, FIFO order, 429 overflow, and abort eviction', async () => {
    const q = new ManagedRenderQueue({ maxConcurrency: 2, maxQueueSize: 2 });
    const started = [];
    const resolvers = [];
    const makeTask = (id) => () => new Promise((res) => {
        started.push(id);
        resolvers.push(() => res(id));
    });

    const p1 = q.enqueue(makeTask(1));
    const p2 = q.enqueue(makeTask(2));
    const ac3 = new AbortController();
    let cleaned3 = false;
    const p3 = q.enqueue(makeTask(3), { signal: ac3.signal, cleanup: () => { cleaned3 = true; } });
    const p4 = q.enqueue(makeTask(4));

    // Queue is full (2 active + 2 queued = 4) -> 5th must reject with 429
    await assert.rejects(() => q.enqueue(makeTask(5)), (err) => err.status === 429 && err.code === 'QUEUE_FULL');

    // Abort task 3 while still in queue -> must evict cleanly and invoke cleanup
    ac3.abort();
    const r3 = await p3;
    assert.equal(r3.aborted, true);
    assert.equal(cleaned3, true);
    assert.equal(q.stats.aborted, 1);

    // Finish active tasks 1 & 2 -> task 4 should start (task 3 skipped!)
    assert.deepEqual(started, [1, 2]);
    resolvers[0]();
    await p1;
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(started, [1, 2, 4]);
    resolvers[1]();
    resolvers[2]();
    await Promise.all([p2, p4]);
    assert.equal(q.stats.completed, 3);
    assert.equal(q.stats.rejected, 1);
});
